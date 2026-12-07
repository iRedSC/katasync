import { sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { productAliases, products } from "#/db/schema";
import { carried } from "./archive";
import { isPart } from "./parts";

// Every carried product, for the pickers and the command palette
// (src/lib/product-index.ts). codes are the other SKUs it's typed as: its
// aliases, e.g. its SKU before a rename.
export async function productIndex(db: Db) {
	return db
		.select({
			id: products.id,
			sku: products.sku,
			name: products.name,
			kind: products.kind,
			variantName: products.variantName,
			imageUrl: products.imageUrl,
			part: isPart,
			// A tool set's boxed sets (src/inventory/whole-sets.ts): found by
			// search, never offered as a match or a part.
			wholeSet: sql<boolean>`${products.wholeSetOfId} is not null`,
			codes: sql<
				string[]
			>`coalesce((select array_agg(${productAliases.alias} order by ${productAliases.alias}) from ${productAliases} where ${productAliases.productId} = ${products.id}), '{}')`,
		})
		.from(products)
		.where(carried)
		.orderBy(products.sku);
}
