import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { undoUnownedBatch } from "#/inventory/batch-owner";
import { activate, channelOrder } from "#/inventory/commitments.fixtures";
import { postMovements } from "#/inventory/ledger";
import { setRecipe } from "#/inventory/recipes";
import { restoreProduct } from "#/products/archive";
import { renameProductSku } from "#/products/sku";
import { createTestDb } from "#/test/db";
import { mergeProducts } from "./merge";
import { mergeWorld } from "./merge.fixtures";
import { liveMergeOf, undoMerge } from "./undo";

let db: Db;
let w: Awaited<ReturnType<typeof mergeWorld>>;

beforeEach(async () => {
	db = await createTestDb();
	w = await mergeWorld(db);
});

const merge = (source = "CA-D200", target = "CAN-D200") =>
	mergeProducts(db, { source, target, dryRun: false });

// Every table a merge rewrites, as it stands. The ledger and cost history
// only grow, so they're compared by what they add up to (stock_levels and
// products.unit_cost).
const snapshot = async () =>
	(
		(await db.execute(sql`select
			(select json_agg(p order by p.id) from (select id, sku, archived_at, merged_into_id, group_id, variant_name, barcode, weight_grams, unit_cost from products) p) as products,
			(select json_agg(l order by l.id) from (select id, product_id from listings) l) as listings,
			(select json_agg(l order by l.id) from (select id, product_id from order_lines) l) as order_lines,
			(select json_agg(a order by a.alias) from product_aliases a) as aliases,
			(select json_agg(s order by s.product_id, s.supplier_id) from product_suppliers s) as terms,
			(select json_agg(b order by b.product_id, b.min_quantity) from product_bulk_prices b) as bulk,
			(select json_agg(t order by t.product_id, t.location_id) from shelf_targets t) as targets,
			(select json_agg(c order by c.parent_product_id, c.component_product_id) from product_components c) as parts,
			(select json_agg(l order by l.id) from (select id, product_id, quantity from purchase_order_lines) l) as po_lines,
			(select json_agg(s order by s.product_id, s.location_id) from (select product_id, location_id, on_hand from stock_levels where on_hand <> 0) s) as stock`)) as unknown as {
			rows: unknown[];
		}
	).rows[0];

