import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	listings,
	productAliases,
	productSuppliers,
	products,
	stores,
} from "#/db/schema";
import { LedgerError } from "#/inventory/ledger";
import { setCost } from "#/inventory/valuation";
import { archiveProduct, deleteProduct } from "#/products/archive";
import {
	heldBy,
	lockSku,
	renameProductSku,
	reopenSkuWaits,
	type SettledSkuWait,
	type SkuRename,
	settleSkuWaits,
	skuHolder,
	undoSkuRename,
} from "#/products/sku";
import {
	type LockedListing,
	lockListings,
	mapListings,
} from "./listing-claims";
import { namesProduct } from "./listing-sku";
import { cleanTitle, createProductNamed } from "./listings";

// A matched listing whose channel SKU changed to one that doesn't name its
// product (listings.sku_changed_at). Until someone decides, it keeps that
// product: its orders take that product's stock and stock push keeps setting
// its quantity from it, since the listing on the channel is the same one and
// a SKU edit is more often a correction than a different item. No sync
// remaps it or makes a product from it meanwhile. A SKU back to the one it
// had, or one that names its product after all, ends the wait by itself.

type Channel = (typeof stores.$inferSelect)["channel"];

export type SkuChange = {
	listingId: number;
	store: string;
	channel: Channel;
	title: string;
	// The SKU it had while matched (null when it had none), and the one the
	// channel reports now.
	from: string | null;
	to: string;
	since: Date;
	product: {
		id: number;
		sku: string;
		name: string;
		variantName: string | null;
		imageUrl: string | null;
	};
	// Another product the new SKU already names: the likely answer is to move
	// the listing there.
	owner: {
		sku: string;
		name: string;
		variantName: string | null;
		archived: boolean;
	} | null;
};

const pending = isNotNull(listings.skuChangedAt);

// Another product than the listing's that its SKU names, as a SKU or alias,
// in any capitals; a carried one before an archived one.
const ownerId = sql<number | null>`(select op.id from ${products} op
	where op.id <> ${listings.productId}
		and (lower(op.sku) = lower(btrim(${listings.externalSku}))
			or exists (select 1 from ${productAliases} oa where oa.product_id = op.id and lower(oa.alias) = lower(btrim(${listings.externalSku}))))
	order by op.archived_at nulls first, op.id limit 1)`;

