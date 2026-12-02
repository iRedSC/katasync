import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { settleNamedSkuChanges } from "#/channels/listing-sku";
import type { Db } from "#/db/client";
import { productAliases, products } from "#/db/schema";
import { ProductError } from "./details";
import { mergedAway } from "./merged";

// A product's SKU and the other SKUs that mean it. Every product's history
// (sales, stock, POs, supplier terms, listings) hangs off its id, so a SKU
// can change; what has to stay true is that each SKU, in any capitals, names
// at most one product, as a SKU or as an alias.

export type SkuHolder =
	| { kind: "product"; sku: string; archived: boolean }
	| { kind: "alias"; alias: string; of: string };

// What already answers to a SKU, in any capitals: a product, archived or
// not, or another product's alias. Null when it's free. The product
// `except` (one being renamed) doesn't count, nor its own aliases.
export async function skuHolder(
	tx: Db,
	sku: string,
	except?: number,
): Promise<SkuHolder | null> {
	const key = sku.trim().toLowerCase();
	const [product] = await tx
		.select({ sku: products.sku, archivedAt: products.archivedAt })
		.from(products)
		.where(
			and(
				sql`lower(${products.sku}) = ${key}`,
				except === undefined ? undefined : ne(products.id, except),
			),
		)
		.limit(1);
	if (product)
		return {
			kind: "product",
			sku: product.sku,
			archived: product.archivedAt !== null,
		};
	const [alias] = await tx
		.select({ alias: productAliases.alias, of: products.sku })
		.from(productAliases)
		.innerJoin(products, eq(products.id, productAliases.productId))
		.where(
			and(
				sql`lower(${productAliases.alias}) = ${key}`,
				except === undefined ? undefined : ne(products.id, except),
			),
		)
		.limit(1);
	return alias ? { kind: "alias", ...alias } : null;
}

// Holds a SKU, in any capitals, until the transaction ends, so two renames
// or creations can't both find it free.
export const lockSku = (tx: Db, sku: string) =>
	tx.execute(
		sql`select pg_advisory_xact_lock(hashtext(${`sku:${sku.trim().toLowerCase()}`}))`,
	);

export type SkuRename = {
	productId: number;
	sku: string;
	was: string;
	// The old SKU, kept as an alias so orders, listings, and imports using it
	// still find the product. Null when only its capitals changed, which
	// everything matches anyway.
	aliasAdded: string | null;
	// Its own aliases the new SKU replaced.
	aliasesDropped: string[];
};

// Gives a product a new SKU, keeping everything else. Refused when the SKU
// is another product's, in any capitals and archived or not, or another
// product's alias. Its listings whose channel SKU now names it stop waiting
// on a SKU decision. Channels keep their own SKUs; nothing is pushed.
export async function renameProductSku(
	db: Db,
	productId: number,
	newSku: string,
): Promise<SkuRename> {
	const sku = newSku.trim();
	if (!sku) throw new ProductError("A product needs a SKU");
	return db.transaction(async (tx) => {
		const [product] = await tx
			.select({
				id: products.id,
				sku: products.sku,
				mergedIntoId: products.mergedIntoId,
			})
			.from(products)
			.where(eq(products.id, productId))
			.for("update");
		if (!product) throw new ProductError("No such product");
		// Its old SKU would become an alias for a product that's only a record.
		const merged = await mergedAway(tx, product);
		if (merged)
			throw new ProductError(`${merged.said}; rename ${merged.into} instead`);
		const was = product.sku;
		if (was === sku)
			return { productId, sku, was, aliasAdded: null, aliasesDropped: [] };
		await lockSku(tx, sku);
		const holder = await skuHolder(tx, sku, productId);
		if (holder) throw new ProductError(heldBy(holder, sku));

		const dropped = await tx
			.delete(productAliases)
			.where(
				and(
					eq(productAliases.productId, productId),
					sql`lower(${productAliases.alias}) = ${sku.toLowerCase()}`,
				),
			)
			.returning({ alias: productAliases.alias });
		await tx.update(products).set({ sku }).where(eq(products.id, productId));
		let aliasAdded: string | null = null;
		if (was.toLowerCase() !== sku.toLowerCase()) {
			const [kept] = await tx
				.insert(productAliases)
				.values({ alias: was, productId })
				.onConflictDoNothing()
				.returning({ alias: productAliases.alias });
			aliasAdded = kept?.alias ?? null;
		}
		await settleNamedSkuChanges(tx, [productId]);
		return {
			productId,
			sku,
			was,
			aliasAdded,
			aliasesDropped: dropped.map((d) => d.alias),
		};
	});
}

// Why a SKU can't be given to a product, in words.
export function heldBy(holder: SkuHolder, sku: string) {
	if (holder.kind === "alias") return `${sku} is another SKU of ${holder.of}`;
	return holder.archived
		? `${holder.sku} is archived but still has that SKU; rename it first, or pick another`
		: `${holder.sku} already exists`;
}

// Puts a rename back exactly: the old SKU, and the aliases as they were.
// Refused once the product has another SKU since.
export async function undoSkuRename(db: Db, rename: SkuRename) {
	return db.transaction(async (tx) => {
		const [product] = await tx
			.select({ sku: products.sku })
			.from(products)
			.where(eq(products.id, rename.productId))
			.for("update");
		if (!product) throw new ProductError("No such product");
		if (product.sku !== rename.sku)
			throw new ProductError(
				`It's ${product.sku} now, so ${rename.was} isn't put back`,
			);
		const back = await renameProductSku(tx, rename.productId, rename.was);
		// Renaming back keeps the undone SKU as an alias, as any rename does;
		// it wasn't one before unless the rename had dropped it.
		const stray = [back.aliasAdded ?? ""].filter(
			(a) => a && !rename.aliasesDropped.includes(a),
		);
		if (stray.length > 0)
			await tx
				.delete(productAliases)
				.where(
					and(
						eq(productAliases.productId, rename.productId),
						inArray(productAliases.alias, stray),
					),
				);
		const restore = [
			...rename.aliasesDropped,
			...back.aliasesDropped.filter((a) => a !== rename.aliasAdded),
		];
		if (restore.length > 0)
			await tx
				.insert(productAliases)
				.values(
					restore.map((alias) => ({ alias, productId: rename.productId })),
				)
				.onConflictDoNothing();
		return { productId: rename.productId, sku: rename.was };
	});
}
