import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import * as schema from "#/db/schema";
import { createProduct } from "#/test/db";
import {
	byExternalId,
	changes,
	freshPushWorld,
	listed,
	push,
	setOnChannel,
	synced,
	w,
	waiting,
} from "./listing-sku-push.fixtures";
import { mapListing } from "./listings";
import { TiktokError } from "./tiktok";

// How a push meets what a sync reads: a SKU change waiting on the listing,
// a later edit made on the channel, and a push whose answer was lost.

freshPushWorld();

describe("a push to a listing whose SKU change waits", () => {
	test("putting back the SKU it had settles the change", async () => {
		const id = await waiting("shopify", "gid://v/1");
		await push(id, "CAN-H9300");
		expect(await byExternalId("shopify", "gid://v/1")).toMatchObject({
			externalSku: "CAN-H9300",
			productId: w.adapter,
			skuChangedAt: null,
			skuChangedFrom: null,
		});
		expect(await changes()).toMatchObject([{ state: "confirmed" }]);
	});

	test("its product's own SKU settles it, and the next sync leaves it settled", async () => {
		const id = await waiting("shopify", "gid://v/1");
		await push(id, "can-h9200");
		expect(await byExternalId("shopify", "gid://v/1")).toMatchObject({
			externalSku: "can-h9200",
			skuChangedAt: null,
		});
		expect(await synced("shopify", "gid://v/1")).toMatchObject({
			productId: w.adapter,
			skuChangedAt: null,
		});
	});

	test("any other SKU is refused before the channel is asked", async () => {
		const id = await waiting("shopify", "gid://v/1");
		await expect(push(id, "CAN-H7777")).rejects.toThrow(
			/CAN-H9300 to CAN-H9999 is waiting for a decision; decide it first, or push CAN-H9200 or CAN-H9300/,
		);
		expect(w.fake.channels.shopify.get("gid://v/1")?.listing.externalSku).toBe(
			"CAN-H9999",
		);
		expect(await changes()).toEqual([]);
	});

	test("on eBay the change settles on both keys", async () => {
		const id = await waiting("ebay", "CAN-H9300");
		const pushed = await push(id, "CAN-H9200");
		expect(await byExternalId("ebay", "CAN-H9200")).toMatchObject({
			id: pushed.listingId,
			productId: w.adapter,
			skuChangedAt: null,
		});
		expect(await byExternalId("ebay", "CAN-H9300")).toMatchObject({
			skuChangedAt: null,
		});
	});
});

describe("a sync telling a pushed SKU from a person's", () => {
	test("once a sync has read a push, the same SKU set later by a person waits again", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		await push(id, "CAN-H9300-A");
		await synced("shopify", "gid://v/1");
		expect((await changes())[0].observedAt).not.toBeNull();
		// A person changes it, the change is kept as an alias, and later
		// someone types the pushed SKU back by hand.
		setOnChannel("shopify", "gid://v/1", "CAN-H9999");
		await synced("shopify", "gid://v/1");
		await w.db
			.insert(schema.productAliases)
			.values({ productId: w.adapter, alias: "CAN-H9999" });
		await w.db
			.update(schema.listings)
			.set({ skuChangedAt: null, skuChangedFrom: null })
			.where(eq(schema.listings.id, id));
		setOnChannel("shopify", "gid://v/1", "CAN-H9300-A");
		expect(await synced("shopify", "gid://v/1")).toMatchObject({
			productId: w.adapter,
			skuChangedFrom: "CAN-H9999",
		});
	});

	test("a push made for another product doesn't settle a change on this one", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		w.fake.fail.lost = new Error("fetch failed");
		await expect(push(id, "CAN-H9300-A")).rejects.toThrow(/No clear answer/);
		// Before any sync reads it, the listing is moved to another product.
		const other = await createProduct(w.db, "CAN-H9100", "simple");
		await mapListing(w.db, id, other);
		expect(await synced("shopify", "gid://v/1")).toMatchObject({
			productId: other,
			skuChangedFrom: "CAN-H9300",
		});
	});

	test("a sync settles a push whose answer was lost, and reads it once", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		w.fake.fail.lost = new Error("fetch failed");
		await expect(push(id, "CAN-H9300-A")).rejects.toThrow(/No clear answer/);
		expect(await synced("shopify", "gid://v/1")).toMatchObject({
			externalSku: "CAN-H9300-A",
			productId: w.adapter,
			skuChangedAt: null,
		});
		const [c] = await changes();
		expect(c).toMatchObject({ state: "confirmed", toExternalId: "gid://v/1" });
		expect(c.observedAt).not.toBeNull();
	});

	test("a sync refuses a sent push the channel never took", async () => {
		const id = await listed("shopify", "gid://v/1", "CAN-H9300");
		w.fake.fail.next = new Error("fetch failed");
		await expect(push(id, "CAN-H9300-A")).rejects.toThrow(/No clear answer/);
		await synced("shopify", "gid://v/1");
		expect(await changes()).toMatchObject([
			{ state: "refused", error: "The channel still shows CAN-H9300" },
		]);
	});
});

describe("TikTok", () => {
	test("a refusal by code is final", async () => {
		const id = await listed("tiktok", "sku-1", "CAN-H9300");
		w.fake.fail.next = new TiktokError(12052700, "partial_edit", "Invalid SKU");
		await expect(push(id, "CAN-H9200")).rejects.toThrow(/Invalid SKU/);
		expect(await changes()).toMatchObject([{ state: "refused" }]);
	});

	test("'retry later' may have gone through, so it stays sent", async () => {
		const id = await listed("tiktok", "sku-1", "CAN-H9300");
		w.fake.fail.next = new TiktokError(
			36009003,
			"partial_edit",
			"Internal error. Retry later",
		);
		await expect(push(id, "CAN-H9200")).rejects.toThrow(/No clear answer/);
		expect(await changes()).toMatchObject([{ state: "sent" }]);
	});

	test("applied, then 'retry later': the next sync finds it took", async () => {
		const id = await listed("tiktok", "sku-1", "CAN-H9300");
		w.fake.fail.lost = new TiktokError(
			36009003,
			"partial_edit",
			"Internal error. Retry later",
		);
		await expect(push(id, "CAN-H9100")).rejects.toThrow(/No clear answer/);
		expect(w.fake.channels.tiktok.get("sku-1")?.listing.externalSku).toBe(
			"CAN-H9100",
		);
		expect(await synced("tiktok", "sku-1")).toMatchObject({
			externalSku: "CAN-H9100",
			productId: w.adapter,
			skuChangedAt: null,
		});
		expect(await changes()).toMatchObject([{ state: "confirmed" }]);
	});
});
