import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
	listingDisagreements,
	reviewListingChecks,
} from "#/channels/listing-checks";
import {
	deleteListings,
	relinkListings,
	unlinkListings,
} from "#/channels/listing-edits";
import { resyncListing } from "#/channels/listing-resync";
import { pushListingSku } from "#/channels/listing-sku-push";
import { setPrimaryStore } from "#/channels/primary-store";
import {
	reopenSkuChange,
	resolveSkuChange,
	type SkuChangeSettled,
	type SkuDecision,
	SPLIT_COPIES,
} from "#/channels/sku-changes";
import type { Db } from "#/db/client";
import { stores } from "#/db/schema";
import { json, READ, WRITE } from "./tool-shapes";

const listingIds = z
	.array(z.number().int().positive())
	.min(1)
	.describe("listings.id");
const listingId = z.number().int().positive().describe("listings.id");

// What resolve_listing_sku_change returns as undo, handed back verbatim.
const id = z.number().int().positive();
const settledWaits = z.array(
	z.object({
		listingId: id,
		since: z.string(),
		from: z.string().nullable(),
		to: z.string(),
	}),
);
const skuChangeUndo = z.object({
	listingId: id,
	title: z.string(),
	from: z.string().nullable(),
	to: z.string().min(1),
	since: z.string(),
	productId: id,
	productSku: z.string(),
	outcome: z.discriminatedUnion("action", [
		z.object({
			action: z.literal("rename"),
			rename: z.object({
				productId: id,
				sku: z.string(),
				was: z.string(),
				aliasAdded: z.string().nullable(),
				aliasesDropped: z.array(z.string()),
				settled: settledWaits,
			}),
		}),
		z.object({ action: z.literal("move"), productId: id, sku: z.string() }),
		z.object({
			action: z.literal("split"),
			productId: id,
			sku: z.string(),
			copied: z.array(z.enum(SPLIT_COPIES)),
		}),
		z.object({
			action: z.literal("keep"),
			alias: z.string().min(1),
			settled: settledWaits,
		}),
	]),
});

export const LISTING_READ_TOOLS = ["listing_disagreements"];

export function registerListingReadTools(server: McpServer, db: Db) {
	server.registerTool(
		"listing_disagreements",
		{
			description:
				"Live listings matched to a product that look like they sell something else, each with why: sku (its SKU isn't the product's or an alias) or title (score, the share of words it has in common with the product's name and its primary-store listing's title, 0 to 1; models when it names model numbers the product doesn't). Flags marked right are left out until the listing's SKU, title or product changes. With product_id, only that product's.",
			inputSchema: { product_id: z.number().int().positive().optional() },
			annotations: READ,
		},
		async ({ product_id }) =>
			json(
				await listingDisagreements(
					db,
					product_id === undefined ? {} : { productId: product_id },
				),
			),
	);
}

