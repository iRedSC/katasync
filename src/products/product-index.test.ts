import { eq } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { productSearch } from "#/lib/product-search";
import { createProduct, createTestDb } from "#/test/db";
import { productIndex } from "./product-index";
import { renameProductSku } from "./sku";

let db: Db;

beforeEach(async () => {
	db = await createTestDb();
});

test("a product is found by its old SKU after a rename", async () => {
	// Named apart from either SKU, so only the old SKU can find it.
	const adapter = await createProduct(db, "H9300", "simple");
	await db
		.update(schema.products)
		.set({ name: "NyCor adapter" })
		.where(eq(schema.products.id, adapter));
	await createProduct(db, "H9200", "simple");
	await renameProductSku(db, adapter, "CAN-ADAPT");

	const index = await productIndex(db);
	expect(index.find((p) => p.id === adapter)?.codes).toEqual(["H9300"]);
	expect(productSearch(index, "h9300").map((p) => p.sku)).toEqual([
		"CAN-ADAPT",
	]);
});
