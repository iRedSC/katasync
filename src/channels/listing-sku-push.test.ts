import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { audited } from "#/audit/audited-db";
import { runAs } from "#/audit/context";
import { systemActor } from "#/auth/actor";
import type { Db } from "#/db/client";
import { auditEvents } from "#/db/identity-schema";
import * as schema from "#/db/schema";
import { createProduct, createTestDb } from "#/test/db";
import { syncEbay } from "./ebay";
import {
	amazonListingOf,
	ChannelRefusal,
	ebayRevisionError,
	ebaySkuRevision,
	tiktokSkuEdit,
} from "./listing-remote";
import { busy, fakeRemotes, noHold } from "./listing-remote.fixtures";
import { resyncListing } from "./listing-resync";
import { pushListingSku, skuSetByKatasync } from "./listing-sku-push";
import { settleSentByItem } from "./listing-sku-taken";
import { type ChannelListing, mapListing, syncListings } from "./listings";

let db: Db;
let stores: Record<"shopify" | "ebay" | "amazon", number>;
let adapter: number;
let fake: ReturnType<typeof fakeRemotes>;

// A listing both on the fake channel and here, matched to the adapter.
async function listed(
	channel: keyof typeof stores,
	externalId: string,
	externalSku: string | null,
) {
	const listing: ChannelListing = {
		externalId,
		externalSku,
		title: "NyCor H9200 Adapter",
		fulfillment: "merchant",
	};
	fake.channels[channel].set(externalId, { listing, imageUrl: null });
	await syncListings(db, stores[channel], [listing]);
	const row = await byExternalId(channel, externalId);
	await mapListing(db, row.id, adapter);
	return row.id;
}

async function byExternalId(channel: keyof typeof stores, externalId: string) {
	const [row] = await db
		.select()
		.from(schema.listings)
		.where(eq(schema.listings.externalId, externalId));
	expect(row?.storeId).toBe(stores[channel]);
	return row;
}

const changes = () => db.select().from(schema.listingSkuPushes);
const push = (id: number, sku: string, hold = noHold) =>
	pushListingSku(db, id, sku, { remotes: fake.remotes, hold });

beforeEach(async () => {
	db = await createTestDb();
	const rows = await db
		.insert(schema.stores)
		.values([
			{ channel: "shopify", name: "Shopify" },
			{ channel: "ebay", name: "eBay US" },
			{ channel: "amazon", name: "Amazon US" },
		])
		.returning();
	stores = { shopify: rows[0].id, ebay: rows[1].id, amazon: rows[2].id };
	adapter = await createProduct(db, "CAN-H9200", "simple");
	fake = fakeRemotes();
});

