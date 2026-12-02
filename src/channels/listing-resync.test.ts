import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct, createTestDb } from "#/test/db";
import { shopifyRemote } from "./listing-remote";
import { busy, fakeRemotes, noHold } from "./listing-remote.fixtures";
import { resyncListing } from "./listing-resync";
import { type ChannelListing, mapListing, syncListings } from "./listings";

let db: Db;
let shopify: number;
let h9200: number;
let h9300: number;
let fake: ReturnType<typeof fakeRemotes>;

const shown: ChannelListing = {
	externalId: "gid://v/1",
	externalSku: "CAN-H9200",
	title: "NyCor H9200 Adapter",
	fulfillment: "merchant",
	status: "ACTIVE",
};

// The listing as katasync last read it, matched to H9200, and the channel
// showing `now`.
async function listed(now: Partial<ChannelListing> | null = {}) {
	await syncListings(db, shopify, [shown]);
	const [row] = await db.select().from(schema.listings);
	await mapListing(db, row.id, h9200);
	if (now)
		fake.channels.shopify.set(shown.externalId, {
			listing: { ...shown, ...now },
			imageUrl: "https://cdn/h9200.jpg",
		});
	return row.id;
}

const resync = (id: number, replace = false) =>
	resyncListing(db, id, { replace, remotes: fake.remotes, hold: noHold });

const row = async (id: number) =>
	(
		await db.select().from(schema.listings).where(eq(schema.listings.id, id))
	)[0];

beforeEach(async () => {
	db = await createTestDb();
	[{ id: shopify }] = await db
		.insert(schema.stores)
		.values({ channel: "shopify", name: "Shopify" })
		.returning();
	h9200 = await createProduct(db, "CAN-H9200", "simple");
	h9300 = await createProduct(db, "CAN-H9300", "simple");
	fake = fakeRemotes();
});

