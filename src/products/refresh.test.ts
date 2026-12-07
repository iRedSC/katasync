import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import {
	type ChannelListing,
	fillProductImages,
	mapListing,
	syncListings,
} from "#/channels/listings";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct, createTestDb } from "#/test/db";
import { updateProductDetails } from "./details";
import { setVariantGroups } from "./groups";
import { addProductPhoto } from "./image";
import { mergeProducts } from "./merge/merge";
import { refreshProducts } from "./refresh";

let db: Db;
let shopify: number;
let tiktok: number;
let h9200: number;

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);

function listing(
	externalId: string,
	extra: Partial<ChannelListing> = {},
): ChannelListing {
	return {
		externalId,
		externalSku: externalId,
		title: externalId,
		fulfillment: "merchant",
		...extra,
	};
}

// Lists it on the store and matches it to the product.
async function sells(storeId: number, productId: number, l: ChannelListing) {
	await syncListings(db, storeId, [l]);
	const [row] = await db
		.select({ id: schema.listings.id })
		.from(schema.listings)
		.where(eq(schema.listings.externalId, l.externalId));
	await mapListing(db, row.id, productId);
	return row.id;
}

const product = async (id: number) =>
	(
		await db.select().from(schema.products).where(eq(schema.products.id, id))
	)[0];

beforeEach(async () => {
	db = await createTestDb();
	[{ id: shopify }, { id: tiktok }] = await db
		.insert(schema.stores)
		.values([
			{ channel: "shopify", name: "Shopify", primary: true },
			{ channel: "tiktok", name: "TikTok" },
		])
		.returning();
	h9200 = await createProduct(db, "CAN-H9200", "simple");
});

