import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { listingDisagreements } from "#/channels/listing-checks";
import { listingSold } from "#/channels/listing-edits";
import { sellerListingUrl } from "#/channels/listing-urls";
import { getDb } from "#/db/client";
import {
	costEntries,
	listings,
	locations,
	movements,
	productAliases,
	productComponents,
	productGroups,
	productMerges,
	products,
	shelfTargets,
	stockLevels,
	stores,
} from "#/db/schema";
import { recentAbcClasses } from "#/inventory/abc";
import { getAvailability } from "#/inventory/availability";
import { isOurs } from "#/inventory/locations";
import { onlineStock } from "#/inventory/online-stock";
import { wholeSetOf } from "#/inventory/whole-sets";
import { productHistory } from "#/products/archive";
import { skuKey } from "#/products/sku";
import { membershipOf } from "#/purchasing/reorder";

// The product's ID, from its SKU. The product page loads everything else by ID,
// so supplier and range can load alongside the detail rather than after it.
export const getProductId = createServerFn({ method: "GET" })
	.validator(type({ sku: "string > 0" }))
	.handler(async ({ data }) => {
		const [product] = await getDb()
			.select({ id: products.id })
			.from(products)
			.where(eq(products.sku, data.sku));
		if (product) return product.id;
		// A link from before a rename still opens the product.
		const [renamed] = await getDb()
			.select({ id: productAliases.productId })
			.from(productAliases)
			.where(sql`lower(btrim(${productAliases.alias})) = ${skuKey(data.sku)}`);
		if (!renamed) throw new Error(`No product ${data.sku}`);
		return renamed.id;
	});

