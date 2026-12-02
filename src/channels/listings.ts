import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { listings, productAliases, products, stores } from "#/db/schema";
import { LedgerError } from "#/inventory/ledger";
import { listingEnded } from "#/products/archive";
import { lockSku, skuHolder } from "#/products/sku";
import { lockListings, mapListings } from "./listing-claims";
import {
	endsSkuChange,
	noSkuChange,
	readPushes,
	skuPushedHere,
} from "./listing-sku";
import { awaitingProduct } from "./unmatched";

export type ChannelListing = {
	externalId: string;
	externalSku: string | null;
	title: string;
	fulfillment: "merchant" | "fba";
	// Shopify's product filing; see the listings table.
	tags?: string[];
	productType?: string | null;
	vendor?: string | null;
	status?: string | null;
	// What the channel shows for it, for refreshing its product. Left out by
	// channels that don't report them, which keeps whatever was kept; given,
	// a null is the channel showing none.
	details?: ListingDetails;
};

export type ListingDetails = {
	imageUrl: string | null;
	barcode: string | null;
	// The variant's own name, e.g. "12 x 9 x 2"; null when the product has
	// only one.
	variantTitle: string | null;
};

// Records what a channel currently lists. Updates listing details but never
// touches mappings, except to unmap one that became FBA while mapped to a
// bundle: Amazon stocks physical units, so a virtual bundle can't back it.
// A matched listing whose SKU changed to one that doesn't name its product
// keeps its product and waits for someone to decide (src/channels/
// sku-changes.ts), rather than being remapped or made a product of its own.
// Returns the IDs of listings unmapped that way so they can be flagged.
export async function syncListings(
	db: Db,
	storeId: number,
	incoming: ChannelListing[],
): Promise<{ unmapped: number[] }> {
	if (incoming.length === 0) return { unmapped: [] };
	return db.transaction(async (tx) => {
		const [store] = await tx
			.select()
			.from(stores)
			.where(eq(stores.id, storeId));
		if (!store) throw new LedgerError(`Unknown store ${storeId}`);
		if (
			store.channel !== "amazon" &&
			incoming.some((l) => l.fulfillment === "fba")
		) {
			throw new LedgerError(
				`Only Amazon listings can be FBA (store ${store.name})`,
			);
		}

		// One insert can't touch a row twice, and a channel can report a
		// listing twice (eBay, a SKU on two pages), so each counts once.
		const unique = new Map<string, ChannelListing>();
		for (const l of incoming)
			if (!unique.has(l.externalId)) unique.set(l.externalId, l);
		const rows = [...unique.values()];
		// Batched: Postgres takes at most 65,535 parameters per query.
		for (let i = 0; i < rows.length; i += INSERT_BATCH)
			await upsertListings(tx, storeId, rows.slice(i, i + INSERT_BATCH));

		const unmapped = await tx
			.update(listings)
			.set({ productId: null, ...noSkuChange })
			.where(
				and(
					eq(listings.storeId, storeId),
					eq(listings.fulfillment, "fba"),
					inArray(
						listings.productId,
						tx
							.select({ id: products.id })
							.from(products)
							.where(eq(products.kind, "bundle")),
					),
				),
			)
			.returning({ id: listings.id });
		// A listing back on sale (republished, reactivated) whose product was
		// archived meanwhile is unmatched, so it shows as needing a product.
		await tx
			.update(listings)
			.set({ productId: null, ...noSkuChange })
			.where(
				and(
					eq(listings.storeId, storeId),
					sql`not ${listingEnded}`,
					inArray(
						listings.productId,
						tx
							.select({ id: products.id })
							.from(products)
							.where(isNotNull(products.archivedAt)),
					),
				),
			);
		return { unmapped: unmapped.map((l) => l.id) };
	});
}

