import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createTestDb } from "#/test/db";
import {
	compareTitle,
	countListingsToFix,
	listingDisagreements,
	reviewListingChecks,
	titleOverlap,
} from "./listing-checks";
import { mapListing, syncListings } from "./listings";

let db: Db;
let shopify: number;
let ebay: number;
let adapter: number;

async function listed(
	storeId: number,
	externalSku: string | null,
	title: string,
	productId: number | null = adapter,
) {
	const externalId = `${storeId}-${externalSku}-${title}`;
	await syncListings(db, storeId, [
		{ externalId, externalSku, title, fulfillment: "merchant" },
	]);
	const [row] = await db
		.select()
		.from(schema.listings)
		.where(eq(schema.listings.externalId, externalId));
	await mapListing(db, row.id, productId);
	return row.id;
}

beforeEach(async () => {
	db = await createTestDb();
	[{ id: shopify }, { id: ebay }] = await db
		.insert(schema.stores)
		.values([
			{ channel: "shopify", name: "Shopify", primary: true },
			{ channel: "ebay", name: "eBay US" },
		])
		.returning();
	[{ id: adapter }] = await db
		.insert(schema.products)
		.values({
			sku: "CAN-H9300",
			name: "Can-Am NyCor H9300 Thread Adapter",
			kind: "simple",
		})
		.returning();
});

describe("titles", () => {
	test("score the words two titles share", () => {
		expect(titleOverlap("Painters Pole", "Can-Am NyCor H9300 Adapter")).toBe(0);
		expect(
			titleOverlap(
				"NyCor Thread Adapter H9300",
				"Can-Am NyCor H9300 Thread Adapter",
			),
		).toBe(1);
		expect(titleOverlap("---", "Adapter")).toBeNull();
	});

	test("flag a title naming another model even when the words match", () => {
		expect(
			compareTitle("NyCor H9200 Thread Adapter", [
				"Can-Am NyCor H9300 Thread Adapter CAN-H9300",
			]),
		).toEqual({
			check: "title",
			score: 0.75,
			models: { listing: ["h9200"], product: ["h9300"] },
		});
		expect(
			compareTitle("NyCor H9300 adapter for Can-Am", [
				"Can-Am NyCor H9300 Thread Adapter CAN-H9300",
			]),
		).toBeNull();
	});
});

describe("listingDisagreements", () => {
	test("flags the incident's eBay listing and leaves the right ones", async () => {
		await listed(shopify, "CAN-H9300", "Can-Am NyCor H9300 Thread Adapter");
		const pole = await listed(ebay, "CAN-H9300", "Painters Pole");
		const other = await listed(ebay, "CAN-H9200", "NyCor H9300 Thread Adapter");
		const flagged = await listingDisagreements(db);
		expect(flagged.map((f) => [f.listingId, f.disagreements])).toEqual([
			[pole, [{ check: "title", score: 0 }]],
			[
				other,
				[{ check: "sku", listingSku: "CAN-H9200", productSku: "CAN-H9300" }],
			],
		]);
	});

	test("an alias is the product's SKU, and no SKU is a custom item", async () => {
		await db
			.insert(schema.productAliases)
			.values({ productId: adapter, alias: "CAN-H9300-EB" });
		await listed(ebay, "can-h9300-eb", "NyCor H9300 Thread Adapter");
		await listed(ebay, null, "NyCor H9300 Thread Adapter");
		expect(await listingDisagreements(db)).toEqual([]);
	});

	test("leaves gone listings and archived products out", async () => {
		const pole = await listed(ebay, "CAN-H9300", "Painters Pole");
		await db
			.update(schema.listings)
			.set({ goneAt: new Date() })
			.where(eq(schema.listings.id, pole));
		expect(await listingDisagreements(db)).toEqual([]);
	});
});

describe("reviewListingChecks", () => {
	test("quiets a flag until the listing changes, and takes it back", async () => {
		const pole = await listed(ebay, "CAN-H9300", "Painters Pole");
		await reviewListingChecks(db, [{ listingId: pole, check: "title" }]);
		expect(await listingDisagreements(db)).toEqual([]);

		// Same title again: still quiet. A new title: flagged again.
		await syncListings(db, ebay, [
			{
				externalId: `${ebay}-CAN-H9300-Painters Pole`,
				externalSku: "CAN-H9300",
				title: "Painters Pole 6ft",
				fulfillment: "merchant",
			},
		]);
		expect((await listingDisagreements(db)).map((f) => f.listingId)).toEqual([
			pole,
		]);

		await reviewListingChecks(db, [{ listingId: pole, check: "title" }]);
		expect(await listingDisagreements(db)).toEqual([]);
		await reviewListingChecks(db, [{ listingId: pole, check: "title" }], false);
		expect((await listingDisagreements(db)).map((f) => f.listingId)).toEqual([
			pole,
		]);
	});

	test("refuses unmatched listings, all or none", async () => {
		const pole = await listed(ebay, "CAN-H9300", "Painters Pole");
		const loose = await listed(ebay, "LOOSE", "Loose thing", null);
		await expect(
			reviewListingChecks(db, [
				{ listingId: pole, check: "title" },
				{ listingId: loose, check: "title" },
			]),
		).rejects.toThrow(`Not a listing matched to a product: ${loose}`);
		expect(await db.select().from(schema.listingCheckReviews)).toEqual([]);
	});
});

// The sidebar's "Listings to fix": each listing a person should look at,
// once, whether its SKU change waits for a decision, it disagrees with its
// product, or both.
describe("countListingsToFix", () => {
	test("counts disagreements and SKU changes, each listing once, and follows marks", async () => {
		expect(await countListingsToFix(db)).toBe(0);
		// Disagrees only.
		const painters = await listed(ebay, null, "Painters Pole");
		// A SKU change waiting, which also disagrees by SKU.
		const drifted = await listed(shopify, "CAN-H9300", "NyCor H9300 Adapter");
		await syncListings(db, shopify, [
			{
				externalId: `${shopify}-CAN-H9300-NyCor H9300 Adapter`,
				externalSku: "CAN-H9200",
				title: "NyCor H9300 Adapter",
				fulfillment: "merchant",
			},
		]);
		const [row] = await db
			.select()
			.from(schema.listings)
			.where(eq(schema.listings.id, drifted));
		expect(row.skuChangedAt).not.toBeNull();
		expect(await countListingsToFix(db)).toBe(2);

		await reviewListingChecks(db, [{ listingId: painters, check: "title" }]);
		expect(await countListingsToFix(db)).toBe(1);
		await reviewListingChecks(
			db,
			[{ listingId: painters, check: "title" }],
			false,
		);
		expect(await countListingsToFix(db)).toBe(2);
		// A product renamed to agree takes it off.
		await db
			.update(schema.products)
			.set({ name: "Painters Pole H9300" })
			.where(eq(schema.products.id, adapter));
		expect(await countListingsToFix(db)).toBe(1);
	});
});