export const getProductDetail = createServerFn({ method: "GET" })
	.validator(type({ productId: "number.integer > 0" }))
	.handler(async ({ data }) => {
		const db = getDb();
		const [product] = await db
			.select()
			.from(products)
			.where(eq(products.id, data.productId));
		if (!product) throw new Error(`No product ${data.productId}`);

		// Everything below depends only on the product, so it runs at once:
		// one round trip of waiting instead of a dozen in a row.
		// Warehouse first, so it's the one picked unless someone picks another.
		const ours = db
			.select({ id: locations.id, name: locations.name, kind: locations.kind })
			.from(locations)
			.where(isOurs)
			.orderBy(locations.kind, locations.name);
		// What moved its average cost lately, newest first.
		const costHistory = db
			.select({
				id: costEntries.id,
				kind: costEntries.kind,
				units: costEntries.units,
				value: costEntries.value,
				avgBefore: costEntries.avgBefore,
				avgAfter: costEntries.avgAfter,
				soldValue: costEntries.soldValue,
				note: costEntries.note,
				createdAt: costEntries.createdAt,
			})
			.from(costEntries)
			.where(eq(costEntries.productId, product.id))
			.orderBy(desc(costEntries.id))
			.limit(12);
		const [
			group,
			variants,
			components,
			usedIn,
			stock,
			aliases,
			productListings,
			history,
			ourLocations,
			targets,
		] = await Promise.all([
			product.groupId
				? db
						.select()
						.from(productGroups)
						.where(eq(productGroups.id, product.groupId))
						.then((rows) => rows[0] ?? null)
				: null,
			product.groupId
				? db
						.select({
							id: products.id,
							sku: products.sku,
							variantName: products.variantName,
						})
						.from(products)
						.where(eq(products.groupId, product.groupId))
						.orderBy(products.variantName, products.sku)
				: [],
			db
				.select({
					sku: products.sku,
					name: products.name,
					variantName: products.variantName,
					quantity: productComponents.quantity,
					id: products.id,
					notCounted: sql<boolean>`${products.notCountedSince} is not null`,
				})
				.from(productComponents)
				.innerJoin(
					products,
					eq(products.id, productComponents.componentProductId),
				)
				.where(eq(productComponents.parentProductId, product.id)),
			db
				.select({
					sku: products.sku,
					name: products.name,
					quantity: productComponents.quantity,
					kind: products.kind,
					variantName: products.variantName,
				})
				.from(productComponents)
				.innerJoin(products, eq(products.id, productComponents.parentProductId))
				.where(eq(productComponents.componentProductId, product.id))
				.orderBy(products.sku),
			db
				.select({
					location: locations.name,
					kind: locations.kind,
					onHand: stockLevels.onHand,
				})
				.from(stockLevels)
				.innerJoin(locations, eq(locations.id, stockLevels.locationId))
				.where(eq(stockLevels.productId, product.id))
				.orderBy(locations.name),
			db
				.select({ alias: productAliases.alias })
				.from(productAliases)
				.where(eq(productAliases.productId, product.id)),
			db
				.select({
					id: listings.id,
					store: stores.name,
					channel: stores.channel,
					externalId: listings.externalId,
					externalSku: listings.externalSku,
					title: listings.title,
					fulfillment: listings.fulfillment,
					tags: listings.tags,
					productType: listings.productType,
					vendor: listings.vendor,
					// Delete is offered only for one gone from its channel that
					// never sold, as deleteListings allows.
					goneAt: listings.goneAt,
					sold: listingSold,
					// Its channel SKU changed and waits for a decision.
					skuChangedAt: listings.skuChangedAt,
				})
				.from(listings)
				.innerJoin(stores, eq(stores.id, listings.storeId))
				.where(eq(listings.productId, product.id)),
			db
				.select({
					id: movements.id,
					createdAt: movements.createdAt,
					location: locations.name,
					delta: movements.delta,
					reason: movements.reason,
					reference: movements.reference,
					note: movements.note,
				})
				.from(movements)
				.innerJoin(locations, eq(locations.id, movements.locationId))
				.where(eq(movements.productId, product.id))
				.orderBy(desc(movements.id))
				.limit(50),
			ours,
			db
				.select({
					locationId: shelfTargets.locationId,
					target: shelfTargets.target,
				})
				.from(shelfTargets)
				.where(eq(shelfTargets.productId, product.id)),
		]);

		// The product and its parts in one availability lookup.
		const online = await onlineStock(db);
		const partIds = components.map((c) => c.id);
		// A tool set's whole sets, or the tool set this is the whole sets of
		// (src/inventory/whole-sets.ts).
		const tiedId =
			product.wholeSetOfId ??
			(product.kind === "bundle" ? await wholeSetOf(db, product.id) : null);
		const [tied] =
			tiedId === null
				? []
				: await db
						.select({ id: products.id, sku: products.sku })
						.from(products)
						.where(eq(products.id, tiedId));
		const [availability, abc, sets, partShelves, pastUse, flags] =
			await Promise.all([
				getAvailability(
					db,
					[product.id, ...partIds, ...(tied ? [tied.id] : [])],
					online,
				),
				recentAbcClasses(db),
				membershipOf(db, product.id),
				// Each part on each of our shelves, so assembling a kit offers only
				// what the shelf can build.
				partIds.length > 0 && product.kind === "kit"
					? db
							.select({
								productId: stockLevels.productId,
								locationId: stockLevels.locationId,
								onHand: stockLevels.onHand,
							})
							.from(stockLevels)
							.innerJoin(locations, eq(locations.id, stockLevels.locationId))
							.where(and(inArray(stockLevels.productId, partIds), isOurs))
					: [],
				// Only an archived product offers Delete, so only it is asked.
				product.archivedAt ? productHistory(db, product.id) : null,
				listingDisagreements(db, { productId: product.id }),
			]);
		// Tool sets rank among themselves (see AbcResult.sets).
		const ranking = product.kind === "bundle" ? abc.sets : abc.classes;
		const rank = ranking.get(product.id);

		return {
			product,
			group,
			variants,
			components: components.map((c) => ({
				...c,
				available: availability.get(c.id) ?? 0,
				shelves: partShelves
					.filter((s) => s.productId === c.id)
					.map(({ locationId, onHand }) => ({ locationId, onHand })),
			})),
			usedIn,
			sets,
			stock,
			aliases: aliases.map((a) => a.alias),
			// Each listing with what looks off about it, if anything.
			listings: productListings.map((l) => ({
				...l,
				sellerUrl: sellerListingUrl(l),
				disagreements:
					flags.find((f) => f.listingId === l.id)?.disagreements ?? [],
			})),
			history,
			costHistory: await costHistory,
			available: availability.get(product.id) ?? 0,
			// On a tool set: its whole sets and how many of those can be sold,
			// already part of `available`.
			whole:
				tied && product.kind === "bundle"
					? { sku: tied.sku, available: availability.get(tied.id) ?? 0 }
					: null,
			// On a tool set's whole sets: the tool set.
			wholeOf: tied && product.wholeSetOfId !== null ? tied.sku : null,
			abc: rank ? { ...rank, of: ranking.size, days: abc.days } : null,
			// Where a count or transfer could be recorded. One location means
			// nobody has to pick.
			locations: ourLocations,
			// How the page works out what's sellable after a count or move.
			online,
			// What refills top each location up to (src/inventory/refill.ts).
			targets,
			// No history at all, so it can be deleted outright
			// (src/products/archive.ts).
			deletable: pastUse !== null && pastUse.size === 0,
			// What it was merged into, and the merge to undo (src/products/merge).
			merged: product.mergedIntoId === null ? null : await mergeOf(product.id),
		};
	});

async function mergeOf(productId: number) {
	const [merge] = await getDb()
		.select({ id: productMerges.id, into: products.sku })
		.from(productMerges)
		.innerJoin(products, eq(products.id, productMerges.targetId))
		.where(
			and(
				eq(productMerges.sourceId, productId),
				isNull(productMerges.undoneAt),
			),
		);
	return merge ?? null;
}

export type ProductDetail = Awaited<ReturnType<typeof getProductDetail>>;
