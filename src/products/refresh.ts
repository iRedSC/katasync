import { and, asc, eq, ne, sql } from "drizzle-orm";
import { cleanTitle } from "#/channels/listings";
import type { Db } from "#/db/client";
import { listings, products, stores } from "#/db/schema";
import { ProductError } from "./errors";
import { labelTaken } from "./groups";
import { mergedAway } from "./merged";

// Takes a product's name, photo, barcode, and variant name from its listing
// on the primary store, the one products are made from. Only when asked:
// names are fixed by hand, and a sync doing this would undo that. Asked for,
// it takes the listing's over anything set by hand, and says what each was.
// A listing showing none of something leaves the product's alone.

export type RefreshField = "name" | "imageUrl" | "barcode" | "variantName";

export type FieldChange = {
	field: RefreshField;
	before: string | null;
	after: string;
};

// What the listing shows that couldn't be taken, and why.
export type Skip = { field: RefreshField; reason: string };

// The edit that puts back what a refresh changed (updateProductDetails).
// A photo goes back as chosen by hand or not, as it was.
export type RefreshUndo = {
	name?: string;
	variantName?: string | null;
	barcode?: string | null;
} & (
	| { imageUrl?: never; imageByHand?: never }
	| { imageUrl: string | null; imageByHand: boolean }
);

export type Refresh =
	| {
			sku: string;
			productId: number;
			outcome: "changed";
			store: string;
			changes: FieldChange[];
			skipped: Skip[];
			undo: RefreshUndo;
	  }
	| {
			sku: string;
			productId: number;
			outcome: "unchanged";
			store: string;
			skipped: Skip[];
	  }
	| { sku: string; outcome: "refused"; reason: string };

// Each product on its own transaction, in the order given; one refused
// doesn't stop the rest, and every one answers, so each change comes back
// with its undo. Products are named by SKU, in any capitals.
export async function refreshProducts(db: Db, skus: string[]) {
	const [primary] = await db
		.select({ id: stores.id, name: stores.name, channel: stores.channel })
		.from(stores)
		.where(eq(stores.primary, true));
	const results: Refresh[] = [];
	for (const sku of [...new Set(skus.map((s) => s.trim()))]) {
		if (!primary) {
			results.push({
				sku,
				outcome: "refused",
				reason:
					"No store is primary, so no listing says what it should be; set one first",
			});
			continue;
		}
		results.push(await refreshOne(db, sku, primary).catch(refusal(sku)));
	}
	return results;
}

// A refresh that failed partway wrote nothing (its transaction rolled
// back), so it answers as refused rather than losing the others' answers.
const refusal =
	(sku: string) =>
	(err: unknown): Refresh => {
		if (err instanceof ProductError)
			return { sku, outcome: "refused", reason: err.message };
		if (isUniqueViolation(err))
			return {
				sku,
				outcome: "refused",
				reason:
					"Something else took one of its details meanwhile; refresh it again",
			};
		console.error(`Refreshing ${sku}`, err);
		return {
			sku,
			outcome: "refused",
			reason: `Couldn't save it: ${err instanceof Error ? err.message : String(err)}`,
		};
	};

const isUniqueViolation = (e: unknown) => {
	const err = e as { code?: string; cause?: { code?: string } };
	return err.code === "23505" || err.cause?.code === "23505";
};

type Store = { id: number; name: string; channel: string };

