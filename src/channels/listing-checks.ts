import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	listingCheckReviews,
	listings,
	productAliases,
	products,
	stores,
} from "#/db/schema";
import { LedgerError } from "#/inventory/ledger";

// Matched listings that look like they sell something else than their
// product: a SKU that isn't the product's (or one of its aliases), or a
// title sharing too little with the product's name and its primary-store
// listing's title. Someone can mark a flag right; it stays quiet until the
// listing's SKU, title or product changes.

export type ListingCheck = "sku" | "title";

export type Disagreement =
	| { check: "sku"; listingSku: string; productSku: string }
	| {
			check: "title";
			// Share of the shorter title's words the two have in common, 0 to 1,
			// against whichever of the product's name and primary listing's
			// title it shares most with.
			score: number;
			// Model numbers (words with letters and digits) the title names
			// that the product doesn't, when that's what flagged it.
			models?: { listing: string[]; product: string[] };
	  };

export type FlaggedListing = {
	listingId: number;
	store: string;
	channel: string;
	externalId: string;
	externalSku: string | null;
	title: string;
	product: { id: number; sku: string; name: string };
	disagreements: Disagreement[];
};

// Below this a title shares too few words to be the same thing.
export const TITLE_FLOOR = 0.25;

// Words that say nothing about which product it is.
const FILLER = new Set([
	"a",
	"an",
	"and",
	"the",
	"for",
	"with",
	"of",
	"in",
	"on",
	"to",
	"by",
	"or",
	"new",
	"default",
	"title",
]);

export function titleWords(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter((w) => w.length > 1 && !FILLER.has(w)),
	);
}

// A word naming a model: letters and digits together, like h9300 or 12v.
const isModel = (w: string) => /[a-z]/.test(w) && /\d/.test(w) && w.length >= 4;

// Overlap coefficient: words in common over the smaller set's size. Null
// when either has no words to compare.
export function titleOverlap(a: string, b: string): number | null {
	const x = titleWords(a);
	const y = titleWords(b);
	if (x.size === 0 || y.size === 0) return null;
	let shared = 0;
	for (const w of x) if (y.has(w)) shared++;
	return shared / Math.min(x.size, y.size);
}

// Whether `title` reads like the product named by `references` (its name,
// SKU and primary listing's title). Flags a low overlap, or a title naming
// model numbers the product never does while the product names its own.
export function compareTitle(
	title: string,
	references: string[],
): Extract<Disagreement, { check: "title" }> | null {
	const scores = references
		.map((r) => titleOverlap(title, r))
		.filter((s) => s !== null);
	if (scores.length === 0) return null;
	const score = Math.round(Math.max(...scores) * 100) / 100;
	const own = [...titleWords(title)].filter(isModel);
	const theirs = new Set(
		references.flatMap((r) => [...titleWords(r)].filter(isModel)),
	);
	const strangers = own.filter((m) => !theirs.has(m));
	if (theirs.size > 0 && own.length > 0 && strangers.length === own.length)
		return {
			check: "title",
			score,
			models: { listing: strangers, product: [...theirs] },
		};
	return score < TITLE_FLOOR ? { check: "title", score } : null;
}

const sameSku = (a: string, b: string) =>
	a.trim().toLowerCase() === b.trim().toLowerCase();

// Live listings matched to a product still on sale, with what's off about
// each. Ones marked right since they last changed are left out. With
// productId, only that product's.
export async function listingDisagreements(
	db: Db,
	{ productId }: { productId?: number } = {},
): Promise<FlaggedListing[]> {
	const primaryTitle = sql<string | null>`(select p.title from ${listings} p
		join ${stores} ps on ps.id = p.store_id and ps."primary"
		where p.product_id = ${listings.productId} and p.id <> ${listings.id}
			and p.gone_at is null
		order by p.id limit 1)`;
	const rows = await db
		.select({
			listingId: listings.id,
			store: stores.name,
			channel: stores.channel,
			externalId: listings.externalId,
			externalSku: listings.externalSku,
			title: listings.title,
			productId: products.id,
			productSku: products.sku,
			productName: products.name,
			primaryTitle,
			aliases: sql<
				string[]
			>`coalesce((select array_agg(a.alias) from ${productAliases} a where a.product_id = ${products.id}), '{}')`,
		})
		.from(listings)
		.innerJoin(stores, eq(stores.id, listings.storeId))
		.innerJoin(products, eq(products.id, listings.productId))
		.where(
			and(
				isNull(listings.goneAt),
				isNull(products.archivedAt),
				productId === undefined ? undefined : eq(products.id, productId),
			),
		)
		.orderBy(products.sku, stores.name, listings.id);
	if (rows.length === 0) return [];
	const reviews = await db
		.select()
		.from(listingCheckReviews)
		.where(
			inArray(
				listingCheckReviews.listingId,
				rows.map((r) => r.listingId),
			),
		);
	const reviewed = (r: (typeof rows)[number], check: ListingCheck) =>
		reviews.some(
			(v) =>
				v.listingId === r.listingId &&
				v.check === check &&
				v.productId === r.productId &&
				v.externalSku === r.externalSku &&
				v.title === r.title,
		);

	const flagged: FlaggedListing[] = [];
	for (const r of rows) {
		const disagreements: Disagreement[] = [];
		const sku = r.externalSku?.trim();
		// No SKU is a custom item, matched by hand on purpose.
		if (
			sku &&
			!sameSku(sku, r.productSku) &&
			!r.aliases.some((a) => sameSku(a, sku)) &&
			!reviewed(r, "sku")
		)
			disagreements.push({
				check: "sku",
				listingSku: sku,
				productSku: r.productSku,
			});
		const title = compareTitle(r.title, [
			`${r.productName} ${r.productSku}`,
			...(r.primaryTitle ? [r.primaryTitle] : []),
		]);
		if (title && !reviewed(r, "title")) disagreements.push(title);
		if (disagreements.length > 0)
			flagged.push({
				listingId: r.listingId,
				store: r.store,
				channel: r.channel,
				externalId: r.externalId,
				externalSku: r.externalSku,
				title: r.title,
				product: { id: r.productId, sku: r.productSku, name: r.productName },
				disagreements,
			});
	}
	return flagged;
}

