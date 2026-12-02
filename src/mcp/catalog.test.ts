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

	test("creates boxes all or none, named only when asked", async () => {
		const made = await tool("create_boxes", {
			boxes: [
				{ length_in: 3, width_in: 3, height_in: 6, weight_oz: 0 },
				{
					name: "Mailer",
					length_in: 9,
					width_in: 6,
					height_in: 1,
					weight_oz: 1,
				},
			],
		});
		expect(made.data).toMatchObject([
			{ box: "3 × 3 × 6" },
			{ box: "Mailer 9 × 6 × 1" },
		]);
		const bad = await tool("create_boxes", {
			boxes: [
				{ length_in: 4, width_in: 4, height_in: 4, weight_oz: 1 },
				{ length_in: 0, width_in: 5, height_in: 5, weight_oz: 1 },
			],
		});
		expect(bad).toMatchObject({ isError: true });
		expect(await db.select().from(schema.packages)).toHaveLength(2);
	});

	test("changes product details, kit parts, and builds kits", async () => {
		const kit = await createProduct(db, "KIT", "kit");
		const product = await tool("update_product", {
			sku: "BLADE",
			unit_cost: 1.5,
			weight_oz: 2,
			barcode: "123",
		});
		expect(product.data).toMatchObject({
			unitCost: 1.5,
			weightGrams: 57,
			barcode: "123",
		});
		const dupe = await tool("update_product", { sku: "KIT", barcode: "123" });
		expect(dupe.data).toMatch(/already on BLADE/);

		await tool("set_components", {
			sku: "KIT",
			components: [{ sku: "BLADE", quantity: 2 }],
		});
		await tool("record_count", { sku: "BLADE", counted: 4 });
		const built = await tool("assemble_kits", { sku: "KIT", quantity: 2 });
		expect(built.isError).toBe(false);
		const short = await tool("assemble_kits", { sku: "KIT", quantity: 1 });
		expect(short.isError).toBe(true);
		const levels = await db.select().from(schema.stockLevels);
		expect(
			Object.fromEntries(levels.map((l) => [l.productId, l.onHand])),
		).toEqual({ [blade]: 0, [kit]: 2 });
	});

	test("groups variants by name, refuses a shared label, and undoes", async () => {
		await createProduct(db, "GROOVE", "simple");
		const grouped = await tool("set_variant_groups", {
			products: [
				{ sku: "BLADE", group: "Cutters", variant_name: "Blade" },
				{ sku: "GROOVE", group: "Cutters", variant_name: "Groove" },
			],
		});
		expect(grouped.data).toEqual([
			{
				sku: "BLADE",
				before: null,
				after: { group: "Cutters", variant_name: "Blade" },
			},
			{
				sku: "GROOVE",
				before: null,
				after: { group: "Cutters", variant_name: "Groove" },
			},
		]);

		const clash = await tool("update_product", {
			sku: "GROOVE",
			variant_name: "BLADE",
		});
		expect(clash).toMatchObject({ isError: true });
		expect(clash.data).toMatch("Cutters already has a variant called BLADE");

		const renamed = await tool("rename_variant_group", {
			group: "cutters",
			name: "Cutting wheels",
		});
		expect(renamed.data).toEqual({
			before: "Cutters",
			after: "Cutting wheels",
		});

		await tool("set_variant_groups", {
			products: grouped.data.map(
				(r: { sku: string; before: { group: string } | null }) => ({
					sku: r.sku,
					group: r.before?.group ?? null,
				}),
			),
		});
		expect(await db.select().from(schema.productGroups)).toEqual([]);
		const rows = await db
			.select({ groupId: schema.products.groupId })
			.from(schema.products);
		expect(rows.every((r) => r.groupId === null)).toBe(true);
	});
});
