import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { renameProductSku, undoSkuRename } from "#/products/sku";
import { createProduct, createTestDb } from "#/test/db";
import { relinkListings, unlinkListings } from "./listing-edits";
import { mapListing, matchListings, syncListings } from "./listings";
import {
	countSkuChanges,
	listSkuChanges,
	reopenSkuChange,
	resolveSkuChange,
} from "./sku-changes";

let db: Db;
let shopify: number;
let tiktok: number;
let h9200: number;

// The Can-Am adapter: Shopify's listing 9200 sold H9200 under the wrong
// SKU, and someone fixed the SKU on Shopify.
async function list(storeId: number, externalId: string, sku: string | null) {
	await syncListings(db, storeId, [
		{
			externalId,
			externalSku: sku,
			title: `NyCor adapter ${externalId} - Default Title`,
			fulfillment: "merchant",
		},
	]);
	const [row] = await db
		.select()
		.from(schema.listings)
		.where(eq(schema.listings.externalId, externalId));
	return row.id;
}

const listingRow = async (id: number) =>
	(
		await db.select().from(schema.listings).where(eq(schema.listings.id, id))
	)[0];

const productBySku = async (sku: string) =>
	(
		await db.select().from(schema.products).where(eq(schema.products.sku, sku))
	)[0];

const aliasesOf = async (productId: number) =>
	(
		await db
			.select({ alias: schema.productAliases.alias })
			.from(schema.productAliases)
			.where(eq(schema.productAliases.productId, productId))
	)
		.map((a) => a.alias)
		.sort();

// A matched listing whose SKU then changed on Shopify, from H9300 to to.
async function drifted(to: string) {
	const id = await list(shopify, "9200", "H9300");
	await mapListing(db, id, h9200);
	await list(shopify, "9200", to);
	return id;
}

beforeEach(async () => {
	db = await createTestDb();
	[{ id: shopify }, { id: tiktok }] = await db
		.insert(schema.stores)
		.values([
			{ channel: "shopify", name: "Shopify", primary: true },
			{ channel: "tiktok", name: "TikTok" },
		])
		.returning();
	h9200 = await createProduct(db, "H9200", "simple");
});

describe("a matched listing's SKU changes", () => {
	test("keeps its product and waits, and no product is made", async () => {
		const id = await drifted("CAN-H9200");
		const { created } = await matchListings(db);

		expect(created).toBe(0);
		expect(await productBySku("CAN-H9200")).toBeUndefined();
		const row = await listingRow(id);
		expect(row.productId).toBe(h9200);
		expect(row.skuChangedFrom).toBe("H9300");
		expect(await countSkuChanges(db)).toBe(1);
		expect(await listSkuChanges(db)).toMatchObject([
			{
				listingId: id,
				store: "Shopify",
				title: "NyCor adapter 9200",
				from: "H9300",
				to: "CAN-H9200",
				product: { sku: "H9200" },
				owner: null,
			},
		]);
	});

	test("changing back to the SKU it had ends the wait", async () => {
		const id = await drifted("CAN-H9200");
		// A second change keeps where it started.
		await list(shopify, "9200", "OTHER");
		expect((await listingRow(id)).skuChangedFrom).toBe("H9300");
		await list(shopify, "9200", "h9300 ");
		const row = await listingRow(id);
		expect(row.skuChangedAt).toBeNull();
		expect(row.productId).toBe(h9200);
	});

	test("a new SKU naming its product, or only new capitals, isn't a change", async () => {
		await db
			.insert(schema.productAliases)
			.values({ alias: "H9200-AMZ", productId: h9200 });
		const id = await drifted("h9200");
		expect((await listingRow(id)).skuChangedAt).toBeNull();
		await list(shopify, "9200", "H9200-AMZ");
		await list(shopify, "9200", "h9200-amz");
		await list(shopify, "9200", null);
		expect((await listingRow(id)).skuChangedAt).toBeNull();
		expect((await listingRow(id)).productId).toBe(h9200);
	});

	test("names the product that has the new SKU as the likely answer", async () => {
		await createProduct(db, "H9300", "simple");
		const id = await list(shopify, "9200", "H9200");
		await mapListing(db, id, h9200);
		await list(shopify, "9200", "h9300");
		const [change] = await listSkuChanges(db);
		expect(change.owner).toMatchObject({ sku: "H9300", archived: false });
		// Moving it is never automatic.
		await matchListings(db);
		expect((await listingRow(id)).productId).toBe(h9200);
	});

	test("unmatched listings still match or become products as before", async () => {
		const loose = await list(shopify, "loose", "H9200");
		const fresh = await list(shopify, "fresh", "NEW-ONE");
		await list(shopify, "fresh", "NEWER");
		expect((await listingRow(fresh)).skuChangedAt).toBeNull();
		const { created } = await matchListings(db);
		expect(created).toBe(1);
		expect((await listingRow(loose)).productId).toBe(h9200);
		expect((await listingRow(fresh)).productId).toBe(
			(await productBySku("NEWER")).id,
		);
		expect(await productBySku("NEW-ONE")).toBeUndefined();
	});

	test("unlinking or relinking ends the wait", async () => {
		await createProduct(db, "OTHER", "simple");
		const id = await drifted("CAN-H9200");
		await relinkListings(db, [id], "OTHER");
		expect((await listingRow(id)).skuChangedAt).toBeNull();
		const other = await drifted("CAN-H9200");
		await unlinkListings(db, [other]);
		const row = await listingRow(other);
		expect(row.skuChangedAt).toBeNull();
	});

	test("a pending change can't outlive the listing's product", async () => {
		const id = await drifted("CAN-H9200");
		await expect(
			db
				.update(schema.listings)
				.set({ productId: null })
				.where(eq(schema.listings.id, id)),
		).rejects.toThrow();
	});
});

