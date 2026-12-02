import {
	type AnyColumn,
	and,
	inArray,
	isNotNull,
	type SQL,
	sql,
} from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	listingSkuPushes,
	listings,
	productAliases,
	products,
} from "#/db/schema";

// Whether a matched listing's channel SKU still names the product it sells:
// the product's SKU in any capitals, or one of its aliases. A listing with
// no SKU names nothing else, so it counts as naming its product. One
// expression for the sync and for settling, so the two can't disagree.
export const namesProduct = (
	sku: SQL | AnyColumn,
	productId: SQL | AnyColumn,
) =>
	sql<boolean>`(nullif(btrim(${sku}), '') is null
		or exists (select 1 from ${products} np where np.id = ${productId} and lower(np.sku) = lower(btrim(${sku})))
		or exists (select 1 from ${productAliases} na where na.product_id = ${productId} and lower(na.alias) = lower(btrim(${sku}))))`;

// What a listing no longer waiting on a SKU decision holds. Anything that
// unmatches or moves a listing writes it too: the change was about the
// product it no longer sells (listings_sku_change_matched).
export const noSkuChange = {
	skuChangedAt: null,
	skuChangedFrom: null,
} as const;

// Ends the wait for these products' listings whose SKU names their product
// now, e.g. after a rename or a new alias. Returns the listings settled.
export async function settleNamedSkuChanges(tx: Db, productIds: number[]) {
	if (productIds.length === 0) return [];
	const settled = await tx
		.update(listings)
		.set(noSkuChange)
		.where(
			and(
				inArray(listings.productId, productIds),
				isNotNull(listings.skuChangedAt),
				namesProduct(listings.externalSku, listings.productId),
			),
		)
		.returning({ id: listings.id });
	return settled.map((l) => l.id);
}

// Whether this SKU ends the listing's waiting SKU change: it names the
// listing's product, or puts back the SKU it had before the change. A sync
// reading it settles the change by this test, and so does a push.
export const endsSkuChange = (sku: SQL | AnyColumn) =>
	sql<boolean>`(${namesProduct(sku, listings.productId)}
		or lower(nullif(btrim(${sku}), '')) is not distinct from lower(nullif(btrim(${listings.skuChangedFrom}), '')))`;

// A push no sync has read yet: refused ones never count, and once a sync has
// read the listing after it, what the channel shows is its own.
const unread = sql`p.state <> 'refused' and p.observed_at is null`;
// The push left the listing under this external ID: the one it was asked
// for until the channel took it, then the one it took it under (eBay keys
// anew). By key, not by row, since Replace imports a listing as a new row.
const pushKey = sql`coalesce(p.to_external_id, p.external_id)`;

// Inside a listings upsert: the SKU the channel reports
// (excluded.external_sku) is the one katasync last pushed to the row's
// listing, while it sold the product it sells now, and no sync has read
// since. Then the change was katasync's, not one to decide.
export const skuPushedHere = sql<boolean>`(btrim(excluded.external_sku) = (
	select p.to_sku from ${listingSkuPushes} p
	where p.store_id = ${listings.storeId}
		and ${pushKey} = ${listings.externalId}
		and p.product_id = ${listings.productId}
		and ${unread}
	order by p.id desc limit 1))`;

// After a sync wrote these listings as their channel shows them now, marks
// every push to them it hadn't read as read, so none passes for a later edit
// made on the channel. One whose answer was lost (sent) is settled by what
// the channel shows: confirmed if it shows the pushed SKU, else refused.
// eBay's lost changes are settled by item before (listing-sku-taken.ts).
export async function readPushes(
	tx: Db,
	storeId: number,
	externalIds: string[],
) {
	if (externalIds.length === 0) return;
	const took = sql`btrim(l.external_sku) is not distinct from p.to_sku`;
	await tx.execute(sql`
		update ${listingSkuPushes} p set
			state = case when p.state <> 'sent' then p.state
				when ${took} then 'confirmed'::listing_sku_push_state
				else 'refused'::listing_sku_push_state end,
			to_external_id = case when p.state = 'sent' and ${took}
				then l.external_id else p.to_external_id end,
			error = case when p.state = 'sent' and not ${took}
				then 'The channel still shows ' || coalesce(nullif(btrim(l.external_sku), ''), 'no SKU')
				else p.error end,
			settled_at = coalesce(p.settled_at, now()),
			observed_at = now()
		from ${listings} l
		where l.store_id = ${storeId}
			and l.external_id in (${sql.join(
				externalIds.map((id) => sql`${id}`),
				sql`, `,
			)})
			and p.store_id = l.store_id
			and ${pushKey} = l.external_id
			and ${unread}`);
}