describe("undoing a merge", () => {
	test("puts everything back as it was", async () => {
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
			})
			.where(eq(schema.products.id, w.source.id));
		await w.receive(w.target.id, w.warehouse, 5, 2);
		await w.receive(w.source.id, w.warehouse, 3, 4);
		await w.listing(w.source.id, "CA-D200");
		const base = channelOrder();
		await w.ingest({
			...base,
			lines: [{ ...base.lines[0], sku: "CA-D200", quantity: 1 }],
		});
		const acme = await w.supplier("ACME");
		const best = await w.supplier("BEST");
		await db.insert(schema.productSuppliers).values([
			{ productId: w.target.id, supplierId: acme, supplierCount: 1, cost: 3 },
			{ productId: w.source.id, supplierId: acme, supplierCount: 1, cost: 5 },
			{ productId: w.source.id, supplierId: best, supplierCount: 1, cost: 4 },
		]);
		await db.insert(schema.productBulkPrices).values([
			{
				productId: w.source.id,
				supplierId: acme,
				packSize: 1,
				minQuantity: 5,
				cost: 4,
			},
			{
				productId: w.source.id,
				supplierId: best,
				packSize: 1,
				minQuantity: 10,
				cost: 3.5,
			},
		]);
		await db.insert(schema.shelfTargets).values([
			{ productId: w.target.id, locationId: w.retail, target: 5 },
			{ productId: w.source.id, locationId: w.retail, target: 3 },
		]);
		const kit = await w.product("KIT", { kind: "kit" });
		await setRecipe(db, kit.id, [
			{ productId: w.source.id, quantity: 2 },
			{ productId: w.target.id, quantity: 1 },
		]);
		await w.po(acme, "draft", [
			{ productId: w.target.id, quantity: 4 },
			{ productId: w.source.id, quantity: 6 },
		]);
		const before = await snapshot();

		const done = await merge();
		expect(await snapshot()).not.toEqual(before);
		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect(undone.problems).toEqual([]);
		expect(await snapshot()).toEqual(before);
		await expect(undoMerge(db, done.mergeId ?? 0)).rejects.toThrow(
			"already undone",
		);
	});

	test("leaves what changed since as it is, and says so", async () => {
		const listing = await w.listing(w.source.id, "CA-D200");
		const done = await merge();
		const other = await w.product("ELSEWHERE");
		await db
			.update(schema.listings)
			.set({ productId: other.id })
			.where(eq(schema.listings.id, listing.id));
		await db
			.update(schema.products)
			.set({ archivedAt: new Date("2026-11-01") })
			.where(eq(schema.products.id, w.source.id));

		const undone = await undoMerge(db, done.mergeId ?? 0);

		const [kept] = await db
			.select({ productId: schema.listings.productId })
			.from(schema.listings)
			.where(eq(schema.listings.id, listing.id));
		expect(kept.productId).toBe(other.id);
		expect(undone.problems).toEqual([
			"CA-D200's archived at changed since and stayed",
			"listings: 1 changed since and stayed",
		]);
		const source = await w.productOf(w.source.id);
		expect(source.sku).toBe("CA-D200");
		expect(source.mergedIntoId).toBeNull();
	});

	test("finds the merge by the SKU it had, or has", async () => {
		const done = await merge();
		expect(await liveMergeOf(db, "CA-D200")).toBe(done.mergeId);
		expect(await liveMergeOf(db, `CA-D200 (merged #${done.mergeId})`)).toBe(
			done.mergeId,
		);
		await expect(liveMergeOf(db, "CAN-D200")).rejects.toThrow(
			"isn't merged into anything",
		);
	});

	test("a chain undoes newest first", async () => {
		const first = await merge();
		await w.product("CAN-D200-NEW");
		const second = await merge("CAN-D200", "CAN-D200-NEW");
		expect((await w.productOf(w.source.id)).mergedIntoId).not.toBe(w.target.id);

		await expect(undoMerge(db, first.mergeId ?? 0)).rejects.toThrow(
			"CAN-D200 was merged into CAN-D200-NEW since; undo that first",
		);
		await undoMerge(db, second.mergeId ?? 0);
		expect((await w.productOf(w.source.id)).mergedIntoId).toBe(w.target.id);
		await undoMerge(db, first.mergeId ?? 0);
		expect((await w.productOf(w.source.id)).mergedIntoId).toBeNull();
	});

	test("a merged product can't be restored, only unmerged", async () => {
		await merge();
		await expect(restoreProduct(db, `CA-D200 (merged #1)`)).rejects.toThrow(
			"unmerge it instead",
		);
	});
});

