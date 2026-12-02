import { eq } from "drizzle-orm";
import { beforeEach, expect } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct, createTestDb } from "#/test/db";
import { fakeRemotes, noHold } from "./listing-remote.fixtures";
import { pushListingSku } from "./listing-sku-push";
import { type ChannelListing, mapListing, syncListings } from "./listings";

// For tests of SKU pushes: a store per channel, the adapter CAN-H9200, and
// channels in memory, fresh for each test.

type Channel = "shopify" | "ebay" | "amazon" | "tiktok";

export const w = {} as {
	db: Db;
	stores: Record<Channel, number>;
	adapter: number;
	fake: ReturnType<typeof fakeRemotes>;
};

export function freshPushWorld() {
	beforeEach(async () => {
		w.db = await createTestDb();
		const rows = await w.db
			.insert(schema.stores)
			.values([
				{ channel: "shopify", name: "Shopify" },
				{ channel: "ebay", name: "eBay US" },
				{ channel: "amazon", name: "Amazon US" },
				{ channel: "tiktok", name: "TikTok" },
			])
			.returning();
		w.stores = {
			shopify: rows[0].id,
			ebay: rows[1].id,
			amazon: rows[2].id,
			tiktok: rows[3].id,
		};
		w.adapter = await createProduct(w.db, "CAN-H9200", "simple");
		w.fake = fakeRemotes();
	});
}

// A listing both on the fake channel and here, matched to the adapter.
export async function listed(
	channel: Channel,
	externalId: string,
	externalSku: string | null,
) {
	const listing: ChannelListing = {
		externalId,
		externalSku,
		title: "NyCor H9200 Adapter",
		fulfillment: "merchant",
	};
	w.fake.channels[channel].set(externalId, { listing, imageUrl: null });
	await syncListings(w.db, w.stores[channel], [listing]);
	const row = await byExternalId(channel, externalId);
	await mapListing(w.db, row.id, w.adapter);
	return row.id;
}

export async function byExternalId(channel: Channel, externalId: string) {
	const [row] = await w.db
		.select()
		.from(schema.listings)
		.where(eq(schema.listings.externalId, externalId));
	expect(row?.storeId).toBe(w.stores[channel]);
	return row;
}

export const changes = () => w.db.select().from(schema.listingSkuPushes);
export const push = (id: number, sku: string, hold = noHold) =>
	pushListingSku(w.db, id, sku, { remotes: w.fake.remotes, hold });

// What a person does on the channel itself, and the sync that reads it.
export function setOnChannel(
	channel: Channel,
	externalId: string,
	sku: string,
) {
	const shown = w.fake.channels[channel].get(externalId);
	if (!shown) throw new Error(`${externalId} isn't listed`);
	w.fake.channels[channel].set(externalId, {
		...shown,
		listing: { ...shown.listing, externalSku: sku },
	});
}
export async function synced(channel: Channel, externalId: string) {
	const shown = w.fake.channels[channel].get(externalId);
	if (!shown) throw new Error(`${externalId} isn't listed`);
	await syncListings(w.db, w.stores[channel], [shown.listing]);
	return byExternalId(channel, externalId);
}

// Someone changed the adapter's Shopify SKU from CAN-H9300 to CAN-H9999 on
// Shopify, so the listing waits for a decision.
export async function waiting(channel: Channel, externalId: string) {
	const id = await listed(channel, externalId, "CAN-H9300");
	setOnChannel(channel, externalId, "CAN-H9999");
	expect(await synced(channel, externalId)).toMatchObject({
		productId: w.adapter,
		skuChangedFrom: "CAN-H9300",
	});
	return id;
}