function refreshOne(db: Db, sku: string, store: Store) {
	return db.transaction(async (tx): Promise<Refresh> => {
		const [product] = await tx
			.select()
			.from(products)
			.where(sql`lower(${products.sku}) = lower(${sku})`)
			.for("update");
		if (!product)
			return { sku, outcome: "refused", reason: `There's no product ${sku}` };
		const merged = await mergedAway(tx, product);
		if (merged)
			return {
				sku: product.sku,
				outcome: "refused",
				reason: `${merged.said}; refresh ${merged.into} instead`,
			};

		const listing = await listingOf(tx, product, store);
		if ("reason" in listing)
			return { sku: product.sku, outcome: "refused", reason: listing.reason };

		const changes: FieldChange[] = [];
		const skipped: Skip[] = [];
		const undo: Omit<RefreshUndo, "imageUrl" | "imageByHand"> = {};
		let imageBefore: { imageUrl: string | null; imageByHand: boolean } | null =
			null;
		const set: Partial<typeof products.$inferInsert> = {};

		const name = cleanTitle(listing.title);
		if (name && name !== product.name) {
			changes.push({ field: "name", before: product.name, after: name });
			set.name = name;
			undo.name = product.name;
		}

		if (!listing.detailsReported) {
			const reason =
				store.channel === "shopify"
					? `${store.name} hasn't reported these yet; they come with its next sync`
					: `${store.name}'s listings don't report these`;
			for (const field of ["imageUrl", "barcode", "variantName"] as const)
				skipped.push({ field, reason });
		} else {
			const image = listing.imageUrl;
			if (image && image !== product.imageUrl) {
				changes.push({
					field: "imageUrl",
					before: product.imageUrl,
					after: image,
				});
				// The listing's now, so a later sync may fill it again if cleared.
				set.imageUrl = image;
				set.imageByHand = false;
				imageBefore = {
					imageUrl: product.imageUrl,
					imageByHand: product.imageByHand,
				};
			}

			const barcode = listing.barcode;
			if (barcode && barcode !== product.barcode) {
				const [taken] = await tx
					.select({ sku: products.sku })
					.from(products)
					.where(
						and(eq(products.barcode, barcode), ne(products.id, product.id)),
					);
				if (taken)
					skipped.push({
						field: "barcode",
						reason: `${barcode} is already on ${taken.sku}`,
					});
				else {
					changes.push({
						field: "barcode",
						before: product.barcode,
						after: barcode,
					});
					set.barcode = barcode;
					undo.barcode = product.barcode;
				}
			}

			// Only a product in a group has a variant name; for the rest it's
			// already in the listing's title.
			const variant = listing.variantTitle;
			if (
				variant &&
				product.groupId !== null &&
				variant !== product.variantName
			) {
				// Checked here too, so a clash skips it rather than failing the rest.
				const taken = await labelTaken(
					tx,
					product.groupId,
					product.id,
					variant,
				);
				if (taken) skipped.push({ field: "variantName", reason: taken });
				else {
					changes.push({
						field: "variantName",
						before: product.variantName,
						after: variant,
					});
					set.variantName = variant;
					undo.variantName = product.variantName;
				}
			}
		}

		if (changes.length === 0)
			return {
				sku: product.sku,
				productId: product.id,
				outcome: "unchanged",
				store: store.name,
				skipped,
			};
		await tx.update(products).set(set).where(eq(products.id, product.id));
		return {
			sku: product.sku,
			productId: product.id,
			outcome: "changed",
			store: store.name,
			changes,
			skipped,
			undo: imageBefore ? { ...undo, ...imageBefore } : undo,
		};
	});
}

// The primary store's listing that sells the product: one still on the
// channel before one gone from it, and among several, the one with the
// product's SKU. Several that still differ are refused rather than one
// picked at random.
async function listingOf(
	tx: Db,
	product: { id: number; sku: string },
	store: Store,
) {
	const rows = await tx
		.select({
			id: listings.id,
			externalSku: listings.externalSku,
			title: listings.title,
			imageUrl: listings.imageUrl,
			barcode: listings.barcode,
			variantTitle: listings.variantTitle,
			detailsReported: listings.detailsReported,
			goneAt: listings.goneAt,
		})
		.from(listings)
		.where(
			and(eq(listings.storeId, store.id), eq(listings.productId, product.id)),
		)
		.orderBy(asc(listings.id));
	if (rows.length === 0)
		return {
			reason: `No listing on ${store.name} sells it; match one to it first`,
		};
	const live = rows.filter((r) => r.goneAt === null);
	const pool = live.length > 0 ? live : rows;
	const named = pool.filter(
		(r) => r.externalSku?.trim().toLowerCase() === product.sku.toLowerCase(),
	);
	const candidates = named.length > 0 ? named : pool;
	const shown = (r: (typeof rows)[number]) =>
		JSON.stringify([
			r.title,
			r.imageUrl,
			r.barcode,
			r.variantTitle,
			r.detailsReported,
		]);
	if (new Set(candidates.map(shown)).size > 1)
		return {
			reason: `${candidates.length} listings on ${store.name} sell it and show different details (listings ${candidates.map((c) => c.id).join(", ")}); unlink the wrong ones first`,
		};
	return candidates[0];
}
