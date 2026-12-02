import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { activate, channelOrder } from "#/inventory/commitments.fixtures";
import { setRecipe } from "#/inventory/recipes";
import { createTestDb } from "#/test/db";
import { mergeProducts } from "./merge";
import { mergeWorld } from "./merge.fixtures";

let db: Db;
let w: Awaited<ReturnType<typeof mergeWorld>>;

beforeEach(async () => {
	db = await createTestDb();
	w = await mergeWorld(db);
});

const merge = (dryRun = false, source = "CA-D200", target = "CAN-D200") =>
	mergeProducts(db, { source, target, dryRun });

describe("where both have one", () => {
	test("supplier terms with the same supplier keep the target's; others move with their bulk prices", async () => {
		const acme = await w.supplier("ACME");
		const best = await w.supplier("BEST");
		await db.insert(schema.productSuppliers).values([
			{ productId: w.target.id, supplierId: acme, supplierCount: 1, cost: 3 },
			{ productId: w.source.id, supplierId: acme, supplierCount: 1, cost: 5 },
			{
				productId: w.source.id,
				supplierId: best,
				supplierCount: 1,
				cost: 4,
				supplierSku: "B-200",
			},
		]);
		await db.insert(schema.productBulkPrices).values({
			productId: w.source.id,
			supplierId: best,
			packSize: 1,
			minQuantity: 10,
			cost: 3.5,
		});

		const done = await merge();

		const terms = await db
			.select({
				productId: schema.productSuppliers.productId,
				supplierId: schema.productSuppliers.supplierId,
				cost: schema.productSuppliers.cost,
			})
			.from(schema.productSuppliers)
			.orderBy(schema.productSuppliers.supplierId);
		expect(terms).toEqual([
			{ productId: w.target.id, supplierId: acme, cost: 3 },
			{ productId: w.target.id, supplierId: best, cost: 4 },
		]);
		expect(await db.select().from(schema.productBulkPrices)).toEqual([
			{
				productId: w.target.id,
				supplierId: best,
				packSize: 1,
				minQuantity: 10,
				cost: 3.5,
			},
		]);
		expect(done.conflicts).toContain(
			"ACME's terms: kept CAN-D200's ($3 per EACH), dropped CA-D200's ($5 per EACH)",
		);
	});

	test("a supplier marked out of the source stays available where the target has terms", async () => {
		const acme = await w.supplier("ACME");
		const best = await w.supplier("BEST");
		await db.insert(schema.productSuppliers).values({
			productId: w.target.id,
			supplierId: acme,
			supplierCount: 1,
		});
		await db.insert(schema.supplierUnavailable).values([
			{ productId: w.source.id, supplierId: acme },
			{ productId: w.source.id, supplierId: best },
		]);

		await merge();

		expect(
			await db
				.select({
					productId: schema.supplierUnavailable.productId,
					supplierId: schema.supplierUnavailable.supplierId,
				})
				.from(schema.supplierUnavailable),
		).toEqual([{ productId: w.target.id, supplierId: best }]);
	});

	test("refill targets at the same shelf keep the target's", async () => {
		await db.insert(schema.shelfTargets).values([
			{ productId: w.target.id, locationId: w.retail, target: 5 },
			{ productId: w.source.id, locationId: w.retail, target: 3 },
			{ productId: w.source.id, locationId: w.warehouse, target: 9 },
		]);

		const done = await merge();

		const targets = await db
			.select()
			.from(schema.shelfTargets)
			.orderBy(schema.shelfTargets.locationId);
		expect(targets).toEqual([
			{ productId: w.target.id, locationId: w.warehouse, target: 9 },
			{ productId: w.target.id, locationId: w.retail, target: 5 },
		]);
		expect(done.conflicts).toContain(
			"Refill target at Retail: kept CAN-D200's 5, dropped CA-D200's 3",
		);
	});

	test("a draft PO with both becomes one line; a closed one keeps both as received", async () => {
		const draft = await w.po(await w.supplier("ACME"), "draft", [
			{ productId: w.target.id, quantity: 4 },
			{ productId: w.source.id, quantity: 6 },
		]);
		const closed = await w.po(await w.supplier("BEST"), "closed", [
			{ productId: w.target.id, quantity: 1 },
			{ productId: w.source.id, quantity: 2 },
		]);
		const only = await w.po(await w.supplier("CORE"), "sent", [
			{ productId: w.source.id, quantity: 7 },
		]);

		const done = await merge();

		expect(await w.poLines(draft)).toEqual([
			{ productId: w.target.id, quantity: 10 },
		]);
		expect(await w.poLines(closed)).toEqual([
			{ productId: w.target.id, quantity: 1 },
			{ productId: w.source.id, quantity: 2 },
		]);
		expect(await w.poLines(only)).toEqual([
			{ productId: w.target.id, quantity: 7 },
		]);
		expect(done.conflicts).toContain(
			`PO ${draft} had both: one line of 10 EACH`,
		);
	});

	test("a transfer moving both moves them as one line", async () => {
		const [transfer] = await db
			.insert(schema.transfers)
			.values({ fromLocationId: w.warehouse, toLocationId: w.retail })
			.returning();
		await db.insert(schema.transferLines).values([
			{ transferId: transfer.id, productId: w.target.id, quantity: 1 },
			{ transferId: transfer.id, productId: w.source.id, quantity: 2 },
		]);

		await merge();

		expect(
			await db
				.select({
					productId: schema.transferLines.productId,
					quantity: schema.transferLines.quantity,
				})
				.from(schema.transferLines),
		).toEqual([{ productId: w.target.id, quantity: 3 }]);
	});
});

