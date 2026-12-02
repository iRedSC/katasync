import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct } from "#/test/db";
import { callTool, freshDb } from "./mcp.fixtures";

let db: Db;
let blade: number;
beforeEach(async () => {
	({ db, blade } = await freshDb());
});

describe("over MCP", () => {
	let canWrite = true;
	beforeEach(() => {
		canWrite = true;
	});
	const tool = (name: string, args: Record<string, unknown>) =>
		callTool(db, canWrite, name, args);

	test("counts stock and undoes it", async () => {
		const counted = await tool("record_count", { sku: "BLADE", counted: 7 });
		expect(counted.data).toMatchObject({ delta: 7, onHand: 7 });
		await tool("undo_stock_change", { batch_id: counted.data.batchId });
		const [level] = await db
			.select()
			.from(schema.stockLevels)
			.where(eq(schema.stockLevels.productId, blade));
		expect(level.onHand).toBe(0);
	});

	test("requested counts stay due until counted, and come back on undo", async () => {
		const due = async () =>
			(
				await db
					.select({
						requested: schema.stockLevels.countRequestedAt,
						counted: schema.stockLevels.lastCountedAt,
					})
					.from(schema.stockLevels)
					.where(eq(schema.stockLevels.productId, blade))
			).filter((l) => l.requested && (!l.counted || l.counted < l.requested))
				.length;
		const asked = await tool("request_counts", { skus: ["BLADE", "BLADE"] });
		expect(asked.data.added).toMatchObject([
			{ sku: "BLADE", location: "Warehouse" },
		]);
		expect(await due()).toBe(1);
		const cancelled = await tool("cancel_count_requests", {
			requests: asked.data.added,
		});
		expect(cancelled.data).toEqual({ cancelled: 1 });
		expect(await due()).toBe(0);
		await tool("request_counts", { skus: ["BLADE"] });
		expect(await due()).toBe(1);
		const counted = await tool("record_count", { sku: "BLADE", counted: 3 });
		expect(await due()).toBe(0);
		await tool("undo_stock_change", { batch_id: counted.data.batchId });
		expect(await due()).toBe(1);
	});

	test("counts_due covers every shelf, narrows by filter, and drops what's counted", async () => {
		await createProduct(db, "GROOVE", "simple");
		await createProduct(db, "KIT-SET", "bundle");
		const due = async (args: Record<string, unknown> = {}) =>
			(await tool("counts_due", args)).data;

		// Never counted is stale; a tool set has no shelf.
		const all = await due();
		expect(all.shelves.map((s: { sku: string }) => s.sku).sort()).toEqual([
			"BLADE",
			"GROOVE",
		]);
		expect(all.byReason).toEqual({ oversold: 0, requested: 0, stale: 2 });

		await tool("request_counts", { skus: ["GROOVE"] });
		const next = await due();
		expect(next.shelves[0]).toMatchObject({
			sku: "GROOVE",
			reason: "requested",
			location: "Warehouse",
		});
		expect((await due({ reasons: ["stale"] })).shelves).toMatchObject([
			{ sku: "BLADE" },
		]);
		expect((await due({ search: "blad" })).due).toBe(1);

		await tool("record_count", { sku: "GROOVE", counted: 4 });
		expect((await due()).shelves.map((s: { sku: string }) => s.sku)).toEqual([
			"BLADE",
		]);

		const elsewhere = await tool("counts_due", { location: "Nowhere" });
		expect(elsewhere.isError).toBe(true);
	});

	test("moves stock to another product, and one undo puts both back", async () => {
		const groove = await createProduct(db, "GROOVE", "simple");
		await tool("record_count", { sku: "BLADE", counted: 5 });
		const shelf = async (productId: number) =>
			(
				await db
					.select({ onHand: schema.stockLevels.onHand })
					.from(schema.stockLevels)
					.where(eq(schema.stockLevels.productId, productId))
			)[0]?.onHand ?? 0;

		const moved = await tool("move_stock_to_product", {
			from_sku: "BLADE",
			to_sku: "GROOVE",
			quantity: 3,
			reason: "Mislabeled",
		});
		expect(moved.data).toMatchObject({
			from: { sku: "BLADE", onHand: 2 },
			to: { sku: "GROOVE", onHand: 3 },
		});
		const [line] = await db
			.select()
			.from(schema.movements)
			.where(eq(schema.movements.productId, groove));
		expect(line).toMatchObject({
			reason: "product_move_in",
			reference: "via Claude",
			note: "Mislabeled: 3 BLADE to GROOVE",
		});

		const short = await tool("move_stock_to_product", {
			from_sku: "BLADE",
			to_sku: "GROOVE",
			quantity: 3,
			reason: "Mislabeled",
		});
		expect(short).toMatchObject({ isError: true });
		expect(short.data).toMatch("Warehouse has only 2 × BLADE");

		await tool("undo_stock_change", { batch_id: moved.data.batchId });
		expect(await shelf(blade)).toBe(5);
		expect(await shelf(groove)).toBe(0);
	});
});
