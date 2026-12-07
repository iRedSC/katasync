import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import {
	autoMapListings,
	createProductNamed,
	mapListing,
	matchListings,
	syncListings,
} from "#/channels/listings";
import type { Db } from "#/db/client";
import { auditEvents } from "#/db/identity-schema";
import * as schema from "#/db/schema";
import { resolveProduct } from "#/orders/ingest";
import { createProduct, createTestDb } from "#/test/db";
import { mergeProducts } from "./merge/merge";
import { renameProductSku, undoSkuRename } from "./sku";

let db: Db;
let shopify: number;
let wrench: number;

const skuOf = async (id: number) =>
	(
		await db
			.select({ sku: schema.products.sku })
			.from(schema.products)
			.where(eq(schema.products.id, id))
	)[0].sku;

const aliases = async () =>
	(
		await db
			.select()
			.from(schema.productAliases)
			.orderBy(schema.productAliases.alias)
	).map((a) => `${a.alias}->${a.productId}`);

async function list(externalId: string, sku: string) {
	await syncListings(db, shopify, [
		{ externalId, externalSku: sku, title: sku, fulfillment: "merchant" },
	]);
	const [row] = await db
		.select()
		.from(schema.listings)
		.where(eq(schema.listings.externalId, externalId));
	return row.id;
}

beforeEach(async () => {
	db = await createTestDb();
	[{ id: shopify }] = await db
		.insert(schema.stores)
		.values({ channel: "shopify", name: "Shopify", primary: true })
		.returning();
	wrench = await createProduct(db, "WRENCH", "simple");
});