// Everything listingDisagreements reads, hashed in the database: one scan,
// no rows sent back. Any change to a matched listing, a product, an alias,
// a mark, or which store is primary changes it.
async function disagreementInputs(db: Db): Promise<string> {
	const { rows } = (await db.execute(sql`select md5(concat(
		(select string_agg((l.id, l.store_id, l.product_id, l.external_sku, l.title, l.gone_at)::text, ';' order by l.id)
			from ${listings} l where l.product_id is not null), '|',
		(select string_agg((p.id, p.sku, p.name, p.archived_at)::text, ';' order by p.id)
			from ${products} p), '|',
		(select string_agg((a.product_id, a.alias)::text, ';' order by a.product_id, a.alias)
			from ${productAliases} a), '|',
		(select string_agg((r.listing_id, r."check", r.product_id, r.external_sku, r.title)::text, ';' order by r.listing_id, r."check")
			from ${listingCheckReviews} r), '|',
		(select string_agg(s.id::text, ',' order by s.id) from ${stores} s where s."primary")
	)) as inputs`)) as unknown as { rows: { inputs: string }[] };
	return rows[0].inputs;
}

// The flagged listings as of the inputs they were worked out from. Working
// them out reads every matched listing and compares titles here, too much
// for every page; the hash is cheap and never lets a stale answer through.
let flaggedMemo: { inputs: string; ids: number[] } | null = null;

export async function flaggedListingIds(db: Db): Promise<number[]> {
	const inputs = await disagreementInputs(db);
	if (flaggedMemo?.inputs !== inputs)
		flaggedMemo = {
			inputs,
			ids: (await listingDisagreements(db)).map((f) => f.listingId),
		};
	return flaggedMemo.ids;
}

// Listings a person should look at: SKU changes waiting for a decision and
// listings that disagree with their product, each listing once.
export async function countListingsToFix(db: Db): Promise<number> {
	const [flagged, changed] = await Promise.all([
		flaggedListingIds(db),
		db
			.select({ id: listings.id })
			.from(listings)
			.where(isNotNull(listings.skuChangedAt)),
	]);
	return new Set([...flagged, ...changed.map((c) => c.id)]).size;
}

// Marks listings' flags right as they are now, or (right false) takes the
// mark back so they show again. All or none; only matched listings.
export async function reviewListingChecks(
	db: Db,
	marks: { listingId: number; check: ListingCheck }[],
	right = true,
) {
	if (marks.length === 0) throw new LedgerError("No listings given");
	return db.transaction(async (tx) => {
		const ids = [...new Set(marks.map((m) => m.listingId))];
		const found = await tx
			.select({
				id: listings.id,
				productId: listings.productId,
				externalSku: listings.externalSku,
				title: listings.title,
			})
			.from(listings)
			.where(and(inArray(listings.id, ids), isNotNull(listings.productId)))
			.for("update");
		const missing = ids.filter((id) => !found.some((f) => f.id === id));
		if (missing.length > 0)
			throw new LedgerError(
				`Not a listing matched to a product: ${missing.join(", ")}`,
			);
		for (const m of marks) {
			const where = and(
				eq(listingCheckReviews.listingId, m.listingId),
				eq(listingCheckReviews.check, m.check),
			);
			if (!right) {
				await tx.delete(listingCheckReviews).where(where);
				continue;
			}
			const l = found.find((f) => f.id === m.listingId);
			if (!l?.productId) continue;
			const seen = {
				productId: l.productId,
				externalSku: l.externalSku,
				title: l.title,
				reviewedAt: sql`now()`,
			};
			await tx
				.insert(listingCheckReviews)
				.values({ listingId: l.id, check: m.check, ...seen })
				.onConflictDoUpdate({
					target: [listingCheckReviews.listingId, listingCheckReviews.check],
					set: seen,
				});
		}
		return marks;
	});
}
