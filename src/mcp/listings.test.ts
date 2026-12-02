import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { mapListing, syncListings } from "#/channels/listings";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { callTool, freshDb } from "./mcp.fixtures";

let db: Db;
let blade: number;
let pole: number;
let amazon: number;

beforeEach(async () => {
	({ db, blade } = await freshDb());
	const [store] = await db
		.insert(schema.stores)
		.values({ channel: "amazon", name: "Amazon US" })
		.returning();
	amazon = store.id;
	await syncListings(db, amazon, [
		{
			externalId: "BLADE",
			externalSku: "BLADE",
			title: "Painters Pole",
			fulfillment: "merchant",
		},
	]);
	[{ id: pole }] = await db.select().from(schema.listings);
	await mapListing(db, pole, blade);
});

describe("over MCP", () => {
	const tool = (name: string, args: Record<string, unknown>, canWrite = true) =>
		callTool(db, canWrite, name, args);

	test("lists disagreeing listings to any app, and marks them right", async () => {
		const flagged = await tool("listing_disagreements", {}, false);
		expect(flagged.data).toMatchObject([
			{
				listingId: pole,
				product: { sku: "BLADE" },
				disagreements: [{ check: "title", score: 0 }],
			},
		]);
		await tool("mark_listings_right", {
			listings: [{ listing_id: pole, check: "title" }],
		});
		expect((await tool("listing_disagreements", {}, false)).data).toEqual([]);
	});

	test("won't push a SKU to Amazon, saying why", async () => {
		const r = await tool("push_listing_sku", { listing_id: pole, sku: "NEW" });
		expect(r.isError).toBe(true);
		expect(r.data).toMatch(/Amazon SKUs can't change/);
		const [row] = await db
			.select()
			.from(schema.listings)
			.where(eq(schema.listings.id, pole));
		expect(row.externalSku).toBe("BLADE");
	});
});