describe("resyncListing", () => {
	test("says nothing changed when nothing did, but fills a missing photo", async () => {
		const id = await listed();
		expect(await resync(id)).toEqual({
			listingId: id,
			outcome: "updated",
			changes: [{ field: "photo", was: null, now: "https://cdn/h9200.jpg" }],
			problems: [],
		});
		expect(await resync(id)).toMatchObject({ outcome: "current", changes: [] });
	});

	test("takes a new title and SKU through a sync's rules", async () => {
		const id = await listed({ externalSku: "CAN-H9300", title: "NyCor H9300" });
		const r = await resync(id);
		expect(r.outcome).toBe("updated");
		expect(r.changes).toEqual(
			expect.arrayContaining([
				{ field: "title", was: "NyCor H9200 Adapter", now: "NyCor H9300" },
				{ field: "sku", was: "CAN-H9200", now: "CAN-H9300" },
			]),
		);
		// A new SKU keeps its product and waits for someone to decide,
		// even when it names another product.
		expect(r.changes).not.toContainEqual(
			expect.objectContaining({ field: "product" }),
		);
		expect(await row(id)).toMatchObject({
			productId: h9200,
			skuChangedFrom: "CAN-H9200",
		});
	});

	test("marks one the channel no longer lists as gone", async () => {
		const id = await listed(null);
		const r = await resync(id);
		expect(r).toMatchObject({
			outcome: "gone",
			changes: [{ field: "gone", was: null, now: "gone" }],
		});
		expect((await row(id)).goneAt).not.toBeNull();
	});

	test("replace imports it fresh, keeping its product and its orders", async () => {
		const id = await listed({ title: "NyCor H9200 Thread Adapter" });
		await db
			.update(schema.listings)
			.set({ stockPush: { state: "unreported" } })
			.where(eq(schema.listings.id, id));
		const [order] = await db
			.insert(schema.orders)
			.values({
				storeId: shopify,
				externalId: "o1",
				name: "#1",
				placedAt: new Date(),
				fulfillmentStatus: "fulfilled",
				total: 10,
				sourceUpdatedAt: new Date(),
			})
			.returning();
		await db.insert(schema.orderLines).values({
			orderId: order.id,
			externalId: "l1",
			listingExternalId: shown.externalId,
			productId: h9200,
			title: "x",
			quantity: 1,
			unitPrice: 10,
		});

		const r = await resync(id, true);
		expect(r.outcome).toBe("replaced");
		expect(r.listingId).not.toBe(id);
		expect(r.changes).toContainEqual({
			field: "title",
			was: "NyCor H9200 Adapter",
			now: "NyCor H9200 Thread Adapter",
		});
		expect(await row(id)).toBeUndefined();
		expect(await row(r.listingId)).toMatchObject({
			productId: h9200,
			stockPush: null,
		});
		const linked = await db
			.select({ id: schema.listings.id })
			.from(schema.orderLines)
			.innerJoin(schema.orders, eq(schema.orders.id, schema.orderLines.orderId))
			.innerJoin(
				schema.listings,
				and(
					eq(schema.listings.storeId, schema.orders.storeId),
					eq(schema.listings.externalId, schema.orderLines.listingExternalId),
				),
			);
		expect(linked).toEqual([{ id: r.listingId }]);
	});

	// The H9200 incident: a new SKU must never cost a listing its product,
	// which would let matching remap it or make a product of it.
	test("replace keeps the product through a new SKU, waiting for a decision", async () => {
		const id = await listed({ externalSku: "CAN-H9300" });
		const r = await resync(id, true);
		expect(await row(r.listingId)).toMatchObject({
			productId: h9200,
			externalSku: "CAN-H9300",
			skuChangedFrom: "CAN-H9200",
		});
		expect((await row(r.listingId)).skuChangedAt).not.toBeNull();
	});

	test("replace keeps a SKU change already waiting for a decision", async () => {
		const id = await listed({ externalSku: "CAN-H9300" });
		await resync(id);
		const waiting = await row(id);
		const r = await resync(id, true);
		expect(await row(r.listingId)).toMatchObject({
			productId: h9200,
			skuChangedAt: waiting.skuChangedAt,
			skuChangedFrom: "CAN-H9200",
		});
	});

	test("replace keeps a product chosen while the channel was read", async () => {
		const id = await listed({ title: "NyCor H9200 Thread Adapter" });
		const read = fake.remotes.shopify.fetch;
		fake.remotes.shopify.fetch = async (l) => {
			await mapListing(db, id, h9300);
			return read(l);
		};
		const r = await resync(id, true);
		expect((await row(r.listingId)).productId).toBe(h9300);
	});

	test("replace refuses one the channel no longer lists, keeping it", async () => {
		const id = await listed(null);
		await expect(resync(id, true)).rejects.toThrow(/delete it instead/);
		expect(await row(id)).toMatchObject({ productId: h9200, goneAt: null });
	});

	test("waits for no sync: a busy channel changes nothing", async () => {
		const id = await listed({ title: "Other" });
		await expect(
			resyncListing(db, id, { remotes: fake.remotes, hold: busy }),
		).rejects.toThrow(/running/);
		expect((await row(id)).title).toBe(shown.title);
	});
});

// Through the real Shopify read, so a re-sync records what a sync would:
// refreshing a product reads the listing's photo, barcode and variant.
describe("a Shopify re-sync", () => {
	beforeEach(async () => {
		vi.stubEnv("SHOPIFY_STORE_DOMAIN", "example.invalid");
		vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "fixture");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					data: {
						productVariant: {
							id: shown.externalId,
							sku: "CAN-H9200",
							displayName: "NyCor H9200 Adapter - Brass",
							title: "Brass",
							barcode: "012345",
							image: { url: "https://cdn/brass.jpg" },
							inventoryItem: { id: "gid://i/1" },
							product: {
								tags: [],
								productType: "",
								vendor: "",
								status: "ACTIVE",
								featuredMedia: null,
							},
						},
					},
				}),
			),
		);
		await syncListings(db, shopify, [
			{
				...shown,
				details: {
					imageUrl: "https://cdn/old.jpg",
					barcode: null,
					variantTitle: null,
				},
			},
		]);
	});

	test.each([
		false,
		true,
	])("takes the variant's details (replace %s)", async (replace) => {
		const [{ id }] = await db.select().from(schema.listings);
		const r = await resyncListing(db, id, {
			replace,
			remotes: { ...fake.remotes, shopify: shopifyRemote },
			hold: noHold,
		});
		expect(await row(r.listingId)).toMatchObject({
			imageUrl: "https://cdn/brass.jpg",
			barcode: "012345",
			variantTitle: "Brass",
			detailsReported: true,
		});
	});
});
