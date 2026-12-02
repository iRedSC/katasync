import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import { sql } from "drizzle-orm";
import { getDb } from "#/db/client";
import { locations, productGroups, products, stores } from "#/db/schema";
import { setPosLocation } from "#/inventory/locations";
import { carried } from "#/products/archive";
import { isPart } from "#/products/parts";

export const listProductIndex = createServerFn({ method: "GET" }).handler(
	async () =>
		getDb()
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
			})
			.from(products)
			.where(carried)
			.orderBy(products.sku),
);

// Every variant group with how many products it has, for picking one.
export const listVariantGroups = createServerFn({ method: "GET" }).handler(
	async () =>
		getDb()
			.select({
				id: productGroups.id,
				name: productGroups.name,
				members: sql<number>`count(${products.id})::int`,
			})
			.from(productGroups)
			.innerJoin(products, sql`${products.groupId} = ${productGroups.id}`)
			.groupBy(productGroups.id)
			.orderBy(productGroups.name),
);

export const listLocations = createServerFn({ method: "GET" }).handler(
	async () => getDb().select().from(locations).orderBy(locations.name),
);

// Where Shopify POS sales take stock from, from the next sale on.
export const savePosLocation = createServerFn({ method: "POST" })
	.validator(type({ id: "number.integer > 0" }))
	.handler(async ({ data }) => setPosLocation(getDb(), data.id));

export const listStores = createServerFn({ method: "GET" }).handler(async () =>
	getDb().select().from(stores).orderBy(stores.name),
);