describe("refusing a merge that would have to guess", () => {
	const refusal = async (
		why: string,
		source = "CA-D200",
		target = "CAN-D200",
	) => {
		await expect(merge(true, source, target)).rejects.toThrow(why);
		await expect(merge(false, source, target)).rejects.toThrow(why);
		expect((await w.productOf(w.source.id)).mergedIntoId).toBeNull();
	};

	test("different kinds of product", async () => {
		await db
			.update(schema.products)
			.set({ kind: "bundle" })
			.where(eq(schema.products.id, w.source.id));
		await refusal("CA-D200 is a tool set and CAN-D200 a simple product");
	});

	test("kits of different parts", async () => {
		const part = await w.product("PART");
		const other = await w.product("OTHER");
		await db
			.update(schema.products)
			.set({ kind: "kit" })
			.where(eq(schema.products.id, w.source.id));
		await db
			.update(schema.products)
			.set({ kind: "kit" })
			.where(eq(schema.products.id, w.target.id));
		await setRecipe(db, w.source.id, [{ productId: part.id, quantity: 1 }]);
		await setRecipe(db, w.target.id, [{ productId: other.id, quantity: 1 }]);
		await refusal("their parts differ");
	});

	test("one a part of the other", async () => {
		const part = await w.product("P");
		const kit = await w.product("KIT", { kind: "kit" });
		const set = await w.product("SET", { kind: "bundle" });
		await setRecipe(db, kit.id, [{ productId: part.id, quantity: 1 }]);
		await setRecipe(db, set.id, [{ productId: kit.id, quantity: 1 }]);
		await expect(merge(true, "KIT", "SET")).rejects.toThrow(
			"one is a part of the other",
		);
	});

	test("into an archived product, or one merged away", async () => {
		await db
			.update(schema.products)
			.set({ archivedAt: new Date() })
			.where(eq(schema.products.id, w.target.id));
		await refusal("CAN-D200 is archived; restore it first");
	});

	test("a sent PO with both on it", async () => {
		const po = await w.po(await w.supplier("ACME"), "sent", [
			{ productId: w.target.id, quantity: 1 },
			{ productId: w.source.id, quantity: 1 },
		]);
		await refusal(`PO ${po} was sent with both on it`);
	});

	test("a draft PO ordering them in different units", async () => {
		await w.po(await w.supplier("ACME"), "draft", [
			{ productId: w.target.id, quantity: 1 },
			{ productId: w.source.id, quantity: 1, packSize: 12 },
		]);
		await refusal("orders them in different units");
	});

	test("stock in transit", async () => {
		const [transit] = await db
			.insert(schema.locations)
			.values({ name: "In transit", kind: "transit" })
			.returning();
		await w.stock(w.source.id, transit.id, 2);
		await refusal("2 of CA-D200 in transit; receive it first");
	});

	test("stock promised to open orders", async () => {
		await activate(db);
		await w.stock(w.source.id, w.warehouse, 5);
		const base = channelOrder();
		await w.ingest({
			...base,
			lines: [{ ...base.lines[0], sku: "CA-D200", quantity: 2 }],
		});
		await refusal("2 of CA-D200 promised to open orders");
	});

	test("a refurbished one-off", async () => {
		await db
			.update(schema.products)
			.set({ refurbishedFromId: w.target.id, condition: "like-new" })
			.where(eq(schema.products.id, w.source.id));
		await refusal("CA-D200 is a refurbished one-off");
	});

	test("lists every reason at once", async () => {
		await db
			.update(schema.products)
			.set({ archivedAt: new Date(), kind: "kit" })
			.where(and(eq(schema.products.id, w.target.id)));
		await expect(merge(true)).rejects.toThrow(
			"Can't merge CA-D200 into CAN-D200: CAN-D200 is archived; restore it first; CA-D200 is a simple product and CAN-D200 a kit",
		);
	});
});