// After a complete pass of a store's listings (every page read, none
// failed), marks the ones it didn't report as gone from the channel. Only
// rows that change are written. An empty pass marks nothing: a channel
// answering with no listings at all is more likely broken than empty.
export async function markGoneListings(
	db: Db,
	storeId: number,
	reported: string[],
): Promise<number> {
	if (reported.length === 0) return 0;
	const gone = await db
		.update(listings)
		.set({ goneAt: sql`now()` })
		.where(
			and(
				eq(listings.storeId, storeId),
				isNull(listings.goneAt),
				sql`${listings.externalId} not in (select jsonb_array_elements_text(${JSON.stringify(reported)}::jsonb))`,
			),
		)
		.returning({ id: listings.id });
	return gone.length;
}

// Rows per listings insert, well under Postgres's parameter cap.
const INSERT_BATCH = 1000;

// A listing's SKU in the row as it was and as the channel reports it now,
// compared the way products are matched: trimmed, in any capitals.
const skuWas = sql`nullif(btrim(${listings.externalSku}), '')`;
const skuNow = sql`nullif(btrim(excluded.external_sku), '')`;
const skuChanged = sql`(lower(${skuWas}) is distinct from lower(${skuNow}))`;
// The new SKU names the listing's product, puts back the SKU it had, or is
// the one katasync pushed to this listing on its channel and no sync has
// read yet (listing-sku-push.ts): a change made here is not one to decide
// again.
const skuSettles = sql`(${endsSkuChange(sql`excluded.external_sku`)} or ${skuPushedHere})`;

async function upsertListings(
	tx: Db,
	storeId: number,
	batch: ChannelListing[],
) {
	await tx
		.insert(listings)
		.values(
			batch.map(({ details, ...l }) => ({
				...l,
				storeId,
				...(details && {
					imageUrl: details.imageUrl?.trim() || null,
					barcode: details.barcode?.trim() || null,
					variantTitle: details.variantTitle?.trim() || null,
					detailsReported: true,
				}),
			})),
		)
		.onConflictDoUpdate({
			target: [listings.storeId, listings.externalId],
			set: {
				// A matched listing whose SKU changed keeps its product: the
				// change waits for a person unless the new SKU names that product
				// anyway, or is the one it had before the change.
				skuChangedAt: sql`case
					when ${listings.productId} is null then null
					when not ${skuChanged} then ${listings.skuChangedAt}
					when ${skuSettles} then null
					else coalesce(${listings.skuChangedAt}, now()) end`,
				skuChangedFrom: sql`case
					when ${listings.productId} is null then null
					when not ${skuChanged} then ${listings.skuChangedFrom}
					when ${skuSettles} then null
					when ${listings.skuChangedAt} is null then ${listings.externalSku}
					else ${listings.skuChangedFrom} end`,
				externalSku: sql`excluded.external_sku`,
				title: sql`excluded.title`,
				fulfillment: sql`excluded.fulfillment`,
				tags: sql`excluded.tags`,
				productType: sql`excluded.product_type`,
				vendor: sql`excluded.vendor`,
				status: sql`excluded.status`,
				// Details are only replaced when the channel reported them.
				imageUrl: sql`case when excluded.details_reported then excluded.image_url else ${listings.imageUrl} end`,
				barcode: sql`case when excluded.details_reported then excluded.barcode else ${listings.barcode} end`,
				variantTitle: sql`case when excluded.details_reported then excluded.variant_title else ${listings.variantTitle} end`,
				detailsReported: sql`${listings.detailsReported} or excluded.details_reported`,
				// Reported again, so it's back on the channel.
				goneAt: null,
				updatedAt: sql`now()`,
			},
			// Every listing comes back on every pass and almost none changed;
			// rewriting them all anyway was most of the database's writes.
			setWhere: sql`(${listings.externalSku}, ${listings.title}, ${listings.fulfillment}, ${listings.tags}, ${listings.productType}, ${listings.vendor}, ${listings.status})
				is distinct from (excluded.external_sku, excluded.title, excluded.fulfillment, excluded.tags, excluded.product_type, excluded.vendor, excluded.status)
				or ${listings.goneAt} is not null
				or (excluded.details_reported and (${listings.imageUrl}, ${listings.barcode}, ${listings.variantTitle}, ${listings.detailsReported})
					is distinct from (excluded.image_url, excluded.barcode, excluded.variant_title, true))`,
		});
	// Read now, so a push can't pass for a later edit on the channel.
	await readPushes(
		tx,
		storeId,
		batch.map((l) => l.externalId),
	);
}

