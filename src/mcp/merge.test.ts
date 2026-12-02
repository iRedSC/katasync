import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct } from "#/test/db";
import { callTool, freshDb } from "./mcp.fixtures";

let db: Db;
let blade: number;
let duplicate: number;

beforeEach(async () => {
	({ db, blade } = await freshDb());
	duplicate = await createProduct(db, "BLADE-OLD", "simple");
	await db.insert(schema.productAliases).values({
		alias: "BLADE-AMZ",
		productId: duplicate,
	});
});

const tool = (name: string, args: Record<string, unknown>) =>
	callTool(db, true, name, args);

const archived = async (id: number) =>
	(
		await db
			.select({ archivedAt: schema.products.archivedAt })
			.from(schema.products)
			.where(eq(schema.products.id, id))
	)[0].archivedAt !== null;

describe("merge_products", () => {
	test("a dry run says what moves and changes nothing; applying does it", async () => {
		const args = { source: "BLADE-OLD", target: "BLADE" };

		const preview = await tool("merge_products", { ...args, dry_run: true });
		expect(preview.isError).toBe(false);
		expect(preview.data.mergeId).toBeNull();
		expect(preview.data.moved).toEqual([{ what: "aliases", count: 1 }]);
		expect(await archived(duplicate)).toBe(false);

		const applied = await tool("merge_products", { ...args, dry_run: false });
		expect(applied.data.mergeId).toBeGreaterThan(0);
		expect(applied.data.pushProblems).toEqual([]);
		expect(await archived(duplicate)).toBe(true);
		const aliases = await db
			.select()
			.from(schema.productAliases)
			.orderBy(schema.productAliases.alias);
		expect(aliases).toEqual([
			{ alias: "BLADE-AMZ", productId: blade },
			{ alias: "BLADE-OLD", productId: blade },
		]);
	});

	test("a refusal says why", async () => {
		await createProduct(db, "SET", "bundle");
		const refused = await tool("merge_products", {
			source: "SET",
			target: "BLADE",
			dry_run: true,
		});
		expect(refused.isError).toBe(true);
		expect(refused.data).toContain(
			"SET is a tool set and BLADE a simple product",
		);
	});

	test("unmerge_products undoes it by the SKU the source had", async () => {
		await tool("merge_products", {
			source: "BLADE-OLD",
			target: "BLADE",
			dry_run: false,
		});

		const undone = await tool("unmerge_products", { sku: "BLADE-OLD" });

		expect(undone.data).toMatchObject({
			sku: "BLADE-OLD",
			target: "BLADE",
			problems: [],
		});
		expect(await archived(duplicate)).toBe(false);
		const [alias] = await db.select().from(schema.productAliases);
		expect(alias).toEqual({ alias: "BLADE-AMZ", productId: duplicate });
	});
});