describe("pushListingSku", () => {
	test("changes it on the channel, then here, keeping the product", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		expect(await push(id, " CAN-H9200 ")).toMatchObject({
			listingId: id,
			was: "CAN-H9300",
			now: "CAN-H9200",
		});
		expect(fake.channels.shopify.get("gid://v/1")?.listing.externalSku).toBe(
			"CAN-H9200",
		);
		const row = await byExternalId("shopify", "gid://v/1");
		expect(row).toMatchObject({ externalSku: "CAN-H9200", productId: adapter });
		expect(await changes()).toMatchObject([
			{
				listingId: id,
				fromSku: "CAN-H9300",
				toSku: "CAN-H9200",
				toExternalId: "gid://v/1",
				state: "confirmed",
			},
		]);
	});

	test("the audit log says who changed it, asked and answered", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		await runAs(systemActor("script"), "test:push", () =>
			pushListingSku(audited(db), id, "CAN-H9200", {
				remotes: fake.remotes,
				hold: noHold,
			}),
		);
		const logged = await db
			.select()
			.from(auditEvents)
			.where(eq(auditEvents.tableName, "listing_sku_pushes"));
		expect(logged).toMatchObject([
			{ op: "insert", systemName: "script", operation: "test:push" },
			{
				op: "update",
				systemName: "script",
				changedFields: ["settled_at", "state", "to_external_id"],
			},
		]);
	});

	test("the next sync sees the new SKU as nothing new", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		await push(id, "CAN-H9200");
		const shown = fake.channels.shopify.get("gid://v/1");
		if (!shown) throw new Error("not listed");
		await syncListings(db, stores.shopify, [shown.listing]);
		expect(await byExternalId("shopify", "gid://v/1")).toMatchObject({
			productId: adapter,
		});
		expect(
			await skuSetByKatasync(
				db,
				{ storeId: stores.shopify, externalId: "gid://v/1" },
				"CAN-H9200",
			),
		).toBe(true);
		expect(
			await skuSetByKatasync(
				db,
				{ storeId: stores.shopify, externalId: "gid://v/1" },
				"CAN-H9999",
			),
		).toBe(false);
	});

	test("a refusal changes nothing here and says why", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		fake.fail.next = new ChannelRefusal("Shopify refused it: SKU too long");
		await expect(push(id, "CAN-H9200")).rejects.toThrow("SKU too long");
		expect(await byExternalId("shopify", "gid://v/1")).toMatchObject({
			externalSku: "CAN-H9300",
		});
		expect(await changes()).toMatchObject([
			{ state: "refused", error: "Shopify refused it: SKU too long" },
		]);
		expect(
			await skuSetByKatasync(
				db,
				{ storeId: stores.shopify, externalId: "gid://v/1" },
				"CAN-H9200",
			),
		).toBe(false);
	});

	test("a lost answer stays sent until a re-sync shows it took", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		// The channel changed it, but the answer never came back.
		fake.fail.next = new Error("fetch failed");
		const shown = fake.channels.shopify.get("gid://v/1");
		if (!shown) throw new Error("not listed");
		await expect(push(id, "CAN-H9200")).rejects.toThrow(/re-sync the listing/);
		expect(await changes()).toMatchObject([{ state: "sent" }]);
		// A sync reading it now can tell the new SKU was ours.
		expect(
			await skuSetByKatasync(
				db,
				{ storeId: stores.shopify, externalId: "gid://v/1" },
				"CAN-H9200",
			),
		).toBe(true);

		fake.channels.shopify.set("gid://v/1", {
			...shown,
			listing: { ...shown.listing, externalSku: "CAN-H9200" },
		});
		await resyncListing(db, id, { remotes: fake.remotes, hold: noHold });
		expect(await changes()).toMatchObject([
			{ state: "confirmed", toExternalId: "gid://v/1" },
		]);
	});

	test("a sync reading a lost-answer SKU keeps the product with nothing to decide", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		fake.fail.next = new Error("fetch failed");
		const shown = fake.channels.shopify.get("gid://v/1");
		if (!shown) throw new Error("not listed");
		await expect(push(id, "CAN-H9200")).rejects.toThrow(/re-sync the listing/);
		// Here it still has the old SKU; the channel reports the pushed one.
		await syncListings(db, stores.shopify, [
			{ ...shown.listing, externalSku: "CAN-H9200" },
		]);
		expect(await byExternalId("shopify", "gid://v/1")).toMatchObject({
			productId: adapter,
			externalSku: "CAN-H9200",
			skuChangedAt: null,
		});
		// A SKU katasync didn't push still waits for a person.
		await syncListings(db, stores.shopify, [
			{ ...shown.listing, externalSku: "CAN-H9999" },
		]);
		expect(await byExternalId("shopify", "gid://v/1")).toMatchObject({
			productId: adapter,
			skuChangedFrom: "CAN-H9200",
		});
	});

	test("eBay keys it anew; the old key stays for its orders, and undo reuses it", async () => {
		const id = await listed("ebay", "CAN-H9300", "CAN-H9300");
		const pushed = await push(id, "CAN-H9200");
		expect(pushed.listingId).not.toBe(id);
		expect(await byExternalId("ebay", "CAN-H9200")).toMatchObject({
			id: pushed.listingId,
			externalSku: "CAN-H9200",
			productId: adapter,
			goneAt: null,
		});
		const old = await byExternalId("ebay", "CAN-H9300");
		expect(old.goneAt).not.toBeNull();
		expect(old.productId).toBe(adapter);

		const undone = await push(pushed.listingId, "CAN-H9300");
		expect(undone.listingId).toBe(id);
		expect(await byExternalId("ebay", "CAN-H9300")).toMatchObject({
			goneAt: null,
			productId: adapter,
		});
	});

	test("refuses before asking a channel that can't, or a listing that's gone", async () => {
		const amazon = await listed("amazon", "CAN-H9300", "CAN-H9300");
		await expect(push(amazon, "CAN-H9200")).rejects.toThrow(
			/Amazon SKUs can't change/,
		);
		const gone = await listed("shopify", "gid://v/1", "CAN-H9300");
		await db
			.update(schema.listings)
			.set({ goneAt: new Date() })
			.where(eq(schema.listings.id, gone));
		await expect(push(gone, "CAN-H9200")).rejects.toThrow(/gone/);
		await expect(push(gone, "  ")).rejects.toThrow(/empty/);
		expect(await changes()).toEqual([]);
	});

	test("waits for no sync: a busy channel changes nothing", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		await expect(push(id, "CAN-H9200", busy)).rejects.toThrow(
			/sync .* running/,
		);
		expect(await changes()).toEqual([]);
		expect(fake.channels.shopify.get("gid://v/1")?.listing.externalSku).toBe(
			"CAN-H9300",
		);
	});
});

