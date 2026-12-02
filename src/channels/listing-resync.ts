import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { listingSkuPushes, listings, products, stores } from "#/db/schema";
import { LedgerError } from "#/inventory/ledger";
import { applyListingsToOrders } from "#/orders/remap";
import {
	type ListingRemote,
	type ListingRemotes,
	listingRemotes,
} from "./listing-remote";
import {
	type ChannelHold,
	holdSync,
	settleSentSkuChanges,
} from "./listing-sku-push";
import { settleSentByItem } from "./listing-sku-taken";
import { fillProductImages, matchListings, syncListings } from "./listings";
import { stockLocations } from "./stores";

// Reads one listing from its channel now, instead of waiting for the next
// listings pass, and records it through the same path a pass does
// (syncListings, then matching), so the same rules apply: a matched
// listing's new SKU keeps its product and waits for a decision, a photo
// fills a product without one. Replace deletes the listing here first and
// imports it fresh, keeping its product and any SKU change waiting, by the
// same rules. Past orders name listings by store and external ID, not by
// row, so they stay linked either way.

export type ListingField =
	| "title"
	| "sku"
	| "status"
	| "fulfillment"
	| "productType"
	| "vendor"
	| "tags"
	| "product"
	| "gone"
	| "photo";

export type FieldChange = {
	field: ListingField;
	was: string | null;
	now: string | null;
};

export type Resynced = {
	// The listing now: a new ID after a replace, or after finding that eBay
	// took a SKU change whose answer was lost (a new SKU is a new key there).
	listingId: number;
	outcome: "current" | "updated" | "gone" | "replaced";
	changes: FieldChange[];
	// Past orders whose stock couldn't be taken after a new match.
	problems: string[];
};

async function snapshot(db: Db, listingId: number) {
	const [row] = await db
		.select({
			title: listings.title,
			sku: listings.externalSku,
			status: listings.status,
			fulfillment: listings.fulfillment,
			productType: listings.productType,
			vendor: listings.vendor,
			tags: sql<string>`array_to_string(${listings.tags}, ', ')`,
			product: products.sku,
			gone: sql<
				string | null
			>`case when ${listings.goneAt} is null then null else 'gone' end`,
			photo: products.imageUrl,
		})
		.from(listings)
		.leftJoin(products, eq(products.id, listings.productId))
		.where(eq(listings.id, listingId));
	return row;
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof snapshot>>>;

export function changedFields(was: Snapshot, now: Snapshot): FieldChange[] {
	return (Object.keys(now) as ListingField[]).flatMap((field) => {
		const a = was[field] || null;
		const b = now[field] || null;
		return a === b ? [] : [{ field, was: a, now: b }];
	});
}

// An eBay SKU change whose answer was lost leaves the listing under its old
// key, which eBay dropped if it took the change. The item the change went
// to shows which, and the listing moves to the new key if it did.
async function followLostSkuChange<
	L extends { id: number; storeId: number; externalId: string },
>(db: Db, l: L, remote: ListingRemote): Promise<L> {
	if (!remote.items) return l;
	const [lost] = await db
		.select({ id: listingSkuPushes.id })
		.from(listingSkuPushes)
		.where(
			and(
				eq(listingSkuPushes.listingId, l.id),
				eq(listingSkuPushes.state, "sent"),
				isNotNull(listingSkuPushes.itemId),
			),
		)
		.limit(1);
	if (!lost) return l;
	const moved = (
		await settleSentByItem(db, l.storeId, await remote.items())
	).get(l.id);
	if (moved === undefined) return l;
	const [now] = await db
		.select({
			externalId: listings.externalId,
			externalSku: listings.externalSku,
		})
		.from(listings)
		.where(eq(listings.id, moved));
	return { ...l, id: moved, ...now };
}

export async function resyncListing(
	db: Db,
	listingId: number,
	{
		replace = false,
		remotes = listingRemotes,
		hold = holdSync,
	}: { replace?: boolean; remotes?: ListingRemotes; hold?: ChannelHold } = {},
): Promise<Resynced> {
	const [l] = await db
		.select({
			id: listings.id,
			storeId: listings.storeId,
			store: stores.name,
			channel: stores.channel,
			externalId: listings.externalId,
			externalSku: listings.externalSku,
			title: listings.title,
			productId: listings.productId,
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.where(eq(listings.id, listingId));
	if (!l) throw new LedgerError(`No listing ${listingId}`);

	const done = await hold(l.channel, async () => {
		const before = await snapshot(db, l.id);
		const at = await followLostSkuChange(db, l, remotes[l.channel]);
		const fresh = await remotes[l.channel].fetch(at);
		if (!fresh) {
			if (replace)
				throw new LedgerError(
					`${at.title} isn't on ${at.store} any more, so there's nothing to import; delete it instead`,
				);
			await db
				.update(listings)
				.set({ goneAt: sql`coalesce(${listings.goneAt}, now())` })
				.where(eq(listings.id, at.id));
			return {
				listingId: at.id,
				outcome: "gone" as const,
				changes: changedFields(before, await snapshot(db, at.id)),
				problems: [],
			};
		}
		if (fresh.listing.externalId !== at.externalId)
			throw new Error(
				`${at.store} answered with listing ${fresh.listing.externalId} for ${at.externalId}`,
			);
		await settleSentSkuChanges(db, at, fresh.listing.externalSku);

		let now = at.id;
		if (replace)
			now = await db.transaction(async (tx) => {
				// Read under lock now, not before the channel was asked: a relink
				// or SKU decision made meanwhile is the one to keep.
				const [kept] = await tx
					.select({
						externalSku: listings.externalSku,
						productId: listings.productId,
						skuChangedAt: listings.skuChangedAt,
						skuChangedFrom: listings.skuChangedFrom,
					})
					.from(listings)
					.where(eq(listings.id, at.id))
					.for("update");
				if (!kept)
					throw new LedgerError(
						`${at.title} was deleted meanwhile; nothing to replace`,
					);
				await tx.delete(listings).where(eq(listings.id, at.id));
				// The new row starts as the old one stood, SKU and product and any
				// SKU change waiting, so the sync below takes it to the channel's
				// SKU by a sync's rules: never unmatched by a new SKU.
				const { details: _, ...listing } = fresh.listing;
				const [row] = await tx
					.insert(listings)
					.values({ ...listing, ...kept, storeId: at.storeId })
					.returning({ id: listings.id });
				return row.id;
			});
		// For a replace this takes the new SKU and the channel's details, and
		// unmatches it as a pass would if its product was archived or it
		// can't sell a bundle.
		await syncListings(db, at.storeId, [fresh.listing]);
		const matched = await matchListings(db);
		if (fresh.imageUrl)
			await fillProductImages(db, at.storeId, [
				{ externalId: at.externalId, imageUrl: fresh.imageUrl },
			]);
		const caughtUp = await applyListingsToOrders(
			db,
			matched.mapped,
			await stockLocations(db),
		);
		const changes = changedFields(before, await snapshot(db, now));
		return {
			listingId: now,
			outcome: replace
				? ("replaced" as const)
				: changes.length > 0
					? ("updated" as const)
					: ("current" as const),
			changes,
			// Matching runs for every listing; only this one's skip is news here.
			problems: [
				...matched.skipped.filter((s) =>
					s.startsWith(`${fresh.listing.externalSku}:`),
				),
				...caughtUp.problems,
			],
		};
	});
	if (done === null)
		throw new LedgerError(
			`A sync of ${l.store} is running; try again in a minute`,
		);
	return done;
}
