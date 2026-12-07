import { beforeEach, describe, expect, test, vi } from "vitest";
import { mapListing, syncListings } from "#/channels/listings";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { productForPhotoLink } from "#/products/image";
import { productPhotoUploadResponse } from "#/products/photo-upload";
import { createProduct } from "#/test/db";
import { callTool, freshDb } from "./mcp.fixtures";

let db: Db;
let blade: number;
beforeEach(async () => {
	({ db, blade } = await freshDb());
});

describe("over MCP", () => {
	let canWrite = true;
	beforeEach(() => {
		canWrite = true;
	});
	const tool = (name: string, args: Record<string, unknown>) =>
		callTool(db, canWrite, name, args);

	test("creates boxes all or none, named only when asked", async () => {
		const made = await tool("create_boxes", {
			boxes: [
				{ length_in: 3, width_in: 3, height_in: 6, weight_oz: 0 },
				{
					name: "Mailer",
					length_in: 9,
					width_in: 6,
					height_in: 1,
					weight_oz: 1,
				},
			],
		});
		expect(made.data).toMatchObject([
			{ box: "3 × 3 × 6" },
			{ box: "Mailer 9 × 6 × 1" },
		]);
		const bad = await tool("create_boxes", {
			boxes: [
				{ length_in: 4, width_in: 4, height_in: 4, weight_oz: 1 },
				{ length_in: 0, width_in: 5, height_in: 5, weight_oz: 1 },
			],
		});
		expect(bad).toMatchObject({ isError: true });
		expect(await db.select().from(schema.packages)).toHaveLength(2);
	});

	test("changes product details, kit parts, and builds kits", async () => {
		const kit = await createProduct(db, "KIT", "kit");
		const product = await tool("update_product", {
			sku: "BLADE",
			unit_cost: 1.5,
			weight_oz: 2,
			barcode: "123",
		});
		expect(product.data).toMatchObject({
			unitCost: 1.5,
			weightGrams: 57,
			barcode: "123",
		});
		const dupe = await tool("update_product", { sku: "KIT", barcode: "123" });
		expect(dupe.data).toMatch(/already on BLADE/);

		await tool("set_components", {
			sku: "KIT",
			components: [{ sku: "BLADE", quantity: 2 }],
		});
		await tool("record_count", { sku: "BLADE", counted: 4 });
		const built = await tool("assemble_kits", { sku: "KIT", quantity: 2 });
		expect(built.isError).toBe(false);
		const short = await tool("assemble_kits", { sku: "KIT", quantity: 1 });
		expect(short.isError).toBe(true);
		const levels = await db.select().from(schema.stockLevels);
		expect(
			Object.fromEntries(levels.map((l) => [l.productId, l.onHand])),
		).toEqual({ [blade]: 0, [kit]: 2 });
	});

	test("groups variants by name, refuses a shared label, and undoes", async () => {
		await createProduct(db, "GROOVE", "simple");
		const grouped = await tool("set_variant_groups", {
			products: [
				{ sku: "BLADE", group: "Cutters", variant_name: "Blade" },
				{ sku: "GROOVE", group: "Cutters", variant_name: "Groove" },
			],
		});
		expect(grouped.data).toEqual([
			{
				sku: "BLADE",
				before: null,
				after: { group: "Cutters", variant_name: "Blade" },
			},
			{
				sku: "GROOVE",
				before: null,
				after: { group: "Cutters", variant_name: "Groove" },
			},
		]);

		const clash = await tool("update_product", {
			sku: "GROOVE",
			variant_name: "BLADE",
		});
		expect(clash).toMatchObject({ isError: true });
		expect(clash.data).toMatch("Cutters already has a variant called BLADE");

		const renamed = await tool("rename_variant_group", {
			group: "cutters",
			name: "Cutting wheels",
		});
		expect(renamed.data).toEqual({
			before: "Cutters",
			after: "Cutting wheels",
		});

		await tool("set_variant_groups", {
			undo: true,
			products: grouped.data.map(
				(r: { sku: string; before: { group: string } | null }) => ({
					sku: r.sku,
					group: r.before?.group ?? null,
				}),
			),
		});
		expect(await db.select().from(schema.productGroups)).toEqual([]);
		const rows = await db
			.select({ groupId: schema.products.groupId })
			.from(schema.products);
		expect(rows.every((r) => r.groupId === null)).toBe(true);
	});

	test("sets a product's photo by address or upload link", async () => {
		vi.stubEnv("AUTH_ORIGIN", "https://katasync.test");
		const bad = await tool("update_product", {
			sku: "BLADE",
			image_url: "ftp://x.example/a.jpg",
		});
		expect(bad).toMatchObject({ isError: true });
		const set = await tool("update_product", {
			sku: "BLADE",
			image_url: "https://cdn.example/blade.jpg",
		});
		expect(set.data).toMatchObject({
			imageUrl: "https://cdn.example/blade.jpg",
			imageByHand: true,
		});
		// As a listing gave it, which a sync may replace.
		await tool("update_product", {
			sku: "BLADE",
			image_url: "https://cdn.example/blade.jpg",
			image_by_hand: false,
		});
		const loose = await tool("update_product", {
			sku: "BLADE",
			image_by_hand: true,
		});
		expect(loose).toMatchObject({ isError: true });
		expect(loose.data).toMatch("needs the photo with it");

		const link = await tool("product_image_upload_link", { sku: "BLADE" });
		expect(link.data.url).toMatch(
			/^https:\/\/katasync\.test\/api\/uploads\/product-photo\//,
		);
		const token = String(link.data.url).split("/").pop() ?? "";
		const productId = await productForPhotoLink(db, token);
		expect(productId).toBe(blade);
		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0,
		]);
		const res = await productPhotoUploadResponse(
			db,
			blade,
			new Request("https://k.test/up", { method: "POST", body: png }),
		);
		const body = await res.json();
		expect(body).toMatchObject({
			sku: "BLADE",
			imageUrl: expect.stringMatching(/^\/products\/photo\/\d+$/),
			before: {
				image_url: "https://cdn.example/blade.jpg",
				image_by_hand: false,
			},
		});
		const back = await tool("update_product", {
			sku: "BLADE",
			...body.before,
		});
		expect(back.data).toMatchObject({
			imageUrl: "https://cdn.example/blade.jpg",
			imageByHand: false,
		});
	});

	test("refreshes products from their primary-store listing, each on its own", async () => {
		const [store] = await db
			.insert(schema.stores)
			.values({ channel: "shopify", name: "Shopify", primary: true })
			.returning();
		await syncListings(db, store.id, [
			{
				externalId: "v1",
				externalSku: "BLADE",
				title: "Taping Blade 10in - Default Title",
				fulfillment: "merchant",
				details: { imageUrl: null, barcode: "555", variantTitle: null },
			},
		]);
		const [listing] = await db.select().from(schema.listings);
		await mapListing(db, listing.id, blade);
		await createProduct(db, "LONELY", "simple");

		const refreshed = await tool("refresh_products", {
			skus: ["BLADE", "LONELY"],
		});
		expect(refreshed.data).toEqual([
			{
				sku: "BLADE",
				outcome: "changed",
				store: "Shopify",
				changes: [
					{ field: "name", before: "BLADE", after: "Taping Blade 10in" },
					{ field: "barcode", before: null, after: "555" },
				],
				skipped: [],
				undo: { name: "BLADE", barcode: null },
			},
			{
				sku: "LONELY",
				outcome: "refused",
				reason: "No listing on Shopify sells it; match one to it first",
			},
		]);
		const again = await tool("refresh_products", { skus: ["BLADE"] });
		expect(again.data).toEqual([
			{ sku: "BLADE", outcome: "unchanged", store: "Shopify", skipped: [] },
		]);

		// A photo taken from the listing goes back as it was, chosen by hand.
		await tool("update_product", {
			sku: "BLADE",
			image_url: "https://cdn.example/mine.jpg",
		});
		await syncListings(db, store.id, [
			{
				externalId: "v1",
				externalSku: "BLADE",
				title: "Taping Blade 10in - Default Title",
				fulfillment: "merchant",
				details: {
					imageUrl: "https://cdn.example/listing.jpg",
					barcode: "555",
					variantTitle: null,
				},
			},
		]);
		const photo = await tool("refresh_products", { skus: ["BLADE"] });
		expect(photo.data[0].undo).toEqual({
			image_url: "https://cdn.example/mine.jpg",
			image_by_hand: true,
		});
		const undone = await tool("update_product", {
			sku: "BLADE",
			...photo.data[0].undo,
		});
		expect(undone.data).toMatchObject({
			imageUrl: "https://cdn.example/mine.jpg",
			imageByHand: true,
		});
	});
});