describe("refreshProducts", () => {
	test("takes each field from the listing and says what each was", async () => {
		const [group] = await db
			.insert(schema.productGroups)
			.values({ name: "NyCor adapters" })
			.returning();
		await db
			.update(schema.products)
			.set({
				name: "can-h9200 (fix me)",
				groupId: group.id,
				variantName: "Old",
				barcode: "111",
				imageUrl: "https://kept.example/mine.jpg",
				imageByHand: true,
			})
			.where(eq(schema.products.id, h9200));
		await sells(
			shopify,
			h9200,
			listing("CAN-H9200", {
				title: "NyCor Adapter - H9200",
				details: {
					imageUrl: "https://cdn.example/h9200.jpg",
					barcode: "0123456789012",
					variantTitle: "H9200",
				},
			}),
		);

		const [r] = await refreshProducts(db, ["can-h9200"]);
		expect(r).toMatchObject({
			sku: "CAN-H9200",
			outcome: "changed",
			store: "Shopify",
			skipped: [],
		});
		if (r.outcome !== "changed") throw new Error("Not changed");
		expect(r.changes).toEqual([
			{
				field: "name",
				before: "can-h9200 (fix me)",
				after: "NyCor Adapter - H9200",
			},
			{
				field: "imageUrl",
				before: "https://kept.example/mine.jpg",
				after: "https://cdn.example/h9200.jpg",
			},
			{ field: "barcode", before: "111", after: "0123456789012" },
			{ field: "variantName", before: "Old", after: "H9200" },
		]);
		const p = await product(h9200);
		expect(p).toMatchObject({
			name: "NyCor Adapter - H9200",
			imageUrl: "https://cdn.example/h9200.jpg",
			imageByHand: false,
			barcode: "0123456789012",
			variantName: "H9200",
		});

		// Undo puts every field back, the photo as chosen by hand again.
		await updateProductDetails(db, h9200, r.undo);
		expect(await product(h9200)).toMatchObject({
			name: "can-h9200 (fix me)",
			imageUrl: "https://kept.example/mine.jpg",
			imageByHand: true,
			barcode: "111",
			variantName: "Old",
		});
	});

	test("reports nothing when the product already matches", async () => {
		await sells(
			shopify,
			h9200,
			listing("CAN-H9200", {
				title: "CAN-H9200 - Default Title",
				details: { imageUrl: null, barcode: null, variantTitle: null },
			}),
		);
		await db
			.update(schema.products)
			.set({ imageUrl: "https://kept.example/mine.jpg", barcode: "111" })
			.where(eq(schema.products.id, h9200));
		const before = await product(h9200);

		// The listing shows no photo or barcode, so the product keeps its own.
		expect(await refreshProducts(db, ["CAN-H9200"])).toEqual([
			{
				sku: "CAN-H9200",
				productId: h9200,
				outcome: "unchanged",
				store: "Shopify",
				skipped: [],
			},
		]);
		expect(await product(h9200)).toEqual(before);
	});

	test("says why for a product no primary-store listing sells", async () => {
		await sells(tiktok, h9200, listing("CAN-H9200", { title: "Elsewhere" }));
		expect(await refreshProducts(db, ["CAN-H9200", "NOPE"])).toEqual([
			{
				sku: "CAN-H9200",
				outcome: "refused",
				reason: "No listing on Shopify sells it; match one to it first",
			},
			{ sku: "NOPE", outcome: "refused", reason: "There's no product NOPE" },
		]);
		expect((await product(h9200)).name).toBe("CAN-H9200");

		await db.update(schema.stores).set({ primary: false });
		const [none] = await refreshProducts(db, ["CAN-H9200"]);
		expect(none).toMatchObject({ outcome: "refused" });
		if (none.outcome !== "refused") throw new Error("Not refused");
		expect(none.reason).toMatch(/No store is primary/);
	});

	test("takes only the name until the store reports the rest", async () => {
		await sells(shopify, h9200, listing("CAN-H9200", { title: "Adapter" }));
		const [r] = await refreshProducts(db, ["CAN-H9200"]);
		expect(r).toMatchObject({
			outcome: "changed",
			changes: [{ field: "name", before: "CAN-H9200", after: "Adapter" }],
		});
		if (r.outcome !== "changed") throw new Error("Not changed");
		expect(r.skipped.map((s) => s.field)).toEqual([
			"imageUrl",
			"barcode",
			"variantName",
		]);
		expect(r.skipped[0].reason).toMatch(/next sync/);
	});

	test("skips a barcode another product has, and takes the rest", async () => {
		const other = await createProduct(db, "CAN-H9100", "simple");
		await db
			.update(schema.products)
			.set({ barcode: "999" })
			.where(eq(schema.products.id, other));
		await sells(
			shopify,
			h9200,
			listing("CAN-H9200", {
				title: "Adapter",
				details: { imageUrl: null, barcode: "999", variantTitle: null },
			}),
		);
		const [r] = await refreshProducts(db, ["CAN-H9200"]);
		expect(r).toMatchObject({
			outcome: "changed",
			changes: [{ field: "name" }],
			skipped: [{ field: "barcode", reason: "999 is already on CAN-H9100" }],
		});
		expect((await product(h9200)).barcode).toBeNull();
	});

	// One product's label clashing with its group must not cost the others
	// their answers, which carry their undo.
	test("skips a variant name its group already has, and answers for all", async () => {
		const small = await createProduct(db, "CAN-SMALL", "simple");
		const first = await createProduct(db, "FIRST", "simple");
		const last = await createProduct(db, "LAST", "simple");
		await setVariantGroups(db, [
			{ productId: small, group: "Adapters", variantName: "Small" },
			{ productId: h9200, group: "Adapters", variantName: "H9200" },
		]);
		const shown = { imageUrl: null, barcode: null };
		await sells(shopify, first, listing("FIRST", { title: "New First" }));
		await sells(
			shopify,
			h9200,
			listing("CAN-H9200", {
				title: "New H9200",
				details: { ...shown, variantTitle: "small" },
			}),
		);
		await sells(shopify, last, listing("LAST", { title: "New Last" }));

		const results = await refreshProducts(db, ["FIRST", "CAN-H9200", "LAST"]);
		expect(results.map((r) => [r.sku, r.outcome])).toEqual([
			["FIRST", "changed"],
			["CAN-H9200", "changed"],
			["LAST", "changed"],
		]);
		expect(results[1]).toMatchObject({
			changes: [{ field: "name", after: "New H9200" }],
			skipped: [
				{
					field: "variantName",
					reason: "Adapters already has a variant called small (CAN-SMALL)",
				},
			],
			undo: { name: "CAN-H9200" },
		});
		expect(await product(h9200)).toMatchObject({
			name: "New H9200",
			variantName: "H9200",
		});
	});

	test("refuses a merged product, naming the one it became", async () => {
		await createProduct(db, "CAN-H9100", "simple");
		const merged = await mergeProducts(db, {
			source: "CAN-H9200",
			target: "CAN-H9100",
			dryRun: false,
		});
		const sku = `CAN-H9200 (merged #${merged.mergeId})`;
		expect(await refreshProducts(db, [sku])).toEqual([
			{
				sku,
				outcome: "refused",
				reason:
					"CAN-H9200 was merged into CAN-H9100; refresh CAN-H9100 instead",
			},
		]);
	});

	test("refuses to pick between listings that differ", async () => {
		await sells(shopify, h9200, listing("A", { title: "One" }));
		await sells(shopify, h9200, listing("B", { title: "Two" }));
		const [r] = await refreshProducts(db, ["CAN-H9200"]);
		expect(r).toMatchObject({ outcome: "refused" });
		if (r.outcome !== "refused") throw new Error("Not refused");
		expect(r.reason).toMatch(/2 listings on Shopify/);

		// The one with the product's SKU is the one.
		await sells(shopify, h9200, listing("CAN-H9200", { title: "Right" }));
		expect(await refreshProducts(db, ["CAN-H9200"])).toMatchObject([
			{ outcome: "changed", changes: [{ field: "name", after: "Right" }] },
		]);
	});
});