describe("renameProductSku", () => {
	test("changes the SKU in place and keeps the old one as an alias", async () => {
		const listed = await list("1", "WRENCH");
		await mapListing(db, listed, wrench);
		const r = await renameProductSku(db, wrench, " WRENCH-10 ");
		expect(r).toEqual({
			productId: wrench,
			sku: "WRENCH-10",
			was: "WRENCH",
			aliasAdded: "WRENCH",
			aliasesDropped: [],
			settled: [],
		});
		expect(await skuOf(wrench)).toBe("WRENCH-10");
		expect(await aliases()).toEqual([`WRENCH->${wrench}`]);

		// The old SKU still finds it: an order line, an unmatched listing, and
		// a sync of the primary store, which mustn't make WRENCH again.
		expect(
			await resolveProduct(db, shopify, {
				sku: "WRENCH",
				listingExternalId: null,
			}),
		).toBe(wrench);
		const loose = await list("2", "WRENCH");
		expect(await autoMapListings(db)).toEqual([loose]);
		const { created } = await matchListings(db);
		expect(created).toBe(0);
		await expect(
			createProductNamed(db, { sku: "wrench", name: "Wrench" }),
		).rejects.toThrow(/WRENCH is another SKU of WRENCH-10/);
	});

	test("refuses a SKU another product has, in any capitals, archived or as an alias", async () => {
		await createProduct(db, "HAMMER", "simple");
		const old = await createProduct(db, "OLD", "simple");
		await db
			.update(schema.products)
			.set({ archivedAt: new Date() })
			.where(eq(schema.products.id, old));
		await db
			.insert(schema.productAliases)
			.values({ alias: "HAM-AMZ", productId: old });

		await expect(renameProductSku(db, wrench, "hammer")).rejects.toThrow(
			"HAMMER already exists",
		);
		await expect(renameProductSku(db, wrench, "Old")).rejects.toThrow(
			/OLD is archived but still has that SKU/,
		);
		await expect(renameProductSku(db, wrench, "ham-amz")).rejects.toThrow(
			"ham-amz is another SKU of OLD",
		);
		await expect(renameProductSku(db, wrench, "  ")).rejects.toThrow(
			/needs a SKU/,
		);
		expect(await skuOf(wrench)).toBe("WRENCH");
	});

	test("only new capitals keep no alias; the same SKU changes nothing", async () => {
		const r = await renameProductSku(db, wrench, "Wrench");
		expect(r.aliasAdded).toBeNull();
		expect(await aliases()).toEqual([]);
		expect((await renameProductSku(db, wrench, "Wrench")).was).toBe("Wrench");
	});

	test("taking one of its own aliases drops it, and undo is exact", async () => {
		await db
			.insert(schema.productAliases)
			.values({ alias: "WR-AMZ", productId: wrench });
		const r = await renameProductSku(db, wrench, "WR-AMZ");
		expect(r.aliasesDropped).toEqual(["WR-AMZ"]);
		expect(await aliases()).toEqual([`WRENCH->${wrench}`]);

		await undoSkuRename(db, r);
		expect(await skuOf(wrench)).toBe("WRENCH");
		expect(await aliases()).toEqual([`WR-AMZ->${wrench}`]);
	});

	test("undo leaves no alias of the undone SKU, and is refused after another rename", async () => {
		const r = await renameProductSku(db, wrench, "TYPO");
		await undoSkuRename(db, r);
		expect(await skuOf(wrench)).toBe("WRENCH");
		expect(await aliases()).toEqual([]);

		const again = await renameProductSku(db, wrench, "W1");
		await renameProductSku(db, wrench, "W2");
		await expect(undoSkuRename(db, again)).rejects.toThrow(/It's W2 now/);
	});

	// Its new SKU would become an alias orders resolve to a merged product.
	test("refuses a merged product, naming the one it became", async () => {
		const dupe = await createProduct(db, "WR-1", "simple");
		await mergeProducts(db, {
			source: "WR-1",
			target: await skuOf(wrench),
			dryRun: false,
		});
		await expect(renameProductSku(db, dupe, "WR-OLD")).rejects.toThrow(
			`WR-1 was merged into ${await skuOf(wrench)}; rename ${await skuOf(wrench)} instead`,
		);
	});

	test("is in the audit log", async () => {
		await renameProductSku(db, wrench, "WRENCH-10");
		const events = await db
			.select({
				table: auditEvents.tableName,
				op: auditEvents.op,
				changed: auditEvents.changedFields,
			})
			.from(auditEvents)
			.orderBy(auditEvents.id);
		expect(events).toEqual(
			expect.arrayContaining([
				{ table: "products", op: "update", changed: ["sku"] },
				{ table: "product_aliases", op: "insert", changed: null },
			]),
		);
	});
});

describe("one SKU, in any capitals, names one product", () => {
	const refused = (message: string | RegExp) => ({
		cause: expect.objectContaining({
			message:
				typeof message === "string"
					? expect.stringContaining(message)
					: expect.stringMatching(message),
		}),
	});

	test("the old SKU still finds it in other capitals", async () => {
		const found = (sku: string) =>
			resolveProduct(db, shopify, { sku, listingExternalId: null });
		expect(await found("wrench")).toBe(wrench);
		await renameProductSku(db, wrench, "WRENCH-10");
		expect(await found("wrench")).toBe(wrench);
		expect(await found(" Wrench ")).toBe(wrench);
		const loose = await list("2", "wrench");
		expect(await autoMapListings(db)).toEqual([loose]);
	});

	test("the database refuses an alias or SKU another product answers to", async () => {
		const hammer = await createProduct(db, "HAMMER", "simple");
		await db
			.insert(schema.productAliases)
			.values({ alias: "WR-AMZ", productId: wrench });

		// Writers that skip renameProductSku's checks still can't share one.
		await expect(
			db
				.insert(schema.productAliases)
				.values({ alias: "hammer ", productId: wrench }),
		).rejects.toMatchObject(
			refused("HAMMER already exists, so hammer can't be an alias"),
		);
		await expect(
			db
				.insert(schema.productAliases)
				.values({ alias: "wr-amz", productId: hammer }),
		).rejects.toMatchObject(refused("product_aliases_alias_key"));
		await expect(
			db
				.update(schema.products)
				.set({ sku: "Wr-Amz" })
				.where(eq(schema.products.id, hammer)),
		).rejects.toMatchObject(refused("Wr-Amz is another SKU of WRENCH"));
		await expect(
			db
				.insert(schema.products)
				.values({ sku: "wrench", name: "Wrench", kind: "simple" }),
		).rejects.toMatchObject(refused("WRENCH already exists"));
		expect(await aliases()).toEqual([`WR-AMZ->${wrench}`]);
	});

	test("a rename can still trade a SKU between alias and SKU in one go", async () => {
		const r = await renameProductSku(db, wrench, "WRENCH-10");
		await renameProductSku(db, wrench, "wrench");
		expect(await skuOf(wrench)).toBe("wrench");
		expect(await aliases()).toEqual([`WRENCH-10->${wrench}`]);
		await renameProductSku(db, wrench, "WRENCH-10");
		await expect(undoSkuRename(db, r)).resolves.toBeDefined();
		expect(await skuOf(wrench)).toBe("WRENCH");
	});
});
