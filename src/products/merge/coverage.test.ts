import { getTableName, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, test } from "vitest";
import * as schema from "#/db/capability-schema";
import { refs, stays } from "./refs";

// A merge must say what happens to every column that names a product. A new
// one (a foreign key to products, or a product_id kept as a plain value)
// fails here until refs.ts moves it or says why it stays.

const snake = (name: string) =>
	name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function productColumns() {
	const found = new Set<string>();
	for (const value of Object.values(schema)) {
		if (!is(value, PgTable)) continue;
		const config = getTableConfig(value);
		for (const fk of config.foreignKeys) {
			const ref = fk.reference();
			if (getTableName(ref.foreignTable) !== "products") continue;
			for (const c of ref.columns) found.add(`${config.name}.${snake(c.name)}`);
		}
		for (const c of config.columns)
			if (/(^|_)product_id$/.test(snake(c.name)))
				found.add(`${config.name}.${snake(c.name)}`);
	}
	return found;
}

describe("what a merge does with each product column", () => {
	test("every column naming a product moves or says why it stays", () => {
		const handled = new Set([...Object.keys(refs), ...Object.keys(stays)]);
		const found = productColumns();
		expect(
			[...found].filter((c) => !handled.has(c)),
			"columns naming a product that merging doesn't handle; add them to refs or stays in src/products/merge/refs.ts",
		).toEqual([]);
		expect(
			[...handled].filter((c) => !found.has(c)),
			"handled columns that don't name a product (renamed or gone?)",
		).toEqual([]);
	});

	test("no column both moves and stays", () => {
		expect(Object.keys(refs).filter((c) => c in stays)).toEqual([]);
	});

	test("each ref is named for the column it moves", () => {
		for (const [name, r] of Object.entries(refs))
			expect(`${getTableName(r.table)}.${snake(r.column.name)}`).toBe(name);
	});

	test("finds the foreign keys it's guarding", () => {
		const found = productColumns();
		expect(found.has("listings.product_id")).toBe(true);
		expect(found.has("products.refurbished_from_id")).toBe(true);
		expect(found.has("dispatch_lines.product_id")).toBe(true);
		expect(found.size).toBeGreaterThan(30);
	});
});