describe("product photos", () => {
	test("one set by hand survives sync fills, even none", async () => {
		const bare = await createProduct(db, "BARE", "simple");
		const cleared = await createProduct(db, "CLEARED", "simple");
		await sells(shopify, h9200, listing("CAN-H9200"));
		await sells(shopify, bare, listing("BARE"));
		await sells(shopify, cleared, listing("CLEARED"));
		const mine = await addProductPhoto(db, PNG);
		await updateProductDetails(db, h9200, { imageUrl: mine });
		await updateProductDetails(db, cleared, { imageUrl: null });

		const filled = await fillProductImages(db, shopify, [
			{ externalId: "CAN-H9200", imageUrl: "https://cdn.example/wrong.jpg" },
			{ externalId: "BARE", imageUrl: "https://cdn.example/bare.jpg" },
			{ externalId: "CLEARED", imageUrl: "https://cdn.example/no.jpg" },
		]);
		expect(filled).toBe(1);
		expect((await product(h9200)).imageUrl).toBe(mine);
		expect((await product(bare)).imageUrl).toBe("https://cdn.example/bare.jpg");
		expect((await product(cleared)).imageUrl).toBeNull();
	});

	test("takes http(s) addresses and photos uploaded here, nothing else", async () => {
		await expect(
			updateProductDetails(db, h9200, { imageUrl: "javascript:alert(1)" }),
		).rejects.toThrow(/https:\/\//);
		await expect(
			updateProductDetails(db, h9200, { imageUrl: "/products/photo/999" }),
		).rejects.toThrow(/no product photo 999/);
		await expect(
			updateProductDetails(db, h9200, { imageUrl: "cdn.example/x.jpg" }),
		).rejects.toThrow(/https:\/\//);
		const saved = await updateProductDetails(db, h9200, {
			imageUrl: " https://cdn.example/x.jpg ",
		});
		expect(saved).toMatchObject({
			imageUrl: "https://cdn.example/x.jpg",
			imageByHand: true,
		});
	});
});

describe("listing details", () => {
	test("are kept from a channel that reported them, until it reports again", async () => {
		const get = async () =>
			(
				await db
					.select()
					.from(schema.listings)
					.where(eq(schema.listings.externalId, "X"))
			)[0];
		const details = {
			imageUrl: "https://cdn.example/x.jpg",
			barcode: " 123 ",
			variantTitle: "Red",
		};
		await syncListings(db, shopify, [listing("X", { details })]);
		expect(await get()).toMatchObject({
			imageUrl: "https://cdn.example/x.jpg",
			barcode: "123",
			variantTitle: "Red",
			detailsReported: true,
		});
		// A pass without details (another reader of the same store) keeps them.
		await syncListings(db, shopify, [listing("X")]);
		expect(await get()).toMatchObject({
			barcode: "123",
			detailsReported: true,
		});
		await syncListings(db, shopify, [
			listing("X", {
				details: { imageUrl: null, barcode: null, variantTitle: null },
			}),
		]);
		expect(await get()).toMatchObject({
			imageUrl: null,
			barcode: null,
			variantTitle: null,
			detailsReported: true,
		});
	});
});
