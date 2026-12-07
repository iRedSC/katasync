import { eq } from "drizzle-orm";
import type { Db } from "#/db/client";
import { catalogs, productAliases, productGroups, products } from "#/db/schema";
import { lockSku, skuHolder } from "../sku";
import type { Product } from "./checks";
import { inserted, type Journal } from "./journal";
import type { MergeSummary, ProductFields } from "./types";

// The two products themselves. The target keeps everything it has and takes
// what it's missing from the source (a catalog, barcode, weight, a place in
// a variant group). The source leaves its group, is archived, points at the
// target, and gives up its SKU, which becomes the target's alias so old
// orders, imports, and listings with it find the target.

const blanks = [
	["catalogId", "catalog"],
	["imageUrl", "image"],
	["category", "category"],
	["weightGrams", "weight (g)"],
	["lengthMm", "length (mm)"],
	["widthMm", "width (mm)"],
	["heightMm", "height (mm)"],
	["closeAt", "shows 0 at"],
] as const;

// A merged product's SKU, freed for the alias. Unique by the merge's id.
export const mergedSku = (sku: string, mergeId: number) =>
	`${sku} (merged #${mergeId})`;

export async function settleProducts(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
	mergeId: number,
): Promise<MergeSummary["filled"]> {
	const fill: ProductFields = {};
	const filled: MergeSummary["filled"] = [];
	for (const [field, label] of blanks) {
		const value = source[field];
		if (target[field] !== null || value === null) continue;
		// A photo someone took off by hand stays off.
		if (field === "imageUrl" && target.imageByHand) continue;
		Object.assign(fill, { [field]: value });
		filled.push({
			field: label,
			value:
				field === "catalogId"
					? await nameOf(tx, "catalog", value as number)
					: String(value),
		});
	}
	// A photo chosen by hand stays one on the target, so syncs leave it.
	if (fill.imageUrl !== undefined && source.imageByHand !== target.imageByHand)
		fill.imageByHand = source.imageByHand;
	if (target.minStock === null && source.minStock !== null) {
		fill.minStock = source.minStock;
		fill.maxStock = source.maxStock;
		filled.push({
			field: "stock range",
			value: `${source.minStock} to ${source.maxStock}`,
		});
	}
	if (target.groupId === null && source.groupId !== null) {
		fill.groupId = source.groupId;
		fill.variantName = source.variantName;
		filled.push({
			field: "variant group",
			value: await nameOf(tx, "group", source.groupId),
		});
	}
	for (const flag of ["aerosol", "insureWhenShipped"] as const)
		if (source[flag] && !target[flag]) {
			fill[flag] = true;
			filled.push({
				field: flag === "aerosol" ? "aerosol" : "always insured",
				value: "yes",
			});
		}
	const takesBarcode = target.barcode === null && source.barcode !== null;
	if (takesBarcode) {
		fill.barcode = source.barcode;
		filled.push({ field: "barcode", value: source.barcode ?? "" });
	} else if (source.barcode !== null && source.barcode !== target.barcode)
		j.conflicts.push(
			`Barcode: kept ${target.sku}'s ${target.barcode}; ${source.barcode} stays on ${source.sku}`,
		);

	// The source first, so its barcode is free before the target takes it.
	await change(tx, j, source, {
		sku: mergedSku(source.sku, mergeId),
		archivedAt: (source.archivedAt ?? new Date()).toISOString(),
		mergedIntoId: target.id,
		groupId: null,
		variantName: null,
		...(takesBarcode ? { barcode: null } : {}),
	});
	await change(tx, j, target, fill);

	// Its SKU, now free, unless something else answers to it in any capitals
	// (one SKU names one product): the target already, or another product.
	await lockSku(tx, source.sku);
	const holder = await skuHolder(tx, source.sku);
	if (!holder) {
		const [made] = await tx
			.insert(productAliases)
			.values({ alias: source.sku, productId: target.id })
			.returning({ alias: productAliases.alias });
		inserted(j, "product_aliases.product_id", [[made.alias]]);
	} else if (holder.kind === "alias" && holder.of !== target.sku)
		j.conflicts.push(
			`${source.sku} is already another product's alias, so it doesn't become ${target.sku}'s`,
		);
	else if (holder.kind === "product" && holder.sku !== target.sku)
		j.conflicts.push(
			`${holder.sku} has that SKU in other capitals, so ${source.sku} doesn't become ${target.sku}'s alias`,
		);
	return filled;
}

async function nameOf(tx: Db, of: "catalog" | "group", id: number) {
	const table = of === "catalog" ? catalogs : productGroups;
	const [row] = await tx
		.select({ name: table.name })
		.from(table)
		.where(eq(table.id, id));
	return row?.name ?? String(id);
}

// The journal keeps dates as text; the row wants them as dates.
export const asRow = (fields: ProductFields) => {
	const { archivedAt, ...rest } = fields;
	return {
		...rest,
		...(archivedAt === undefined
			? {}
			: { archivedAt: archivedAt === null ? null : new Date(archivedAt) }),
	};
};

// The fields as the product has them now, in the journal's form.
export const fieldsOf = (product: Product, fields: (keyof ProductFields)[]) =>
	Object.fromEntries(
		fields.map((f) => {
			const value = product[f];
			return [f, value instanceof Date ? value.toISOString() : value];
		}),
	) as ProductFields;

async function change(
	tx: Db,
	j: Journal,
	product: Product,
	after: ProductFields,
) {
	const fields = Object.keys(after) as (keyof ProductFields)[];
	if (fields.length === 0) return;
	const before = fieldsOf(product, fields);
	await tx
		.update(products)
		.set(asRow(after))
		.where(eq(products.id, product.id));
	j.steps.push({ kind: "product", productId: product.id, before, after });
}
