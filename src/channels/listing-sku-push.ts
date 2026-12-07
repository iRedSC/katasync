import { eq, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { listingSkuPushes, listings, products, stores } from "#/db/schema";
import type { SyncedChannel } from "#/diagnostics/checks";
import { errorText } from "#/diagnostics/runs";
import { LedgerError } from "#/inventory/ledger";
import { holdingChannel } from "./channel-lock";
import {
	ChannelRefusal,
	type ListingRemotes,
	listingRemotes,
} from "./listing-remote";
import { endsSkuChange } from "./listing-sku";
import { recordTaken } from "./listing-sku-taken";
import { skuChangeBlocked } from "./sku-support";
import { retryLater, TiktokError } from "./tiktok";

// Changing a listing's SKU on its channel, only when someone asks. Each
// change is written to listing_sku_pushes before the channel is asked, and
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

// The listing as a push to this SKU finds it, refused here when katasync
// can't or shouldn't ask its channel. A listing whose SKU change waits for a
// decision takes only a SKU that ends it (its product's, or the one it had),
// which settles the change: any other would leave a decision about a SKU the
// channel no longer shows.
async function pushable(db: Db, listingId: number, sku: string) {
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
			productId: listings.productId,
			productSku: products.sku,
			changedAt: listings.skuChangedAt,
			changedFrom: listings.skuChangedFrom,
			ends: endsSkuChange(sql`${sku}::text`),
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.leftJoin(products, eq(products.id, listings.productId))
		.where(eq(listings.id, listingId));
	if (!l) throw new LedgerError(`No listing ${listingId}`);
	const blocked = skuChangeBlocked(l);
	if (blocked) throw new LedgerError(blocked);
	if (l.externalSku === sku)
		throw new LedgerError(`${l.title} already has SKU ${sku}`);
	if (l.changedAt && !l.ends) {
		const ends = [l.productSku, l.changedFrom].filter(Boolean).join(" or ");
		throw new LedgerError(
			`${l.title}'s SKU change from ${l.changedFrom ?? "no SKU"} to ${l.externalSku} is waiting for a decision; decide it first, or push ${ends}`,
		);
	}
	return l;
}

// Whether a failed change certainly didn't happen. Anything else (no
// answer, a server error, TikTok's "retry later") may have, so it stays
// sent until a sync reads the listing.
const refusal = (error: unknown) =>
	error instanceof ChannelRefusal ||
	(error instanceof TiktokError && !retryLater(error));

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
	const first = await pushable(db, listingId, sku);
	const remote = remotes[first.channel].changeSku;
	if (!remote.can) throw new LedgerError(remote.why);

	const pushed = await hold(first.channel, async () => {
		// Again, now that no sync can change it: one may have while we waited.
		const l = await pushable(db, listingId, sku);
		const [change] = await db
			.insert(listingSkuPushes)
			.values({
				storeId: l.storeId,
				listingId: l.id,
				externalId: l.externalId,
				fromSku: l.externalSku,
				toSku: sku,
				productId: l.productId,
			})
			.returning({ id: listingSkuPushes.id });
		let taken: { externalId: string };
		try {
			taken = await remote.change(l, sku, async (itemId) => {
				await db
					.update(listingSkuPushes)
					.set({ itemId })
					.where(eq(listingSkuPushes.id, change.id));
			});
		} catch (error) {
			const refused = refusal(error);
			if (refused)
				await db
					.update(listingSkuPushes)
					.set({
						state: "refused",
						error: errorText(error),
						settledAt: sql`now()`,
					})
					.where(eq(listingSkuPushes.id, change.id));
			throw new LedgerError(
				refused
					? errorText(error)
					: `No clear answer from ${l.store} (${errorText(error)}); re-sync the listing to see whether it took`,
			);
		}
		return db.transaction(async (tx) => {
			const now = await recordTaken(tx, l, sku, taken.externalId);
			await tx
				.update(listingSkuPushes)
				.set({
					state: "confirmed",
					toExternalId: taken.externalId,
					settledAt: sql`now()`,
				})
				.where(eq(listingSkuPushes.id, change.id));
			return { listingId: now, was: l.externalSku };
		});
	});
	if (pushed === null)
		throw new LedgerError(
			`A sync of ${first.store} is running; try again in a minute`,
		);
	return {
		listingId: pushed.listingId,
		title: first.title,
		store: first.store,
		was: pushed.was,
		now: sku,
	};
}