describe("undoing a merge after what it touched changed", () => {
	const sell = (productId: number, locationId: number, units: number) =>
		postMovements(db, {
			lines: [{ productId, locationId, delta: -units, reason: "sale" }],
		});

	test("stock the target sold since stays sold; the rest goes back at its cost", async () => {
		await w.receive(w.source.id, w.warehouse, 5, 4);
		const done = await merge();
		await sell(w.target.id, w.warehouse, 3);

		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect(await w.onHand(w.source.id, w.warehouse)).toBe(2);
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(0);
		expect((await w.productOf(w.source.id)).unitCost).toBe(4);
		expect(undone.problems).toEqual([
			"Warehouse: 3 of CA-D200 stay with CAN-D200, sold or promised since",
		]);
	});

	test("all of it sold since: nothing comes back, and the merge's batch can't be undone by hand", async () => {
		await w.receive(w.source.id, w.warehouse, 5, 4);
		const done = await merge();
		await sell(w.target.id, w.warehouse, 5);

		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect(await w.onHand(w.source.id, w.warehouse)).toBe(0);
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(0);
		expect(undone.problems).toEqual([
			"Warehouse: 5 of CA-D200 stay with CAN-D200, sold or promised since",
		]);
		const [merged] = await db.select().from(schema.productMerges);
		await expect(undoUnownedBatch(db, merged.batchId ?? "")).rejects.toThrow(
			"Unmerge it on its page",
		);
	});

	test("stock promised to an order since stays with the target", async () => {
		await activate(db);
		await w.receive(w.source.id, w.warehouse, 5, 4);
		const done = await merge();
		const base = channelOrder();
		await w.ingest({
			...base,
			lines: [{ ...base.lines[0], sku: "CAN-D200", quantity: 2 }],
		});

		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect(await w.onHand(w.source.id, w.warehouse)).toBe(3);
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(2);
		expect(undone.problems).toEqual([
			"Warehouse: 2 of CA-D200 stay with CAN-D200, sold or promised since",
		]);
	});

	test("the source's units that filled an oversold shelf, and its shortfall, stay with the target", async () => {
		await w.stock(w.target.id, w.retail, -2);
		await w.receive(w.source.id, w.retail, 5, 4);
		await w.receive(w.source.id, w.warehouse, 1, 4);
		await w.stock(w.source.id, w.warehouse, -4);
		await w.receive(w.target.id, w.warehouse, 6, 2);
		const done = await merge();

		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect(await w.onHand(w.source.id, w.retail)).toBe(3);
		expect(await w.onHand(w.target.id, w.retail)).toBe(0);
		expect(await w.onHand(w.source.id, w.warehouse)).toBe(0);
		expect(await w.onHand(w.target.id, w.warehouse)).toBe(3);
		expect(undone.problems).toEqual([
			"Retail: 2 of CA-D200 stay with CAN-D200, they filled its oversold shelf",
			"Warehouse: CA-D200's shortfall of 3 stays with CAN-D200",
		]);
	});

	test("a SKU taken since in other capitals stays taken; the source keeps its merged SKU", async () => {
		const done = await merge();
		await renameProductSku(db, w.target.id, "ca-d200");

		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect((await w.productOf(w.source.id)).sku).toBe(
			`CA-D200 (merged #${done.mergeId})`,
		);
		expect((await w.productOf(w.target.id)).sku).toBe("ca-d200");
		expect(undone.problems).toEqual([
			`ca-d200 has CA-D200 since; CA-D200 stays CA-D200 (merged #${done.mergeId})`,
		]);
	});

	test("a barcode or variant label taken since stays with its new product", async () => {
		const [group] = await db
			.insert(schema.productGroups)
			.values({ name: "Adapters" })
			.returning();
		await db
			.update(schema.products)
			.set({ barcode: "UPC1", groupId: group.id, variantName: "D200" })
			.where(eq(schema.products.id, w.source.id));
		const done = await merge();
		await db
			.update(schema.products)
			.set({ barcode: "UPC2", groupId: null, variantName: null })
			.where(eq(schema.products.id, w.target.id));
		await w.product("THIRD", {
			barcode: "UPC1",
			groupId: group.id,
			variantName: "d200",
		});

		const undone = await undoMerge(db, done.mergeId ?? 0);

		expect(await w.productOf(w.source.id)).toMatchObject({
			sku: "CA-D200",
			barcode: null,
			groupId: null,
			variantName: null,
			mergedIntoId: null,
		});
		expect(undone.problems).toEqual([
			"CAN-D200's barcode, group id, variant name changed since and stayed",
			"THIRD has barcode UPC1 since; CA-D200 doesn't get it back",
			"THIRD is D200 in its variant group since; CA-D200 stays out of it",
		]);
	});

	test("supplier terms given bulk prices since stay with the target, with them", async () => {
		const acme = await w.supplier("ACME");
		const best = await w.supplier("BEST");
		await db.insert(schema.productSuppliers).values([
			{ productId: w.source.id, supplierId: acme, supplierCount: 1 },
			{ productId: w.source.id, supplierId: best, supplierCount: 1 },
		]);
		await db.insert(schema.productBulkPrices).values({
			productId: w.source.id,
			supplierId: acme,
			packSize: 1,
			minQuantity: 5,
			cost: 3,
		});
		const done = await merge();
		await db.insert(schema.productBulkPrices).values({
			productId: w.target.id,
			supplierId: acme,
			packSize: 1,
			minQuantity: 10,
			cost: 2,
		});

		const undone = await undoMerge(db, done.mergeId ?? 0);

		const terms = await db
			.select({
				productId: schema.productSuppliers.productId,
				supplierId: schema.productSuppliers.supplierId,
			})
			.from(schema.productSuppliers)
			.orderBy(schema.productSuppliers.supplierId);
		expect(terms).toEqual([
			{ productId: w.target.id, supplierId: acme },
			{ productId: w.source.id, supplierId: best },
		]);
		const tiers = await db
			.select({
				productId: schema.productBulkPrices.productId,
				minQuantity: schema.productBulkPrices.minQuantity,
			})
			.from(schema.productBulkPrices)
			.orderBy(schema.productBulkPrices.minQuantity);
		expect(tiers).toEqual([
			{ productId: w.target.id, minQuantity: 5 },
			{ productId: w.target.id, minQuantity: 10 },
		]);
		expect(undone.problems).toEqual([
			"ACME's terms stay with CAN-D200, bulk prices were added to them since",
		]);
		expect((await w.productOf(w.source.id)).mergedIntoId).toBeNull();
	});
});