describe("channel calls", () => {
	test("eBay's revision names the item and new SKU, escaped", () => {
		expect(ebaySkuRevision("123", "A&B")).toContain(
			"<Item><ItemID>123</ItemID><SKU>A&amp;B</SKU></Item>",
		);
	});

	test("eBay's warnings pass; its errors refuse", () => {
		const answer = (ack: string, severity: string) =>
			`<ReviseFixedPriceItemResponse><Ack>${ack}</Ack><Errors><LongMessage>Nope</LongMessage><SeverityCode>${severity}</SeverityCode></Errors></ReviseFixedPriceItemResponse>`;
		expect(ebayRevisionError(answer("Warning", "Warning"))).toBeNull();
		expect(ebayRevisionError(answer("Failure", "Error"))).toBe("Nope");
	});

	test("TikTok's edit keeps every SKU of the product", () => {
		expect(
			tiktokSkuEdit(
				{
					id: "p1",
					title: "Adapter",
					status: "ACTIVATE",
					skus: [
						{ id: "s1", seller_sku: "CAN-H9300" },
						{ id: "s2", seller_sku: "CAN-H9100" },
						{ id: "s3" },
					],
				},
				"s1",
				"CAN-H9200",
			),
		).toEqual({
			skus: [
				{ id: "s1", seller_sku: "CAN-H9200" },
				{ id: "s2", seller_sku: "CAN-H9100" },
				{ id: "s3", seller_sku: "" },
			],
		});
	});

	test("an Amazon listing reads as the listings report has it", () => {
		expect(
			amazonListingOf({
				sku: "CAN-H9200",
				summaries: [
					{
						marketplaceId: "ATVPDKIKX0DER",
						itemName: " Adapter ",
						status: ["BUYABLE", "DISCOVERABLE"],
					},
				],
				fulfillmentAvailability: [{ fulfillmentChannelCode: "AMAZON_NA" }],
			}),
		).toEqual({
			externalId: "CAN-H9200",
			externalSku: "CAN-H9200",
			title: "Adapter",
			fulfillment: "fba",
			status: "Active",
		});
	});
});

// eBay keys a listing by its SKU, so after it takes CAN-H9300 -> CAN-H9100
// the old key is gone there; with the answer lost, only the item the change
// went to shows that it took.
describe("an eBay SKU change whose answer was lost", () => {
	async function lost() {
		const id = await listed("ebay", "CAN-H9300", "CAN-H9300");
		fake.fail.lost = new Error("fetch failed");
		await expect(push(id, "CAN-H9100")).rejects.toThrow(/re-sync the listing/);
		expect(await changes()).toMatchObject([
			{ state: "sent", itemId: "item:CAN-H9300" },
		]);
		return id;
	}

	test("a re-sync finds it by its item and moves the listing, keeping its product", async () => {
		const id = await lost();
		const r = await resyncListing(db, id, {
			remotes: fake.remotes,
			hold: noHold,
		});
		const moved = await byExternalId("ebay", "CAN-H9100");
		expect(r).toMatchObject({ listingId: moved.id, outcome: "updated" });
		expect(r.changes).toContainEqual({
			field: "sku",
			was: "CAN-H9300",
			now: "CAN-H9100",
		});
		expect(moved).toMatchObject({
			productId: adapter,
			goneAt: null,
			skuChangedAt: null,
		});
		expect((await byExternalId("ebay", "CAN-H9300")).goneAt).not.toBeNull();
		expect(await changes()).toMatchObject([
			{ state: "confirmed", toExternalId: "CAN-H9100" },
		]);
	});

	test("the next eBay sync settles it before the new key can match elsewhere", async () => {
		await lost();
		// What the new SKU would be matched to as a listing of its own.
		await createProduct(db, "CAN-H9100", "simple");
		const items = await fake.remotes.ebay.items?.();
		const active = [...(items ?? [])]
			.map(
				([id, sku]) =>
					`<Item><ItemID>${id}</ItemID><Title>NyCor</Title><SKU>${sku}</SKU></Item>`,
			)
			.join("");
		vi.stubEnv("EBAY_CLIENT_ID", "id");
		vi.stubEnv("EBAY_CLIENT_SECRET", "secret");
		vi.stubEnv("EBAY_REFRESH_TOKEN", "token");
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.includes("/oauth2/token"))
					return Response.json({ access_token: "t", expires_in: 7200 });
				if (url.includes("/ws/api.dll"))
					return new Response(
						`<GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray>${active}</ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></ActiveList></GetMyeBaySellingResponse>`,
					);
				return Response.json({ orders: [] });
			}),
		);
		await syncEbay(db, { listings: (work) => work() });
		expect(await byExternalId("ebay", "CAN-H9100")).toMatchObject({
			productId: adapter,
			skuChangedAt: null,
		});
		expect(await changes()).toMatchObject([{ state: "confirmed" }]);
	});

	test("one whose item still shows the old SKU was refused", async () => {
		const id = await lost();
		await settleSentByItem(
			db,
			stores.ebay,
			new Map([["item:CAN-H9300", "CAN-H9300"]]),
		);
		expect(await changes()).toMatchObject([
			{ state: "refused", error: "eBay still shows CAN-H9300" },
		]);
		expect((await byExternalId("ebay", "CAN-H9300")).id).toBe(id);
	});

	test("an item eBay no longer lists says neither, so it stays sent", async () => {
		await lost();
		await settleSentByItem(db, stores.ebay, new Map());
		expect(await changes()).toMatchObject([{ state: "sent" }]);
	});
});
