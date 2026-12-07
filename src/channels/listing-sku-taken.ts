import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { listingSkuPushes, listings } from "#/db/schema";
import type { EbayItemSkus } from "./ebay";
import { endsSkuChange, noSkuChange } from "./listing-sku";

// What follows the channel taking a new SKU for a listing, whether its
// answer came back (listing-sku-push.ts) or was lost and found later.

// The listing here after the channel took the new SKU, keeping its product.
// A SKU change waiting on it ends if the new SKU ends it, as a sync reading
// that SKU would end it (endsSkuChange); pushListingSku refuses any other
// while one waits. Returns the ID of the listing that carries it.
export async function recordTaken(
	tx: Db,
	l: { id: number; storeId: number; externalId: string },
	sku: string,
	externalId: string,
): Promise<number> {
	const [old] = await tx
		.select({ row: listings, ends: endsSkuChange(sql`${sku}::text`) })
		.from(listings)
		.where(eq(listings.id, l.id))
		.for("update");
	const waiting = old.ends
		? noSkuChange
		: {
				skuChangedAt: old.row.skuChangedAt,
				skuChangedFrom: old.row.skuChangedFrom,
			};
	if (externalId === l.externalId) {
		await tx
			.update(listings)
			.set({ externalSku: sku, ...waiting, updatedAt: sql`now()` })
			.where(eq(listings.id, l.id));
		return l.id;
	}
	// Keyed anew (eBay): the new key takes over what the listing sells, and
	// any change still waiting; the old one is gone from the channel but
	// stays, since past orders name it.
	const carried = {
		externalSku: sku,
		title: old.row.title,
		fulfillment: old.row.fulfillment,
		tags: old.row.tags,
		productType: old.row.productType,
		vendor: old.row.vendor,
		status: old.row.status,
		productId: old.row.productId,
		...waiting,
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
		.set({ goneAt: sql`now()`, ...noSkuChange, updatedAt: sql`now()` })
		.where(eq(listings.id, l.id));
	return moved.id;
}

// Settles eBay SKU changes left sent (the answer was lost) by the item they
// were sent to, as eBay shows it now: eBay keys a listing by its SKU, so
// one that took is no longer under the key it was asked for, and only its
// item finds it. One that took moves its listing to the new key with its
// product, as an answered one does; one whose item shows another SKU was
// refused. An item eBay no longer lists says neither, so it stays sent.
// Returns the listings moved, old ID to new.
export async function settleSentByItem(
	db: Db,
	storeId: number,
	items: EbayItemSkus,
): Promise<Map<number, number>> {
	const moved = new Map<number, number>();
	const sent = await db
		.select()
		.from(listingSkuPushes)
		.where(
			and(
				eq(listingSkuPushes.storeId, storeId),
				eq(listingSkuPushes.state, "sent"),
				isNotNull(listingSkuPushes.itemId),
			),
		)
		.orderBy(listingSkuPushes.id);
	for (const c of sent) {
		if (!c.itemId || !items.has(c.itemId)) continue;
		const shown = items.get(c.itemId) ?? null;
		await db.transaction(async (tx) => {
			if (shown !== c.toSku) {
				await tx
					.update(listingSkuPushes)
					.set({
						state: "refused",
						error: `eBay still shows ${shown ?? "no SKU"}`,
						settledAt: sql`now()`,
					})
					.where(eq(listingSkuPushes.id, c.id));
				return;
			}
			if (c.listingId !== null) {
				const now = await recordTaken(
					tx,
					{ id: c.listingId, storeId, externalId: c.externalId },
					c.toSku,
					c.toSku,
				);
				moved.set(c.listingId, now);
			}
			await tx
				.update(listingSkuPushes)
				.set({
					state: "confirmed",
					toExternalId: c.toSku,
					settledAt: sql`now()`,
				})
				.where(eq(listingSkuPushes.id, c.id));
		});
	}
	return moved;
}