// Gives products without a photo the one their listing shows on the
// channel. A photo already set is never replaced, so one kept from Sumtracker
// stays, and neither is one chosen by hand, even none (imageByHand). Only
// refreshing the product, asked for, takes the listing's over those
// (src/products/refresh.ts). Run after matching, since it goes through
// each listing's product. Returns how many products got a photo.
export async function fillProductImages(
	db: Db,
	storeId: number,
	images: { externalId: string; imageUrl: string }[],
): Promise<number> {
	let filled = 0;
	// Batched so one statement never carries thousands of parameters.
	for (let i = 0; i < images.length; i += 500) {
		const shown = images
			.slice(i, i + 500)
			.map((x) => sql`(${x.externalId}, ${x.imageUrl})`);
		const { rows } = (await db.execute(sql`
			update ${products} set image_url = shown.url
			from ${listings}
			join (values ${sql.join(shown, sql`, `)}) as shown(external_id, url)
				on shown.external_id = ${listings.externalId}
			where ${listings.storeId} = ${storeId}
				and ${listings.productId} = ${products.id}
				and ${products.imageUrl} is null
				and not ${products.imageByHand}
			returning ${products.id}`)) as unknown as { rows: unknown[] };
		filled += rows.length;
	}
	return filled;
}

// Maps a listing to the SKU it sells, or unmaps it with null.
export async function mapListing(
	db: Db,
	listingId: number,
	productId: number | null,
) {
	return db.transaction(async (tx) => {
		await mapListings(tx, await lockListings(tx, [listingId]), productId);
	});
}

// Maps every unmapped listing to the product its channel SKU names: an exact
// SKU first, then an alias in any capitals, then the same SKU in different capitals ("tt-052576" for
// "TT-052576") when exactly one product matches, archived or not. Archived
// products are never the match. Returns the listings mapped. Anything else is
// left for a person.
export async function autoMapListings(db: Db): Promise<number[]> {
	// Archived products never take a listing on their own.
	const notFbaBundle = and(
		sql`not (${listings.fulfillment} = 'fba' and ${products.kind} = 'bundle')`,
		isNull(products.archivedAt),
	);
	return db.transaction(async (tx) => {
		const bySku = await tx
			.update(listings)
			.set({ productId: products.id })
			.from(products)
			.where(
				and(
					isNull(listings.productId),
					eq(listings.externalSku, products.sku),
					notFbaBundle,
				),
			)
			.returning({ id: listings.id });
		const byAlias = await tx
			.update(listings)
			.set({ productId: products.id })
			.from(productAliases)
			.innerJoin(products, eq(products.id, productAliases.productId))
			.where(
				and(
					isNull(listings.productId),
					// Aliases are one per SKU in any capitals
					// (product_aliases_alias_key), so this names one product.
					sql`lower(btrim(${listings.externalSku})) = lower(btrim(${productAliases.alias}))`,
					notFbaBundle,
				),
			)
			.returning({ id: listings.id });
		const byCase = await tx
			.update(listings)
			.set({ productId: products.id })
			.from(products)
			.where(
				and(
					isNull(listings.productId),
					sql`lower(trim(${listings.externalSku})) = lower(${products.sku})`,
					sql`(select count(*) from ${products} p2 where lower(p2.sku) = lower(trim(${listings.externalSku}))) = 1`,
					notFbaBundle,
				),
			)
			.returning({ id: listings.id });
		return [...bySku, ...byAlias, ...byCase].map((l) => l.id);
	});
}

