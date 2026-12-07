import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { carry } from "#/purchasing/purchasing.fixtures";
import { createProduct } from "#/test/db";
import { callTool, freshDb } from "./mcp.fixtures";

let db: Db;
let canam: number;
beforeEach(async () => {
	({ db } = await freshDb());
	[{ id: canam }] = await db
		.insert(schema.suppliers)
		.values({ code: "CANAM", name: "CanAm" })
		.returning();
});

async function sells(sku: string, supplierSku: string | null, cost: number) {
	const id = await createProduct(db, sku, "simple");
	await carry(db, id, canam);
	await db.insert(schema.productSuppliers).values({
		productId: id,
		supplierId: canam,
		supplierCount: 1,
		supplierSku,
		cost,
	});
	return id;
}

const costOf = async (productId: number) =>
	(
		await db
			.select({ cost: schema.productSuppliers.cost })
			.from(schema.productSuppliers)
			.where(
				and(
					eq(schema.productSuppliers.productId, productId),
					eq(schema.productSuppliers.supplierId, canam),
				),
			)
	)[0].cost;

describe("over MCP", () => {
	let canWrite = true;
	beforeEach(() => {
		canWrite = true;
	});
	const tool = (name: string, args: Record<string, unknown>) =>
		callTool(db, canWrite, name, args);

	test("previews, imports, and undoes a price list", async () => {
		const h9100 = await sells("CAN-H9100", "H9100", 10);
		await sells("CAN-B700", null, 5);
		await sells("CAN-OLD", "OLD", 1);
		const rows = [
			{ supplier_sku: "H9100", cost: 11, msrp: 29.99 },
			{ supplier_sku: "B700-V1", cost: 6 },
			{ supplier_sku: "NEW-9", cost: 3, description: "New adapter" },
		];
		canWrite = false;
		const preview = await tool("preview_price_list", {
			supplier: "canam",
			rows,
		});
		expect(preview.data).toMatchObject({
			unchanged: 0,
			changes: [
				{
					sku: "CAN-H9100",
					before: { cost: 10 },
					after: { cost: 11 },
					percent: 10,
					msrp: 29.99,
				},
			],
			mismatches: [
				{ supplier_sku: "B700-V1", sku: "CAN-B700", pattern: "CAN-* ↔ *-V1" },
			],
			not_in_catalog: [{ supplier_sku: "NEW-9", description: "New adapter" }],
			missing_from_list: [{ sku: "CAN-OLD", supplier_sku: "OLD" }],
		});
		expect(await costOf(h9100)).toBe(10);

		canWrite = true;
		const done = await tool("import_price_list", {
			supplier: "canam",
			rows,
			tier: "Dealer",
		});
		expect(done.data).toMatchObject({ changed: 1, draft_lines_moved: 0 });
		expect(await costOf(h9100)).toBe(11);
		const undone = await tool("undo_price_list_import", {
			import_id: done.data.import_id,
		});
		expect(undone.data).toMatchObject({ restored: 1, kept: [] });
		expect(await costOf(h9100)).toBe(10);
	});

	test("sets tiers and reports spend toward them", async () => {
		const set = await tool("set_supplier_tiers", {
			supplier: "CanAm",
			period: "year",
			year_start_month: 7,
			tiers: [{ name: "Gold", amount: 80000 }],
		});
		expect(set.data.was).toEqual({
			period: { kind: "year", startMonth: 1 },
			tiers: [],
		});
		canWrite = false;
		const { data } = await tool("supplier_tier_spend", {});
		expect(data).toMatchObject([
			{
				supplier: { code: "CANAM" },
				period: { kind: "year", startMonth: 7 },
				cents: { spent: 0 },
				tiers: [{ name: "Gold", cents: 8_000_000, reached: false }],
			},
		]);
	});
});
