import { eq } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import { mapListing, syncListings } from "#/channels/listings";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct } from "#/test/db";
import { callTool, freshDb } from "./mcp.fixtures";

let db: Db;
let blade: number;
let shopify: number;
let listingId: number;

const tool = (name: string, args: Record<string, unknown> = {}) =>
	callTool(db, true, name, args);

async function listed(sku: string) {
	await syncListings(db, shopify, [
		{
			externalId: "v1",
			externalSku: sku,
			title: "Blade",
			fulfillment: "merchant",
		},
	]);
}

beforeEach(async () => {
	({ db, blade } = await freshDb());
	[{ id: shopify }] = await db
		.insert(schema.stores)
		.values({ channel: "shopify", name: "Shopify", primary: true })
		.returning();
	await listed("BLADE-OLD");
	[{ id: listingId }] = await db.select().from(schema.listings);
	await mapListing(db, listingId, blade);
	await listed("BLADE-10");
});

test("lists a SKU change and settles it by renaming the product", async () => {
	expect((await tool("listing_sku_changes")).data).toMatchObject([
		{
			listing_id: listingId,
			store: "Shopify",
			from: "BLADE-OLD",
			to: "BLADE-10",
			product: "BLADE",
			owner: null,
		},
	]);
	const refused = await tool("resolve_listing_sku_change", {
		listing_id: listingId,
		to: "BLADE-10",
		action: "rename",
		sku: "BLADE",
	});
	expect(refused.isError).toBe(true);

	const done = await tool("resolve_listing_sku_change", {
		listing_id: listingId,
		to: "BLADE-10",
		action: "rename",
	});
	expect(done.data).toMatchObject({ was: "BLADE", renamed_to: "BLADE-10" });
	expect((await tool("listing_sku_changes")).data).toEqual([]);
});

test("points at the product the new SKU names, and moves the listing there", async () => {
	const ten = await createProduct(db, "BLADE-10", "simple");
	const [change] = (await tool("listing_sku_changes")).data;
	expect(change.owner).toEqual({ sku: "BLADE-10", name: "BLADE-10" });
	const done = await tool("resolve_listing_sku_change", {
		listing_id: listingId,
		to: "BLADE-10",
		action: "move",
		sku: "BLADE-10",
	});
	expect(done.data).toMatchObject({ moved_to: "BLADE-10" });
	const [row] = await db
		.select()
		.from(schema.listings)
		.where(eq(schema.listings.id, listingId));
	expect(row.productId).toBe(ten);
});

test("renames a product's SKU", async () => {
	const done = await tool("rename_product_sku", {
		sku: "BLADE",
		new_sku: "BLADE-2",
	});
	expect(done.data).toEqual({
		sku: "BLADE-2",
		was: "BLADE",
		alias_added: "BLADE",
		aliases_dropped: [],
	});
});

test("every settlement returns its undo, and reopening puts the change back", async () => {
	const waiting = async () => (await tool("listing_sku_changes")).data;
	for (const action of ["keep", "rename"] as const) {
		const done = await tool("resolve_listing_sku_change", {
			listing_id: listingId,
			to: "BLADE-10",
			action,
		});
		expect(done.isError).toBeFalsy();
		expect(await waiting()).toEqual([]);

		const undone = await tool("reopen_listing_sku_change", {
			undo: done.data.undo,
		});
		expect(undone.isError).toBeFalsy();
		expect(await waiting()).toMatchObject([
			{ listing_id: listingId, from: "BLADE-OLD", to: "BLADE-10" },
		]);
		expect(await db.select().from(schema.productAliases)).toEqual([]);
		const [product] = await db
			.select({ sku: schema.products.sku })
			.from(schema.products)
			.where(eq(schema.products.id, blade));
		expect(product.sku).toBe("BLADE");
	}
});