// Everything a listings sync does to connect listings to products: match by
// SKU, then give each of the primary store's still-unmatched listings a
// product of its own, then match again so other stores' listings with those
// SKUs land on the new products. Listings with no SKU are custom items and
// stay alone. Returns the listings now mapped (for catching up past orders)
// and the SKUs that couldn't become products.
export async function matchListings(
	db: Db,
): Promise<{ mapped: number[]; created: number; skipped: string[] }> {
	const first = await autoMapListings(db);
	const pending = await db
		.select({
			id: listings.id,
			sku: listings.externalSku,
			title: listings.title,
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.where(
			and(
				eq(stores.primary, true),
				awaitingProduct,
				isNotNull(listings.externalSku),
			),
		)
		.orderBy(listings.id);
	const created: number[] = [];
	const skipped: string[] = [];
	for (let i = 0; i < pending.length; i += PRODUCT_BATCH) {
		const batch = await createProductsFromListings(
			db,
			pending.slice(i, i + PRODUCT_BATCH),
		);
		created.push(...batch.created);
		skipped.push(...batch.skipped);
	}
	const second = created.length > 0 ? await autoMapListings(db) : [];
	return {
		mapped: [...first, ...created, ...second],
		created: created.length,
		skipped,
	};
}

// Products created and listings attached per transaction, so a sync that
// adds thousands of SKUs runs a handful of statements per batch, not several
// per listing.
const PRODUCT_BATCH = 500;

// Gives each listing in the batch a product of its own, as
// createProductFromListing does, and maps it to that product. A SKU already
// taken (in any capitals, archived or not, or by an earlier listing in this
// batch) isn't created: that listing is skipped with the reason, and the
// rest go on.
async function createProductsFromListings(
	db: Db,
	batch: { id: number; sku: string | null; title: string }[],
) {
	return db.transaction(async (tx) => {
		// Keyed by lowercase SKU: one product per SKU, whatever its capitals.
		// A product's alias (an archived one's, or one in other capitals,
		// which matching skips) is taken too.
		const taken = new Map<
			string,
			{ sku: string; archived: boolean; aliasOf?: string }
		>();
		const keys = batch.flatMap((l) =>
			l.sku?.trim() ? [l.sku.trim().toLowerCase()] : [],
		);
		if (keys.length > 0) {
			const aliased = await tx
				.select({ alias: productAliases.alias, of: products.sku })
				.from(productAliases)
				.innerJoin(products, eq(products.id, productAliases.productId))
				.where(inArray(sql`lower(${productAliases.alias})`, keys));
			for (const a of aliased)
				taken.set(a.alias.toLowerCase(), {
					sku: a.alias,
					archived: false,
					aliasOf: a.of,
				});
			const existing = await tx
				.select({ sku: products.sku, archivedAt: products.archivedAt })
				.from(products)
				.where(inArray(sql`lower(${products.sku})`, keys));
			for (const p of existing)
				taken.set(p.sku.toLowerCase(), {
					sku: p.sku,
					archived: p.archivedAt !== null,
				});
		}

		const skipped: string[] = [];
		const planned: { listingId: number; sku: string; name: string }[] = [];
		for (const l of batch) {
			const sku = l.sku?.trim();
			if (!sku) {
				skipped.push(
					`${l.sku}: This listing has no SKU, so it's a custom item`,
				);
				continue;
			}
			const prior = taken.get(sku.toLowerCase());
			if (prior?.aliasOf) {
				skipped.push(
					`${l.sku}: ${prior.sku} is another SKU of ${prior.aliasOf}; match the listing to it instead`,
				);
				continue;
			}
			if (prior?.archived) {
				skipped.push(
					`${l.sku}: ${prior.sku} is archived; restore it to sell it again, or change the listing's SKU on the channel`,
				);
				continue;
			}
			if (prior) {
				skipped.push(
					`${l.sku}: ${prior.sku} already exists; match the listing to it instead`,
				);
				continue;
			}
			taken.set(sku.toLowerCase(), { sku, archived: false });
			planned.push({ listingId: l.id, sku, name: cleanTitle(l.title) });
		}
		if (planned.length === 0) return { created: [], skipped };

		const inserted = await tx
			.insert(products)
			.values(
				planned.map((p) => ({
					sku: p.sku,
					name: p.name,
					kind: "simple" as const,
				})),
			)
			.returning({ id: products.id, sku: products.sku });
		const idBySku = new Map(inserted.map((p) => [p.sku, p.id]));
		const shown = planned.map((p) => {
			const productId = idBySku.get(p.sku);
			if (productId === undefined) throw new Error(`${p.sku} was not created`);
			return sql`(${p.listingId}::int, ${productId}::int)`;
		});
		await tx.execute(sql`
			update ${listings} set product_id = shown.product_id
			from (values ${sql.join(shown, sql`, `)}) as shown(listing_id, product_id)
			where ${listings.id} = shown.listing_id`);
		return { created: planned.map((p) => p.listingId), skipped };
	});
}

// Turns a listing for something not yet in the catalog into a product,
// filled in from the listing, and maps the listing to it.
export async function createProductFromListing(db: Db, listingId: number) {
	return db.transaction(async (tx) => {
		const [listing] = await tx
			.select()
			.from(listings)
			.where(eq(listings.id, listingId));
		if (!listing) throw new LedgerError(`Unknown listing ${listingId}`);
		const sku = listing.externalSku?.trim();
		if (!sku)
			throw new LedgerError("This listing has no SKU, so it's a custom item");
		const product = await createProductNamed(tx, {
			sku,
			name: cleanTitle(listing.title),
		});
		await tx
			.update(listings)
			.set({ productId: product.id })
			.where(eq(listings.id, listingId));
		return product;
	});
}

// A new simple product, refused when its SKU exists in any capitals, as a
// SKU or an alias.
export async function createProductNamed(
	db: Db,
	{ sku, name }: { sku: string; name: string },
) {
	await lockSku(db, sku);
	const taken = await skuHolder(db, sku);
	if (taken?.kind === "alias")
		throw new LedgerError(
			`${taken.alias} is another SKU of ${taken.of}; match the listing to it instead`,
		);
	if (taken?.archived)
		throw new LedgerError(
			`${taken.sku} is archived; restore it to sell it again, or change the listing's SKU on the channel`,
		);
	if (taken) {
		throw new LedgerError(
			`${taken.sku} already exists; match the listing to it instead`,
		);
	}
	const [product] = await db
		.insert(products)
		.values({ sku, name, kind: "simple" })
		.returning({ id: products.id, sku: products.sku });
	return product;
}

// Shopify names single-variant products "Name - Default Title".
export function cleanTitle(title: string) {
	return title.replace(/ - Default Title$/, "").trim();
}

export async function getUnmappedListings(db: Db) {
	return (
		db
			.select({
				id: listings.id,
				store: stores.name,
				channel: stores.channel,
				externalId: listings.externalId,
				externalSku: listings.externalSku,
				title: listings.title,
				fulfillment: listings.fulfillment,
			})
			.from(listings)
			.innerJoin(stores, eq(stores.id, listings.storeId))
			// Listings with no SKU are custom products; there's nothing to match.
			.where(and(isNull(listings.productId), isNotNull(listings.externalSku)))
			.orderBy(stores.name, listings.title)
	);
}

// Listings selling any of these SKUs: the ones that need a new quantity when
// their stock changes. Pair with getBundlesContaining for component changes.
export async function getListingsForProducts(db: Db, productIds: number[]) {
	if (productIds.length === 0) return [];
	return db
		.select({
			id: listings.id,
			storeId: listings.storeId,
			channel: stores.channel,
			externalId: listings.externalId,
			fulfillment: listings.fulfillment,
			productId: listings.productId,
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.where(inArray(listings.productId, productIds));
}
