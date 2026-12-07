import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { autoMapListings } from "#/channels/listings";
import type { Db } from "#/db/client";
import { repairParts, repairs, repairTools } from "#/db/repair-schema";
import * as schema from "#/db/schema";
import { channelOrder } from "#/inventory/commitments.fixtures";
import { setRecipe } from "#/inventory/recipes";
import { createTestDb } from "#/test/db";
import { mergeProducts } from "./merge";
import { mergeWorld } from "./merge.fixtures";
import { undoMerge } from "./undo";

let db: Db;
let w: Awaited<ReturnType<typeof mergeWorld>>;

beforeEach(async () => {
	db = await createTestDb();
	w = await mergeWorld(db);
});

const merge = (dryRun = false, source = "CA-D200", target = "CAN-D200") =>
	mergeProducts(db, { source, target, dryRun });

const order = (sku: string, extra: Parameters<typeof channelOrder>[0] = {}) => {
	const base = channelOrder(extra);
	return {
		...base,
		lines: [{ ...base.lines[0], sku, title: sku, quantity: 1 }],
	};
};

describe("merging a product into another", () => {
	test("moves its listings, orders, and aliases, and archives it pointing at the target", async () => {
		const listing = await w.listing(w.source.id, "CA-D200");
		await db
			.insert(schema.productAliases)
			.values({ alias: "CA-D200-AMZ", productId: w.source.id });
		const { orderId } = await w.ingest(order("CA-D200"));

		const done = await merge();

		const [line] = await db
			.select()
			.from(schema.orderLines)
			.where(eq(schema.orderLines.orderId, orderId));
		expect(line.productId).toBe(w.target.id);
		const [moved] = await db
			.select()
			.from(schema.listings)
			.where(eq(schema.listings.id, listing.id));
		expect(moved.productId).toBe(w.target.id);
		const aliases = await db
			.select()
			.from(schema.productAliases)
			.orderBy(schema.productAliases.alias);
		expect(aliases).toEqual([
			{ alias: "CA-D200", productId: w.target.id },
			{ alias: "CA-D200-AMZ", productId: w.target.id },
		]);
		const source = await w.productOf(w.source.id);
		expect(source.archivedAt).not.toBeNull();
		expect(source.mergedIntoId).toBe(w.target.id);
		expect(source.sku).toBe(`CA-D200 (merged #${done.mergeId})`);
		expect(done.moved).toEqual(
			expect.arrayContaining([
				{ what: "listings", count: 1 },
				{ what: "order lines", count: 1 },
				{ what: "aliases", count: 1 },
			]),
		);
		expect(done.alias).toBe("CA-D200");
	});

	test("adds its stock to the target's shelf by shelf, its value blending the average", async () => {
		await w.receive(w.target.id, w.warehouse, 5, 2);
		await w.receive(w.source.id, w.warehouse, 3, 4);
		await w.receive(w.source.id, w.retail, 2, 4);

		const done = await merge();

		expect(await w.onHand(w.target.id, w.warehouse)).toBe(8);
		expect(await w.onHand(w.target.id, w.retail)).toBe(2);
		expect(await w.onHand(w.source.id, w.warehouse)).toBe(0);
		expect(await w.onHand(w.source.id, w.retail)).toBe(0);
		expect(done.stock).toEqual([
			{ location: "Retail", source: 2, target: 0, after: 2 },
			{ location: "Warehouse", source: 3, target: 5, after: 8 },
		]);
		expect(done.cost).toEqual({ source: 4, target: 2, after: 3, sold: 0 });
		expect((await w.productOf(w.target.id)).unitCost).toBe(3);
		const reasons = await db
			.selectDistinct({ reason: schema.movements.reason })
			.from(schema.movements)
			.where(eq(schema.movements.reference, "merge:CA-D200:CAN-D200"));
		expect(reasons).toEqual([{ reason: "merge" }]);
	});

	test("units meeting an oversold shelf were sold already: their value is neither lost nor counted twice", async () => {
		await w.receive(w.target.id, w.warehouse, 5, 2);
		// Five went out of Retail at the target's $2 with none there.
		await w.stock(w.target.id, w.retail, -5);
		await w.receive(w.source.id, w.retail, 5, 4);
		const merged = async () =>
			(
				(await db.execute(
					sql`select sum(sold_value)::float as sold from cost_entries where kind = 'merge'`,
				)) as unknown as { rows: { sold: number }[] }
			).rows[0].sold;

		const done = await merge();

		expect(await w.onHand(w.target.id, w.warehouse)).toBe(5);
		expect(await w.onHand(w.target.id, w.retail)).toBe(0);
		// $30 paid: the 5 left at $2 ($10), the 5 sold at $2 ($10), and the
		// $2 more each of those cost, on what's sold ($10).
		expect((await w.productOf(w.target.id)).unitCost).toBe(2);
		expect(await merged()).toBe(10);
		expect(done.cost).toEqual({ source: 4, target: 2, after: 2, sold: 10 });
	});

	test("an oversold target with no cost yet takes the source's as its first", async () => {
		await w.stock(w.target.id, w.retail, -5);
		await w.receive(w.source.id, w.retail, 5, 4);

		const done = await merge();

		expect((await w.productOf(w.target.id)).unitCost).toBe(4);
		expect(done.cost).toEqual({ source: 4, target: null, after: 4, sold: 0 });
	});

	test("the source's oversold shelf takes the target's units, sold at the source's average", async () => {
		await w.receive(w.target.id, w.warehouse, 5, 2);
		await w.receive(w.source.id, w.retail, 2, 4);
		await w.stock(w.source.id, w.warehouse, -3);

		const done = await merge();

		expect(await w.onHand(w.target.id, w.warehouse)).toBe(2);
		expect(await w.onHand(w.target.id, w.retail)).toBe(2);
		// $18 paid (5 at $2, 2 at $4): the 4 left at the blended average, the
		// 3 the source sold at its $4, and what those 3 really cost less
		// that, on what's sold.
		const avg = (await w.productOf(w.target.id)).unitCost ?? 0;
		expect(avg).toBeCloseTo(18 / 7, 3);
		expect(4 * avg + 3 * 4 + done.cost.sold).toBeCloseTo(18, 2);
	});

	test("a dry run reports exactly what applying does, and writes nothing", async () => {
		await w.receive(w.source.id, w.warehouse, 3, 4);
		await w.listing(w.source.id, "CA-D200");
		const counts = async () =>
			(
				(await db.execute(sql`select
					(select count(*) from movements) as movements,
					(select count(*) from cost_entries) as costs,
					(select count(*) from product_merges) as merges,
					(select count(*) from product_aliases) as aliases,
					(select count(*) from audit_events) as audit,
					(select string_agg(id || ':' || coalesce(product_id, 0), ',' order by id) from listings) as listings,
					(select string_agg(sku || ':' || coalesce(archived_at::text, ''), ',' order by id) from products) as products`)) as unknown as {
					rows: unknown[];
				}
			).rows;
		const before = await counts();

		const preview = await merge(true);

		// Ids it drew stay used, as any rolled-back insert's do; what it
		// would have saved isn't there.
		expect(await counts()).toEqual(before);
		expect(preview.mergeId).toBeNull();
		const applied = await merge(false);
		expect({ ...preview, mergeId: applied.mergeId }).toEqual(applied);
	});

	test("an order or listing with the old SKU finds the target", async () => {
		await merge();

		const { orderId } = await w.ingest(
			order("CA-D200", { externalId: "gid://shopify/Order/2", name: "#1002" }),
		);
		const [line] = await db
			.select({ productId: schema.orderLines.productId })
			.from(schema.orderLines)
			.where(eq(schema.orderLines.orderId, orderId));
		expect(line.productId).toBe(w.target.id);
		const listing = await w.listing(null, "CA-D200");
		await autoMapListings(db);
		const [mapped] = await db
			.select({ productId: schema.listings.productId })
			.from(schema.listings)
			.where(eq(schema.listings.id, listing.id));
		expect(mapped.productId).toBe(w.target.id);
	});

	test("a sale from before the merge, cancelled after, gives its stock to the target", async () => {
		await w.receive(w.source.id, w.warehouse, 3, 4);
		await w.ingest(order("CA-D200"));
		expect(await w.onHand(w.source.id, w.warehouse)).toBe(2);
		await merge();
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(2);

		await w.ingest(order("CA-D200", { cancelledAt: new Date("2026-10-06") }));

		expect(await w.onHand(w.source.id, w.warehouse)).toBe(0);
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(3);
	});

	test("its past sales count as the target's for reordering", async () => {
		await w.receive(w.source.id, w.warehouse, 3, 4);
		await w.ingest(order("CA-D200"));
		await merge();

		const [sold] = await db
			.select({ units: sql<number>`sum(${schema.salesUnits.units})::int` })
			.from(schema.salesUnits)
			.where(eq(schema.salesUnits.productId, w.target.id));
		expect(sold.units).toBe(1);
	});

	test("kits holding it hold the target, both together where they held both", async () => {
		const kit = await w.product("KIT", { kind: "kit" });
		const both = await w.product("BOTH", { kind: "kit" });
		await setRecipe(db, kit.id, [{ productId: w.source.id, quantity: 2 }]);
		await setRecipe(db, both.id, [
			{ productId: w.source.id, quantity: 2 },
			{ productId: w.target.id, quantity: 1 },
		]);

		const done = await merge();

		expect(await w.part(kit.id, w.target.id)).toBe(2);
		expect(await w.part(kit.id, w.source.id)).toBeNull();
		expect(await w.part(both.id, w.target.id)).toBe(3);
		expect(await w.part(both.id, w.source.id)).toBeNull();
		expect(done.conflicts).toContain("BOTH held both: now 3 × CAN-D200");
	});

	test("the target fills its blanks from the source and keeps the rest", async () => {
		const [group] = await db
			.insert(schema.productGroups)
			.values({ name: "Adapters" })
			.returning();
		await db
			.update(schema.products)
			.set({
				barcode: "0123",
				weightGrams: 90,
				groupId: group.id,
				variantName: "D200",
				category: "Adapter",
			})
			.where(eq(schema.products.id, w.source.id));
		await db
			.update(schema.products)
			.set({ category: "Nozzle" })
			.where(eq(schema.products.id, w.target.id));

		const done = await merge();

		const target = await w.productOf(w.target.id);
		expect(target).toMatchObject({
			barcode: "0123",
			weightGrams: 90,
			groupId: group.id,
			variantName: "D200",
			category: "Nozzle",
		});
		const source = await w.productOf(w.source.id);
		expect(source).toMatchObject({
			barcode: null,
			groupId: null,
			variantName: null,
		});
		expect(done.filled.map((f) => f.field)).toEqual([
			"weight (g)",
			"variant group",
			"barcode",
		]);
	});

	test("a photo taken off the target by hand stays off; one filled in keeps being chosen by hand", async () => {
		await db
			.update(schema.products)
			.set({ imageUrl: "https://example.com/a.jpg", imageByHand: true })
			.where(eq(schema.products.id, w.source.id));
		await db
			.update(schema.products)
			.set({ imageByHand: true })
			.where(eq(schema.products.id, w.target.id));

		const kept = await merge();

		expect(await w.productOf(w.target.id)).toMatchObject({
			imageUrl: null,
			imageByHand: true,
		});
		expect(kept.filled.map((f) => f.field)).not.toContain("image");
		await undoMerge(db, kept.mergeId ?? 0);
		await db
			.update(schema.products)
			.set({ imageByHand: false })
			.where(eq(schema.products.id, w.target.id));

		const filled = await merge();

		expect(await w.productOf(w.target.id)).toMatchObject({
			imageUrl: "https://example.com/a.jpg",
			imageByHand: true,
		});
		const undone = await undoMerge(db, filled.mergeId ?? 0);
		expect(undone.problems).toEqual([]);
		expect(await w.productOf(w.target.id)).toMatchObject({
			imageUrl: null,
			imageByHand: false,
		});
	});

	test("listings whose changed SKU names the target now stop waiting, and wait again on undo", async () => {
		const listing = await w.listing(w.source.id, "CAN-D200");
		const own = await w.listing(w.target.id, "CA-D200");
		const changedAt = "2026-11-20 10:00:00.123456+00";
		for (const [id, from] of [
			[listing.id, "CA-D200"],
			[own.id, "CAN-D200-OLD"],
		] as const)
			await db
				.update(schema.listings)
				.set({
					skuChangedFrom: from,
					skuChangedAt: sql`${changedAt}::timestamptz`,
				})
				.where(eq(schema.listings.id, id));
		const waiting = async () =>
			(
				(await db.execute(
					sql`select id, sku_changed_at::text as at, sku_changed_from as from from listings order by id`,
				)) as unknown as { rows: unknown[] }
			).rows;
		const before = await waiting();

		const done = await merge();

		expect(await waiting()).toEqual([
			{ id: listing.id, at: null, from: null },
			{ id: own.id, at: null, from: null },
		]);
		expect(done.moved).toContainEqual({
			what: "SKU changes settled",
			count: 2,
		});
		const undone = await undoMerge(db, done.mergeId ?? 0);
		expect(undone.problems).toEqual([]);
		expect(await waiting()).toEqual(before);
	});

	test("in a variant group of its own, the target keeps its slot and the source's goes", async () => {
		const [ours, theirs] = await db
			.insert(schema.productGroups)
			.values([{ name: "Ours" }, { name: "Theirs" }])
			.returning();
		await db
			.update(schema.products)
			.set({ groupId: ours.id, variantName: "Big" })
			.where(eq(schema.products.id, w.target.id));
		await db
			.update(schema.products)
			.set({ groupId: theirs.id, variantName: "Small" })
			.where(eq(schema.products.id, w.source.id));

		await merge();

		expect(await w.productOf(w.target.id)).toMatchObject({
			groupId: ours.id,
			variantName: "Big",
		});
		const members = await db
			.select({ id: schema.products.id })
			.from(schema.products)
			.where(
				and(
					eq(schema.products.groupId, theirs.id),
					sql`${schema.products.archivedAt} is null`,
				),
			);
		expect(members).toEqual([]);
	});

	test("stock posted to it after the merge lands on the target", async () => {
		await merge();
		await w.stock(w.source.id, w.warehouse, 4);
		expect(await w.onHand(w.source.id, w.warehouse)).toBe(0);
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(4);
	});

	test("a product merged into the source points at the target once the source is merged", async () => {
		const older = await w.product("CA-D200-OLD");
		await mergeProducts(db, {
			source: "CA-D200-OLD",
			target: "CA-D200",
			dryRun: false,
		});
		await merge();
		expect((await w.productOf(older.id)).mergedIntoId).toBe(w.target.id);
	});

	test("repairs, refurbs, and PO history move too, and go back on undo", async () => {
		const other = await w.product("OTHER");
		const refurb = await w.product("CA-D200-R1", {
			refurbishedFromId: w.source.id,
			condition: "used",
		});
		const [repair] = await db
			.insert(repairs)
			.values({ kind: "bench", productId: w.source.id })
			.returning();
		const [tool] = await db
			.insert(repairTools)
			.values({ repairId: repair.id, tool: "Adapter", productId: w.source.id })
			.returning();
		const [part] = await db
			.insert(repairParts)
			.values({ repairId: repair.id, productId: w.source.id, quantity: 1 })
			.returning();
		const po = await w.po(await w.supplier("ACME"), "sent", []);
		const [amendment] = await db
			.insert(schema.purchaseOrderAmendments)
			.values({ purchaseOrderId: po, productId: w.source.id, kind: "cost" })
			.returning();
		const [flag] = await db
			.insert(schema.poFlags)
			.values({
				purchaseOrderId: po,
				productId: w.source.id,
				kind: "price",
				value: 2,
				note: "Up",
				by: "staff",
			})
			.returning();
		await db.insert(schema.purchaseOrderSentSets).values({
			purchaseOrderId: po,
			setProductId: w.source.id,
			sets: 1,
		});
		await db.insert(schema.purchaseOrderSkippedParts).values({
			purchaseOrderId: po,
			setProductId: other.id,
			partProductId: w.source.id,
		});
		const columns = async () => ({
			refurb: (await w.productOf(refurb.id)).refurbishedFromId,
			repair: (
				await db.select().from(repairs).where(eq(repairs.id, repair.id))
			)[0].productId,
			tool: (
				await db.select().from(repairTools).where(eq(repairTools.id, tool.id))
			)[0].productId,
			part: (
				await db.select().from(repairParts).where(eq(repairParts.id, part.id))
			)[0].productId,
			amendment: (
				await db
					.select()
					.from(schema.purchaseOrderAmendments)
					.where(eq(schema.purchaseOrderAmendments.id, amendment.id))
			)[0].productId,
			flag: (
				await db
					.select()
					.from(schema.poFlags)
					.where(eq(schema.poFlags.id, flag.id))
			)[0].productId,
			sent: (await db.select().from(schema.purchaseOrderSentSets))[0]
				.setProductId,
			skipped: (await db.select().from(schema.purchaseOrderSkippedParts))[0]
				.partProductId,
		});
		const all = (id: number) => ({
			refurb: id,
			repair: id,
			tool: id,
			part: id,
			amendment: id,
			flag: id,
			sent: id,
			skipped: id,
		});

		const done = await merge();
		expect(await columns()).toEqual(all(w.target.id));
		await undoMerge(db, done.mergeId ?? 0);
		expect(await columns()).toEqual(all(w.source.id));
	});
});