describe("resolveSkuChange", () => {
	test("rename gives the product the new SKU and keeps the old as an alias", async () => {
		const id = await drifted("CAN-H9200");
		const done = await resolveSkuChange(db, id, "CAN-H9200", {
			action: "rename",
		});
		expect(done.outcome).toMatchObject({
			action: "rename",
			rename: { was: "H9200", sku: "CAN-H9200", aliasAdded: "H9200" },
		});
		expect((await productBySku("CAN-H9200")).id).toBe(h9200);
		expect(await aliasesOf(h9200)).toEqual(["H9200"]);
		expect((await listingRow(id)).skuChangedAt).toBeNull();
		expect(await countSkuChanges(db)).toBe(0);

		await reopenSkuChange(db, done);
		expect((await productBySku("H9200")).id).toBe(h9200);
		expect(await aliasesOf(h9200)).toEqual([]);
		const row = await listingRow(id);
		expect(row.skuChangedFrom).toBe("H9300");
		expect(row.skuChangedAt).toEqual(done.since);
	});

	test("rename is refused when another product has the SKU", async () => {
		await createProduct(db, "CAN-H9200", "simple");
		const id = await drifted("can-h9200");
		await expect(
			resolveSkuChange(db, id, "can-h9200", { action: "rename" }),
		).rejects.toThrow(
			/CAN-H9200 already exists; move the listing to CAN-H9200/,
		);
		expect((await listingRow(id)).skuChangedAt).not.toBeNull();
	});

	test("move puts the listing on another product, and back on undo", async () => {
		const h9300 = await createProduct(db, "H9300", "simple");
		const id = await drifted("CAN-H9300");
		await expect(
			resolveSkuChange(db, id, "CAN-H9300", { action: "move", sku: "H9200" }),
		).rejects.toThrow(/already sells/);
		const done = await resolveSkuChange(db, id, "CAN-H9300", {
			action: "move",
			sku: "H9300",
		});
		expect((await listingRow(id)).productId).toBe(h9300);
		expect((await listingRow(id)).skuChangedAt).toBeNull();

		await reopenSkuChange(db, done);
		expect((await listingRow(id)).productId).toBe(h9200);
		expect((await listingRow(id)).skuChangedAt).not.toBeNull();
	});

	test("split makes a product filled in from the one it sold, never its image or barcode", async () => {
		const [catalog] = await db
			.insert(schema.catalogs)
			.values({ name: "Can-Am" })
			.returning();
		const [group] = await db
			.insert(schema.productGroups)
			.values({ name: "NyCor adapters" })
			.returning();
		const [supplier] = await db
			.insert(schema.suppliers)
			.values({ code: "NYC", name: "NyCor" })
			.returning();
		await db
			.update(schema.products)
			.set({
				catalogId: catalog.id,
				groupId: group.id,
				variantName: "9200",
				imageUrl: "https://example.com/h9200.jpg",
				barcode: "0123456789012",
				weightGrams: 300,
			})
			.where(eq(schema.products.id, h9200));
		await db.insert(schema.productSuppliers).values({
			productId: h9200,
			supplierId: supplier.id,
			supplierSku: "NC-9200",
			supplierCount: 1,
			cost: 12,
		});
		const id = await drifted("CAN-H9300");

		const done = await resolveSkuChange(db, id, "CAN-H9300", {
			action: "split",
			copy: ["catalog", "group", "suppliers", "size"],
		});
		const made = await productBySku("CAN-H9300");
		expect(done.outcome).toEqual({
			action: "split",
			productId: made.id,
			sku: "CAN-H9300",
			copied: ["catalog", "group", "suppliers", "size"],
		});
		expect(made).toMatchObject({
			name: "NyCor adapter 9200",
			catalogId: catalog.id,
			groupId: group.id,
			variantName: null,
			imageUrl: null,
			barcode: null,
			weightGrams: 300,
		});
		const terms = await db
			.select()
			.from(schema.productSuppliers)
			.where(eq(schema.productSuppliers.productId, made.id));
		expect(terms).toMatchObject([
			{ supplierId: supplier.id, supplierSku: null, cost: 12 },
		]);
		expect((await listingRow(id)).productId).toBe(made.id);

		const { splitProduct } = await reopenSkuChange(db, done);
		expect(splitProduct).toEqual({ sku: "CAN-H9300", now: "deleted" });
		expect(await productBySku("CAN-H9300")).toBeUndefined();
		expect((await listingRow(id)).productId).toBe(h9200);
	});

	test("keep makes the new SKU an alias of the product", async () => {
		const id = await drifted("H9200-SHOP");
		const done = await resolveSkuChange(db, id, "H9200-SHOP", {
			action: "keep",
		});
		expect(await aliasesOf(h9200)).toEqual(["H9200-SHOP"]);
		expect((await listingRow(id)).skuChangedAt).toBeNull();
		// Undo takes the alias away and the change waits again.
		await reopenSkuChange(db, done);
		expect(await aliasesOf(h9200)).toEqual([]);
		expect((await listingRow(id)).skuChangedAt).not.toBeNull();
	});

	test("undoing keep or rename puts back every change it settled", async () => {
		// TikTok's listing of H9200 changed to the same new SKU.
		const other = await list(tiktok, "tt-9200", "H9300");
		await mapListing(db, other, h9200);
		await list(tiktok, "tt-9200", "CAN-H9200");
		const id = await drifted("CAN-H9200");
		const before = await listingRow(other);
		expect(await countSkuChanges(db)).toBe(2);

		for (const action of ["keep", "rename"] as const) {
			const done = await resolveSkuChange(db, id, "CAN-H9200", { action });
			expect(await countSkuChanges(db)).toBe(0);
			await reopenSkuChange(db, done);
			expect(await countSkuChanges(db)).toBe(2);
			const back = await listingRow(other);
			expect(back.skuChangedAt).toEqual(before.skuChangedAt);
			expect(back.skuChangedFrom).toBe("H9300");
		}
	});

	test("undoing a product page rename puts back the changes it settled", async () => {
		const id = await drifted("CAN-H9200");
		const rename = await renameProductSku(db, h9200, "CAN-H9200");
		expect(rename.settled.map((s) => s.listingId)).toEqual([id]);
		expect(await countSkuChanges(db)).toBe(0);
		await undoSkuRename(db, rename);
		expect((await listingRow(id)).skuChangedFrom).toBe("H9300");
		expect(await countSkuChanges(db)).toBe(1);
	});

	test("refused once the SKU changed again or the change is settled", async () => {
		const id = await drifted("CAN-H9200");
		await list(shopify, "9200", "CAN-H9200-B");
		await expect(
			resolveSkuChange(db, id, "CAN-H9200", { action: "rename" }),
		).rejects.toThrow(/look again/);
		await list(shopify, "9200", "H9300");
		await expect(
			resolveSkuChange(db, id, "H9300", { action: "keep" }),
		).rejects.toThrow(/no SKU change waiting/);
	});

	test("other stores' listings stay on the product through a rename", async () => {
		const other = await list(tiktok, "tt-9200", "H9200");
		await mapListing(db, other, h9200);
		const id = await drifted("CAN-H9200");
		await resolveSkuChange(db, id, "CAN-H9200", { action: "rename" });
		// TikTok still says H9200, which is now an alias: no change, no new product.
		await list(tiktok, "tt-9200", "H9200");
		await matchListings(db);
		expect((await listingRow(other)).productId).toBe(h9200);
		expect(await productBySku("H9200")).toBeUndefined();
	});
});