// Every SKU change waiting for a decision, oldest first.
export async function listSkuChanges(db: Db): Promise<SkuChange[]> {
	const rows = await db
		.select({
			listingId: listings.id,
			store: stores.name,
			channel: stores.channel,
			title: listings.title,
			from: listings.skuChangedFrom,
			to: listings.externalSku,
			since: listings.skuChangedAt,
			productId: products.id,
			sku: products.sku,
			name: products.name,
			variantName: products.variantName,
			imageUrl: products.imageUrl,
			ownerId,
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.innerJoin(products, eq(products.id, listings.productId))
		.where(pending)
		.orderBy(listings.skuChangedAt, listings.id);
	const ownerIds = [
		...new Set(rows.flatMap((r) => (r.ownerId === null ? [] : [r.ownerId]))),
	];
	const owners = new Map(
		(ownerIds.length === 0
			? []
			: await db
					.select({
						id: products.id,
						sku: products.sku,
						name: products.name,
						variantName: products.variantName,
						archivedAt: products.archivedAt,
					})
					.from(products)
					.where(inArray(products.id, ownerIds))
		).map((o) => [o.id, o]),
	);
	return rows.flatMap((r) => {
		// Never null while pending: the checks on listings hold it.
		if (r.since === null || r.to === null) return [];
		const owner = r.ownerId === null ? undefined : owners.get(r.ownerId);
		return [
			{
				listingId: r.listingId,
				store: r.store,
				channel: r.channel,
				title: cleanTitle(r.title),
				from: r.from,
				to: r.to.trim(),
				since: r.since,
				product: {
					id: r.productId,
					sku: r.sku,
					name: r.name,
					variantName: r.variantName,
					imageUrl: r.imageUrl,
				},
				owner: owner
					? {
							sku: owner.sku,
							name: owner.name,
							variantName: owner.variantName,
							archived: owner.archivedAt !== null,
						}
					: null,
			},
		];
	});
}

export async function countSkuChanges(db: Db) {
	const [{ n }] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(listings)
		.where(pending);
	return n;
}

// What a product split off a listing takes from the product it sold. Never
// its image (the next sync gives it the listing's own photo) or barcode,
// which scans as exactly one product.
export const SPLIT_COPIES = [
	"catalog",
	"group",
	"cost",
	"suppliers",
	"size",
] as const;
export type SplitCopy = (typeof SPLIT_COPIES)[number];

export type SkuDecision =
	// The product it sells takes the new SKU; the old one stays an alias.
	| { action: "rename" }
	// It sells another product, e.g. the one the new SKU already names.
	| { action: "move"; sku: string }
	// It sells something new: a product with the new SKU.
	| { action: "split"; name?: string; copy: SplitCopy[] }
	// The same product: the new SKU becomes an alias of it.
	| { action: "keep" };

export type SkuChangeSettled = {
	listingId: number;
	title: string;
	from: string | null;
	to: string;
	since: Date;
	// The product it sold while the change waited.
	productId: number;
	productSku: string;
	outcome:
		| { action: "rename"; rename: SkuRename }
		| { action: "move"; productId: number; sku: string }
		| { action: "split"; productId: number; sku: string; copied: SplitCopy[] }
		// settled: every listing the new alias settled, this one too, put
		// back on undo.
		| { action: "keep"; alias: string; settled: SettledSkuWait[] };
};

// The listing, locked, with its SKU change; refused when none is waiting or
// its SKU is no longer `to`, so a decision is never applied to a SKU nobody
// saw.
async function waitingListing(tx: Db, listingId: number, to: string) {
	const [locked] = await lockListings(tx, [listingId]);
	const [row] = await tx
		.select({
			since: listings.skuChangedAt,
			from: listings.skuChangedFrom,
		})
		.from(listings)
		.where(eq(listings.id, listingId));
	if (!row.since || locked.productId === null || locked.sku === null)
		throw new LedgerError(`${locked.title} has no SKU change waiting`);
	const now = locked.externalSku?.trim() ?? "";
	if (now.toLowerCase() !== to.trim().toLowerCase())
		throw new LedgerError(
			`${locked.title}'s SKU is ${now || "gone"} now, not ${to.trim()}; look again`,
		);
	return {
		locked,
		listing: {
			id: locked.id,
			title: cleanTitle(locked.title),
			productId: locked.productId,
			productSku: locked.sku,
			from: row.from,
			to: now,
			since: row.since,
		},
	};
}

// Settles one listing's SKU change, all or none. `to` is the new SKU as the
// decider saw it. Past orders keep the product and stock they took.
export async function resolveSkuChange(
	db: Db,
	listingId: number,
	to: string,
	decision: SkuDecision,
): Promise<SkuChangeSettled> {
	return db.transaction(async (tx) => {
		const { locked, listing } = await waitingListing(tx, listingId, to);
		const outcome = await decide(tx, locked, listing, decision);
		const [after] = await tx
			.select({ since: listings.skuChangedAt })
			.from(listings)
			.where(eq(listings.id, listingId));
		if (after.since !== null)
			throw new LedgerError(
				`${listing.title}'s SKU change is still open; nothing changed`,
			);
		const { id, ...rest } = listing;
		return { listingId: id, ...rest, outcome };
	});
}

async function decide(
	tx: Db,
	locked: LockedListing,
	listing: Awaited<ReturnType<typeof waitingListing>>["listing"],
	decision: SkuDecision,
): Promise<SkuChangeSettled["outcome"]> {
	const { to, productId, productSku, title } = listing;
	switch (decision.action) {
		case "rename": {
			const holder = await skuHolder(tx, to, productId);
			if (holder)
				throw new LedgerError(
					`${heldBy(holder, to)}; move the listing to ${holder.kind === "alias" ? holder.of : holder.sku} instead`,
				);
			const rename = await renameProductSku(tx, productId, to);
			return { action: "rename", rename };
		}
		case "move": {
			const [target] = await tx
				.select({ id: products.id, sku: products.sku })
				.from(products)
				.where(eq(products.sku, decision.sku.trim()));
			if (!target) throw new LedgerError(`No product with SKU ${decision.sku}`);
			if (target.id === productId)
				throw new LedgerError(
					`${title} already sells ${target.sku}; keep it instead`,
				);
			await mapListings(tx, [locked], target.id);
			return { action: "move", productId: target.id, sku: target.sku };
		}
		case "split": {
			const made = await createProductNamed(tx, {
				sku: to,
				name: decision.name?.trim() || title,
			});
			const copied = await copyFrom(tx, productId, made.id, decision.copy);
			await mapListings(tx, [locked], made.id);
			return { action: "split", productId: made.id, sku: made.sku, copied };
		}
		case "keep": {
			// Held until commit, so a rename or another keep of it, in any
			// capitals, waits and then finds it taken.
			await lockSku(tx, to);
			const holder = await skuHolder(tx, to, productId);
			if (holder)
				throw new LedgerError(
					`${heldBy(holder, to)}, so it can't also mean ${productSku}; move the listing there instead`,
				);
			await tx.insert(productAliases).values({ alias: to, productId });
			const settled = await settleSkuWaits(tx, [productId]);
			return { action: "keep", alias: to, settled };
		}
	}
}

// Fills a new product in from the one it was split from. Returns what it
// took: only what the source has.
async function copyFrom(
	tx: Db,
	sourceId: number,
	productId: number,
	copy: SplitCopy[],
): Promise<SplitCopy[]> {
	const want = new Set(copy);
	const [source] = await tx
		.select()
		.from(products)
		.where(eq(products.id, sourceId));
	const copied: SplitCopy[] = [];
	const set: Partial<typeof products.$inferInsert> = {};
	if (want.has("catalog") && source.catalogId !== null) {
		set.catalogId = source.catalogId;
		copied.push("catalog");
	}
	// A group, not the source's variant name: that names the source.
	if (want.has("group") && source.groupId !== null) {
		set.groupId = source.groupId;
		copied.push("group");
	}
	if (
		want.has("size") &&
		[source.weightGrams, source.lengthMm, source.widthMm, source.heightMm].some(
			(v) => v !== null,
		)
	) {
		set.weightGrams = source.weightGrams;
		set.lengthMm = source.lengthMm;
		set.widthMm = source.widthMm;
		set.heightMm = source.heightMm;
		copied.push("size");
	}
	if (Object.keys(set).length > 0)
		await tx.update(products).set(set).where(eq(products.id, productId));
	if (want.has("cost") && source.unitCost !== null) {
		await setCost(tx, {
			productId,
			cost: source.unitCost,
			note: `From ${source.sku}`,
		});
		copied.push("cost");
	}
	if (want.has("suppliers")) {
		// Their terms, not their part number, which names the source.
		const terms = await tx
			.select()
			.from(productSuppliers)
			.where(eq(productSuppliers.productId, sourceId));
		if (terms.length > 0) {
			await tx
				.insert(productSuppliers)
				.values(terms.map((t) => ({ ...t, productId, supplierSku: null })));
			copied.push("suppliers");
		}
	}
	return SPLIT_COPIES.filter((c) => copied.includes(c));
}

export type SkuChangeReopened = {
	listingId: number;
	// A product split off for it that couldn't be deleted (it has history
	// since) and was archived instead, or kept when it can't be archived.
	splitProduct?: { sku: string; now: "deleted" | "archived" | "kept" };
};

// Undoes a decision: the listing sells the product it did, and its SKU
// change waits again, as before, with any other listing's a rename or keep
// settled. A product split off for it is deleted, or
// archived once it has history. Refused when the listing's SKU or product
// has changed since.
export async function reopenSkuChange(
	db: Db,
	settled: SkuChangeSettled,
): Promise<SkuChangeReopened> {
	return db.transaction(async (tx) => {
		const [locked] = await lockListings(tx, [settled.listingId]);
		const [row] = await tx
			.select({ since: listings.skuChangedAt })
			.from(listings)
			.where(eq(listings.id, settled.listingId));
		if (row.since !== null)
			throw new LedgerError(`${settled.title}'s SKU change is already waiting`);
		const now = locked.externalSku?.trim() ?? "";
		if (now.toLowerCase() !== settled.to.toLowerCase())
			throw new LedgerError(
				`${settled.title}'s SKU is ${now || "gone"} now, so its change isn't put back`,
			);
		const { outcome } = settled;
		const sells =
			outcome.action === "move" || outcome.action === "split"
				? outcome.productId
				: settled.productId;
		if (locked.productId !== sells)
			throw new LedgerError(
				`${settled.title} sells ${locked.sku ?? "nothing"} now, so it isn't moved back`,
			);

		let splitProduct: SkuChangeReopened["splitProduct"];
		switch (outcome.action) {
			case "rename":
				await undoSkuRename(tx, outcome.rename);
				break;
			case "keep":
				await tx
					.delete(productAliases)
					.where(
						and(
							eq(productAliases.alias, outcome.alias),
							eq(productAliases.productId, settled.productId),
						),
					);
				// Its other listings the alias settled wait again too.
				await reopenSkuWaits(tx, settled.productId, outcome.settled);
				break;
			case "move":
				await mapListings(tx, [locked], settled.productId);
				break;
			case "split":
				await mapListings(tx, [locked], settled.productId);
				splitProduct = {
					sku: outcome.sku,
					now: await dropSplit(tx, outcome.sku),
				};
				break;
		}

		const [names] = await tx
			.select({ yes: namesProduct(listings.externalSku, listings.productId) })
			.from(listings)
			.where(eq(listings.id, settled.listingId));
		if (names.yes)
			throw new LedgerError(
				`${now} names ${settled.productSku} now, so there's no change to wait on`,
			);
		await tx
			.update(listings)
			.set({ skuChangedAt: settled.since, skuChangedFrom: settled.from })
			.where(eq(listings.id, settled.listingId));
		return { listingId: settled.listingId, splitProduct };
	});
}

// Deletes a product split off by mistake, or archives it once it has
// history (a sale, a count, a cost set when it was made). Each try is its own
// savepoint, so a refusal leaves the rest of the undo standing.
async function dropSplit(tx: Db, sku: string) {
	try {
		await deleteProduct(tx, sku);
		return "deleted" as const;
	} catch {
		try {
			await archiveProduct(tx, sku);
			return "archived" as const;
		} catch {
			return "kept" as const;
		}
	}
}
