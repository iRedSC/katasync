import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { mergeProducts } from "#/products/merge/merge";
import { createProduct, createTestDb } from "#/test/db";
import { undoUnownedBatch } from "./batch-owner";
import { activate, channelOrder, quantityWorld } from "./commitments.fixtures";
import { recordCount } from "./ledger";
import { moveToProduct } from "./product-moves";

let db: Db;
let world: Awaited<ReturnType<typeof quantityWorld>>;
let h9100: number;
let h9200: number;

// The incident: four H9200 adapters counted onto H9100's shelf.
beforeEach(async () => {
	db = await createTestDb();
	world = await quantityWorld(db);
	h9100 = await createProduct(db, "CAN-H9100", "simple");
	h9200 = await createProduct(db, "CAN-H9200", "simple");
	await world.stock(h9100, world.warehouse, 10);
	await world.stock(h9200, world.warehouse, 1);
});

const shelf = (productId: number) => world.onHand(productId, world.warehouse);
const move = (input: Partial<Parameters<typeof moveToProduct>[1]> = {}) =>
	moveToProduct(db, {
		fromProductId: h9100,
		toProductId: h9200,
		locationId: world.warehouse,
		quantity: 4,
		reason: "Mislabeled",
		...input,
	});

describe("moving stock between products", () => {
	test("takes units off one and puts them on the other in one batch", async () => {
		const moved = await move();
		expect(moved).toMatchObject({
			from: { sku: "CAN-H9100", onHand: 6 },
			to: { sku: "CAN-H9200", onHand: 5 },
		});
		expect(await shelf(h9100)).toBe(6);
		expect(await shelf(h9200)).toBe(5);

		const lines = await db
			.select()
			.from(schema.movements)
			.where(eq(schema.movements.batchId, moved.batchId));
		expect(
			lines
				.map((m) => ({ productId: m.productId, delta: m.delta, r: m.reason }))
				.sort((a, b) => a.delta - b.delta),
		).toEqual([
			{ productId: h9100, delta: -4, r: "product_move_out" },
			{ productId: h9200, delta: 4, r: "product_move_in" },
		]);
		expect(lines[0].note).toBe("Mislabeled: 4 CAN-H9100 to CAN-H9200");
	});

	test("is no count: no count log, no count date, no variance", async () => {
		await move();
		expect(await db.select().from(schema.countLog)).toEqual([]);
		expect(await db.select().from(schema.stockCounts)).toEqual([]);
		const shelves = await db
			.select({ lastCountedAt: schema.stockLevels.lastCountedAt })
			.from(schema.stockLevels)
			.where(eq(schema.stockLevels.locationId, world.warehouse));
		expect(shelves.every((s) => s.lastCountedAt === null)).toBe(true);
		// Nothing about it reads as a correction.
		const adjustments = await db
			.select()
			.from(schema.movements)
			.where(eq(schema.movements.reason, "adjustment"));
		expect(adjustments).toEqual([]);
	});

	test("one undo puts both sides back", async () => {
		const { batchId } = await move();
		await undoUnownedBatch(db, batchId);
		expect(await shelf(h9100)).toBe(10);
		expect(await shelf(h9200)).toBe(1);
		await expect(undoUnownedBatch(db, batchId)).rejects.toThrow(
			"Already undone",
		);
	});

	test("leaves each product's average cost alone", async () => {
		await db
			.update(schema.products)
			.set({ unitCost: 3 })
			.where(eq(schema.products.id, h9100));
		await db
			.update(schema.products)
			.set({ unitCost: 7 })
			.where(eq(schema.products.id, h9200));
		const before = await db.select().from(schema.costEntries);
		await move();
		expect(await db.select().from(schema.costEntries)).toEqual(before);
		const costs = await db
			.select({ id: schema.products.id, unitCost: schema.products.unitCost })
			.from(schema.products);
		expect(new Map(costs.map((c) => [c.id, c.unitCost]))).toMatchObject(
			new Map([
				[h9100, 3],
				[h9200, 7],
			]),
		);
	});

	test("refuses more than the shelf has, changing nothing", async () => {
		await expect(move({ quantity: 11 })).rejects.toThrow(
			"Warehouse has only 10 × CAN-H9100",
		);
		expect(await shelf(h9100)).toBe(10);
		expect(await shelf(h9200)).toBe(1);
	});

	test("refuses the same product, nothing to move, and no reason", async () => {
		await expect(move({ toProductId: h9100 })).rejects.toThrow(
			"Pick another product",
		);
		await expect(move({ quantity: 0 })).rejects.toThrow();
		await expect(move({ quantity: -2 })).rejects.toThrow();
		await expect(move({ quantity: 1.5 })).rejects.toThrow();
		await expect(move({ reason: "  " })).rejects.toThrow("Say why");
		expect(await db.select().from(schema.movements)).toHaveLength(2);
	});

	test("refuses tool sets, which have no stock of their own", async () => {
		const set = await createProduct(db, "SET", "bundle");
		await expect(move({ toProductId: set })).rejects.toThrow("tool set");
		await expect(move({ fromProductId: set })).rejects.toThrow("tool set");
	});

	test("moves kits, which have stock of their own", async () => {
		const kit = await createProduct(db, "KIT", "kit");
		await move({ toProductId: kit, quantity: 2 });
		expect(await shelf(kit)).toBe(2);
	});

	test("takes stray stock off an archived product, never onto one", async () => {
		await db
			.update(schema.products)
			.set({ archivedAt: new Date() })
			.where(eq(schema.products.id, h9200));
		await expect(move()).rejects.toThrow("CAN-H9200 is archived");
		await move({ fromProductId: h9200, toProductId: h9100, quantity: 1 });
		expect(await shelf(h9200)).toBe(0);
	});

	// Stock posted to a merged product lands on the one it was merged into,
	// so a move from it would take the survivor's units past every check.
	test("refuses a merged product either way, naming where it went", async () => {
		const third = await createProduct(db, "CAN-H9300", "simple");
		await mergeProducts(db, {
			source: "CAN-H9200",
			target: "CAN-H9100",
			dryRun: false,
		});
		expect(await shelf(h9100)).toBe(11);
		await expect(
			move({ fromProductId: h9200, toProductId: third, quantity: 20 }),
		).rejects.toThrow(
			"CAN-H9200 was merged into CAN-H9100; move them from CAN-H9100",
		);
		await expect(
			move({ fromProductId: third, toProductId: h9200, quantity: 1 }),
		).rejects.toThrow(
			"CAN-H9200 was merged into CAN-H9100; move them to CAN-H9100",
		);
		expect(await shelf(h9100)).toBe(11);
		expect(await shelf(third)).toBe(0);
	});

	test("only on our own shelves", async () => {
		const [fba] = await db
			.insert(schema.locations)
			.values({ name: "Amazon FBA", kind: "fba" })
			.returning();
		await expect(move({ locationId: fba.id })).rejects.toThrow(
			"our own shelves",
		);
	});

	test("a later count of either sees the moved units as already there", async () => {
		await move();
		const counted = await recordCount(db, {
			productId: h9200,
			locationId: world.warehouse,
			counted: 5,
			note: "Counted",
		});
		expect(counted.delta).toBe(0);
	});
});

describe("once stock is committed", () => {
	beforeEach(() => activate(db));

	test("won't take units promised to an order", async () => {
		await world.ingest(
			channelOrder({
				lines: [
					{
						externalId: "line-1",
						listingExternalId: null,
						sku: "CAN-H9100",
						title: "Adapter",
						quantity: 8,
						shipped: 0,
						unitPrice: 20,
					},
				],
			}),
		);
		await expect(move({ quantity: 3 })).rejects.toThrow("promised to orders");
		await move({ quantity: 2 });
		expect(await shelf(h9100)).toBe(8);
		const [kept] = await db
			.select({ onHand: schema.stockLevels.onHand })
			.from(schema.stockLevels)
			.where(
				and(
					eq(schema.stockLevels.productId, h9200),
					eq(schema.stockLevels.locationId, world.warehouse),
				),
			);
		expect(kept.onHand).toBe(3);
	});
});