// Changing listings already matched. match_listing (catalog-tools) handles
// unmatched ones.
export function registerListingTools(server: McpServer, db: Db) {
	server.registerTool(
		"unlink_listings",
		{
			description:
				"Unmatches listings from their products, all or none, then matches them by SKU as a sync would; returns what each sells now (matched, new_product_next_sync, or unmatched). Refused when a listing's SKU would match it straight back to the same product. Past orders keep the stock they took. To move a listing to the right product, use relink_listings instead.",
			inputSchema: { listing_ids: listingIds },
			annotations: WRITE,
		},
		async ({ listing_ids }) => json(await unlinkListings(db, listing_ids)),
	);

	server.registerTool(
		"relink_listings",
		{
			description:
				"Moves matched listings to the product with sku, all or none, e.g. one matched to the wrong product. Later sales take the new product's stock; past orders keep what they took.",
			inputSchema: { listing_ids: listingIds, sku: z.string() },
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ listing_ids, sku }) =>
			json(await relinkListings(db, listing_ids, sku)),
	);

	server.registerTool(
		"resolve_listing_sku_change",
		{
			description:
				"Settles one listing's SKU change from listing_sku_changes. action: rename (its product takes the new SKU, as rename_product_sku), move (to the product with sku, e.g. the owner), split (a new product with the new SKU, named name or the listing's title, taking what copy lists from the product it sold: catalog, group, cost, suppliers (terms, not part numbers), size (weight and box); never its image or barcode, and the next sync gives it the listing's photo), or keep (same product: the new SKU becomes its alias). Refused when the listing's SKU is no longer to. Past orders keep the stock they took. Returns undo: pass it to reopen_listing_sku_change to undo any action.",
			inputSchema: {
				listing_id: z.number().int().positive(),
				to: z.string().describe("The new SKU, as listing_sku_changes gave it"),
				action: z.enum(["rename", "move", "split", "keep"]),
				sku: z.string().optional().describe("For move: the product it sells"),
				name: z.string().optional().describe("For split"),
				copy: z
					.array(z.enum(SPLIT_COPIES))
					.default([...SPLIT_COPIES])
					.describe("For split"),
			},
			annotations: WRITE,
		},
		async ({ listing_id, to, action, sku, name, copy }) => {
			if ((action === "move") !== (sku !== undefined))
				throw new Error("sku is for move, and move needs it");
			if (name !== undefined && action !== "split")
				throw new Error("name is for split");
			const decision: SkuDecision =
				action === "move"
					? { action, sku: sku ?? "" }
					: action === "split"
						? { action, name, copy }
						: { action };
			const done = await resolveSkuChange(db, listing_id, to, decision);
			const { outcome } = done;
			const undo: z.infer<typeof skuChangeUndo> = {
				...done,
				since: done.since.toISOString(),
			};
			return json({
				listing_id,
				title: done.title,
				was: done.productSku,
				...(outcome.action === "rename"
					? { renamed_to: outcome.rename.sku }
					: outcome.action === "keep"
						? { alias_added: outcome.alias }
						: outcome.action === "move"
							? { moved_to: outcome.sku }
							: { created: outcome.sku, copied: outcome.copied }),
				undo,
			});
		},
	);

	server.registerTool(
		"reopen_listing_sku_change",
		{
			description:
				"Undoes resolve_listing_sku_change, given the undo it returned: the listing sells the product it did, and its SKU change waits again in listing_sku_changes, with every other listing's that the rename or keep settled. A rename's SKU and aliases go back as they were; a keep's alias goes; a split's product is deleted, or archived once it has history. Refused, changing nothing, when the listing's SKU or product changed since.",
			inputSchema: { undo: skuChangeUndo },
			annotations: WRITE,
		},
		async ({ undo }) => {
			const since = new Date(undo.since);
			if (Number.isNaN(since.getTime()))
				throw new Error("undo isn't one resolve_listing_sku_change returned");
			const settled: SkuChangeSettled = { ...undo, since };
			return json(await reopenSkuChange(db, settled));
		},
	);

	server.registerTool(
		"delete_listings",
		{
			description:
				"Deletes listings gone from their channel (listings.gone_at is set: a full sync stopped reporting them) that never sold, all or none. Refused, saying why, for any still on the channel (the next sync would bring it back) or that sold. Can't be undone. Ask the user first.",
			inputSchema: { listing_ids: listingIds },
			annotations: { ...WRITE, destructiveHint: true },
		},
		async ({ listing_ids }) => json(await deleteListings(db, listing_ids)),
	);

	server.registerTool(
		"mark_listings_right",
		{
			description:
				"Marks listing_disagreements flags as right, all or none, so they stop showing until the listing's SKU, title or product changes; right false shows them again.",
			inputSchema: {
				listings: z
					.array(
						z.object({
							listing_id: listingId,
							check: z.enum(["sku", "title"]),
						}),
					)
					.min(1),
				right: z.boolean().default(true),
			},
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ listings, right }) =>
			json(
				await reviewListingChecks(
					db,
					listings.map((l) => ({ listingId: l.listing_id, check: l.check })),
					right,
				),
			),
	);

	server.registerTool(
		"push_listing_sku",
		{
			description:
				"Changes a listing's SKU on its channel (Shopify, eBay, TikTok; Amazon SKUs can't change), then here once the channel takes it, keeping its product. On eBay a listing is keyed by its SKU, so it comes back with a new listing_id and the old one stays, gone, for its past orders; only a whole item's own SKU can change there. While its SKU change waits in listing_sku_changes, only its product's SKU or the one it had is taken, which settles the change. Refused, saying why, if the channel refuses; with no clear answer, the next sync or resync_listing shows whether it took. Changes the marketplace: ask the user first. Undo by pushing the old SKU.",
			inputSchema: { listing_id: listingId, sku: z.string().min(1) },
			annotations: { ...WRITE, openWorldHint: true },
		},
		async ({ listing_id, sku }) =>
			json(await pushListingSku(db, listing_id, sku)),
	);

	server.registerTool(
		"resync_listing",
		{
			description:
				"Reads one listing from its channel now and records it as a sync would (title, SKU, status, Shopify filing, a photo for a product without one; a matched listing's new SKU keeps its product and waits in listing_sku_changes for a decision), or marks it gone if the channel no longer lists it. Returns outcome (current, updated, gone, replaced) and each field changed. replace deletes it here first and imports it fresh with a new listing_id, keeping its product and any SKU change waiting, by the same rules; refused if the channel no longer lists it. Past orders stay linked either way.",
			inputSchema: {
				listing_id: listingId,
				replace: z.boolean().default(false),
			},
			annotations: WRITE,
		},
		async ({ listing_id, replace }) =>
			json(await resyncListing(db, listing_id, { replace })),
	);

	server.registerTool(
		"set_primary_store",
		{
			description:
				"Which store's listings become products: its new listings are made products on each sync, and its unmatched ones right away. By store name (see the stores table); null for none, so new listings wait to be matched. Returns how many products it made and listings it skipped.",
			inputSchema: { store: z.string().nullable() },
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ store }) => {
			let id: number | null = null;
			if (store !== null) {
				const [found] = await db
					.select({ id: stores.id })
					.from(stores)
					.where(eq(stores.name, store));
				if (!found) throw new Error(`No store called ${store}`);
				id = found.id;
			}
			return json({ primary: store, ...(await setPrimaryStore(db, id)) });
		},
	);
}
