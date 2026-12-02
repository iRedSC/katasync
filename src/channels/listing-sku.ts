import {
	type AnyColumn,
	and,
	inArray,
	isNotNull,
	type SQL,
	sql,
} from "drizzle-orm";
import type { Db } from "#/db/client";
import { listings, productAliases, products } from "#/db/schema";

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
