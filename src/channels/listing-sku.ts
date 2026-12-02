import { and, desc, eq, ne, or, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { listingSkuChanges, listings, stores } from "#/db/schema";
import type { SyncedChannel } from "#/diagnostics/checks";
import { errorText } from "#/diagnostics/runs";
import { LedgerError } from "#/inventory/ledger";
import { holdingChannel } from "./channel-lock";
import {
	ChannelRefusal,
	type ListingRemotes,
	listingRemotes,
} from "./listing-remote";
import { skuChangeBlocked } from "./sku-support";
import { TiktokError } from "./tiktok";

// Changing a listing's SKU on its channel, only when someone asks. Each
// change is written to listing_sku_changes before the channel is asked, and
// the listing here changes only once the channel has taken it, keeping its
// product: the SKU it sells under changed, not what it sells. The channel's
// sync lock is held throughout, so a listings pass can't read the old SKU
// back over the new one.

// Runs work while no sync of the channel can; null if one held it too long.
export type ChannelHold = <T>(
	channel: SyncedChannel,
	work: () => Promise<T>,
) => Promise<T | null>;

export const holdSync: ChannelHold = (channel, work) =>
	holdingChannel(channel, { purpose: "sync-pass", waitFor: "30s" }, work);

export type SkuPushed = {
	// The listing carrying the new SKU: the same one, except on eBay, where a
	// listing is keyed by SKU and the old key is left gone with its orders.
	listingId: number;
	title: string;
	store: string;
	was: string | null;
	now: string;
};

export async function pushListingSku(
	db: Db,
	listingId: number,
	newSku: string,
	{
		remotes = listingRemotes,
		hold = holdSync,
	}: { remotes?: ListingRemotes; hold?: ChannelHold } = {},
): Promise<SkuPushed> {
	const sku = newSku.trim();
	if (!sku) throw new LedgerError("A SKU can't be empty");
	const [l] = await db
		.select({
			id: listings.id,
			storeId: listings.storeId,
			store: stores.name,
			channel: stores.channel,
			externalId: listings.externalId,
			externalSku: listings.externalSku,
			title: listings.title,
			fulfillment: listings.fulfillment,
			goneAt: listings.goneAt,
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.where(eq(listings.id, listingId));
	if (!l) throw new LedgerError(`No listing ${listingId}`);
	const blocked = skuChangeBlocked(l);
	if (blocked) throw new LedgerError(blocked);
	const remote = remotes[l.channel].changeSku;
	if (!remote.can) throw new LedgerError(remote.why);
	if (l.externalSku === sku)
		throw new LedgerError(`${l.title} already has SKU ${sku}`);

	const pushed = await hold(l.channel, async () => {
		const [change] = await db
			.insert(listingSkuChanges)
			.values({
				storeId: l.storeId,
				listingId: l.id,
				externalId: l.externalId,
				fromSku: l.externalSku,
				toSku: sku,
			})
			.returning({ id: listingSkuChanges.id });
		let taken: { externalId: string };
		try {
			taken = await remote.change(l, sku);
		} catch (error) {
			// A refusal is final. Anything else (no answer, a server error)
			// may or may not have changed it, so the change stays sent until
			// a re-sync of the listing sees which.
			const refused =
				error instanceof ChannelRefusal || error instanceof TiktokError;
			if (refused)
				await db
					.update(listingSkuChanges)
					.set({
						state: "refused",
						error: errorText(error),
						settledAt: sql`now()`,
					})
					.where(eq(listingSkuChanges.id, change.id));
			throw new LedgerError(
				refused
					? errorText(error)
					: `No clear answer from ${l.store} (${errorText(error)}); re-sync the listing to see whether it took`,
			);
		}
		return db.transaction(async (tx) => {
			const now = await recordTaken(tx, l, sku, taken.externalId);
			await tx
				.update(listingSkuChanges)
				.set({
					state: "confirmed",
					toExternalId: taken.externalId,
					settledAt: sql`now()`,
				})
				.where(eq(listingSkuChanges.id, change.id));
			return now;
		});
	});
	if (pushed === null)
		throw new LedgerError(
			`A sync of ${l.store} is running; try again in a minute`,
		);
	return {
		listingId: pushed,
		title: l.title,
		store: l.store,
		was: l.externalSku,
		now: sku,
	};
}

// The listing here after the channel took the new SKU, keeping its product.
// Returns the ID of the listing that carries it.
async function recordTaken(
	tx: Db,
	l: { id: number; storeId: number; externalId: string },
	sku: string,
	externalId: string,
): Promise<number> {
	if (externalId === l.externalId) {
		await tx
			.update(listings)
			.set({ externalSku: sku, updatedAt: sql`now()` })
			.where(eq(listings.id, l.id));
		return l.id;
	}
	// Keyed anew (eBay): the new key takes over what the listing sells; the
	// old one is gone from the channel but stays, since past orders name it.
	const [old] = await tx
		.select()
		.from(listings)
		.where(eq(listings.id, l.id))
		.for("update");
	const carried = {
		externalSku: sku,
		title: old.title,
		fulfillment: old.fulfillment,
		tags: old.tags,
		productType: old.productType,
		vendor: old.vendor,
		status: old.status,
		productId: old.productId,
	};
	const [moved] = await tx
		.insert(listings)
		.values({ storeId: l.storeId, externalId, ...carried })
		.onConflictDoUpdate({
			target: [listings.storeId, listings.externalId],
			set: { ...carried, goneAt: null, updatedAt: sql`now()` },
		})
		.returning({ id: listings.id });
	await tx
		.update(listings)
		.set({ goneAt: sql`now()`, updatedAt: sql`now()` })
		.where(eq(listings.id, l.id));
	return moved.id;
}

// Whether the SKU a channel now reports for a listing is the one katasync
// last set there (sent or confirmed), so a sync seeing it knows the change
// was ours and the listing still sells the same product. By store and
// external ID, the listing's key on its channel.
export async function skuSetByKatasync(
	db: Db,
	listing: { storeId: number; externalId: string },
	reportedSku: string | null,
): Promise<boolean> {
	const sku = reportedSku?.trim();
	if (!sku) return false;
	const [last] = await db
		.select({ toSku: listingSkuChanges.toSku })
		.from(listingSkuChanges)
		.where(
			and(
				eq(listingSkuChanges.storeId, listing.storeId),
				ne(listingSkuChanges.state, "refused"),
				or(
					eq(listingSkuChanges.externalId, listing.externalId),
					eq(listingSkuChanges.toExternalId, listing.externalId),
				),
			),
		)
		.orderBy(desc(listingSkuChanges.id))
		.limit(1);
	return last?.toSku === sku;
}

// Settles changes left sent (the channel's answer was lost) once a read of
// the listing shows whether it took. Returns how many it settled.
export async function settleSentSkuChanges(
	db: Db,
	listing: { storeId: number; externalId: string },
	reportedSku: string | null,
) {
	const sent = await db
		.select()
		.from(listingSkuChanges)
		.where(
			and(
				eq(listingSkuChanges.storeId, listing.storeId),
				eq(listingSkuChanges.externalId, listing.externalId),
				eq(listingSkuChanges.state, "sent"),
			),
		);
	for (const c of sent) {
		const took = c.toSku === reportedSku?.trim();
		await db
			.update(listingSkuChanges)
			.set(
				took
					? {
							state: "confirmed",
							toExternalId: listing.externalId,
							settledAt: sql`now()`,
						}
					: {
							state: "refused",
							error: `The channel still shows ${reportedSku ?? "no SKU"}`,
							settledAt: sql`now()`,
						},
			)
			.where(eq(listingSkuChanges.id, c.id));
	}
	return sent.length;
}
