import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { shippingLocation } from "#/channels/stores";
import type { Db } from "#/db/client";
import {
	locations,
	orderLines,
	orderReturns,
	orders,
	productAliases,
	productGroups,
	products,
	purchaseOrders,
	stores,
	supplierInvoices,
} from "#/db/schema";
import { readQuantityMode } from "#/inventory/commitments";
import { postMovements, requestCounts } from "#/inventory/ledger";
import { markNotCounted } from "#/inventory/not-counted";
import { setRecipe } from "#/inventory/recipes";
import { takeStock } from "#/orders/ingest";
import { skuKey } from "#/products/sku";
import { deleteDraft } from "#/purchasing/orders/delete-draft";
import { lockForEdit } from "#/purchasing/orders/lock";
import type { ImportPlan } from "./sumtracker";

// Cutover from Sumtracker onto a database that's already in use. Sumtracker
// owns stock, costs, and the catalog's details; katasync owns orders,
// shipments, boxes, returns, matches, and everything else. So this starts
// stock over from the export and refreshes the products it lists by SKU,
// leaving everything else where it is:
//
// - Stock: the whole ledger, every count, and every PO (none were real) are
//   wiped. Stock starts again from the export as opening stock, and the sales
//   of orders placed since the export are taken again, so the ledger reads as
//   if katasync had tracked stock from the moment of the export.
// - Products: matched by SKU, keeping their ids so orders and listings stay
//   attached. The export fills in or changes their details but never blanks
//   one. Ones it doesn't have are added; ones only katasync has stay as they
//   are, with no stock until a stock pull (src/stock-push/pull.ts).
// - Recipes and aliases: set from the export.
//
// One transaction, holding the ledger, so a sale syncing in mid-refresh waits
// for it and then lands on top.

export type RefreshOptions = {
	// When the export was taken. Each store takes stock from here on.
	exportedAt: Date;
	// SKUs that sell without limit until counted (src/inventory/not-counted.ts).
	unlimited: string[];
	// SKUs to put on the count list.
	countFirst: string[];
};

export type RefreshResult = {
	updated: number;
	added: string[];
	// Products katasync has that the export doesn't.
	untouched: string[];
	openingStock: number;
	salesRetaken: number;
	problems: string[];
};

export async function refreshFromSumtracker(
	db: Db,
	plan: ImportPlan,
	options: RefreshOptions,
): Promise<RefreshResult> {
	if (options.exportedAt.getTime() > Date.now())
		throw new Error("The export time is in the future");
	return db.transaction(async (tx) => {
		if ((await readQuantityMode(tx)) !== "legacy")
			throw new Error(
				"Committed stock cannot be replaced by a Sumtracker refresh",
			);
		await tx.execute(
			// orders too: an order syncing in waits here, then sees the new
			// stockFrom (ingestOrder reads it after saving the order).
			sql`lock table products, movements, orders, order_lines, purchase_orders in access exclusive mode nowait`,
		);
		const purchaseHistory = await tx
			.select({ id: purchaseOrders.id, status: purchaseOrders.status })
			.from(purchaseOrders)
			.orderBy(purchaseOrders.id);
		const [invoice] = await tx
			.select({ id: supplierInvoices.id })
			.from(supplierInvoices)
			.limit(1);
		if (
			invoice ||
			purchaseHistory.some(
				(order) => order.status !== "draft" && order.status !== "suggested",
			)
		)
			throw new Error(
				"Purchasing evidence exists; refreshing would discard it. Nothing changed.",
			);
		// A restock put units back through a movement this would wipe, and
		// nothing here takes it again.
		const [restocked] = await tx
			.select({ id: orderReturns.id })
			.from(orderReturns)
			.where(isNotNull(orderReturns.batchId))
			.limit(1);
		if (restocked)
			throw new Error(
				"A return was restocked; refreshing would lose it. Nothing changed.",
			);
		const location = await shippingLocation(tx);
		if (location === null)
			throw new Error("Stock needs exactly one location of our own");
		// Sumtracker only knows the warehouse, and starting over wipes every
		// shelf, so the store's stock and transfers would be lost.
		const [retail] = await tx
			.select({ name: locations.name })
			.from(locations)
			.where(eq(locations.kind, "retail"))
			.limit(1);
		if (retail)
			throw new Error(
				`Refreshing would wipe ${retail.name}'s stock, which Sumtracker doesn't have. Nothing changed.`,
			);

		for (const order of purchaseHistory) {
			if (order.status === "suggested") await lockForEdit(tx, order.id);
			await deleteDraft(tx, order.id);
		}
		// The ledger refuses to be rewritten (movements_append_only); starting
		// stock over is the one deliberate exception, lifted only inside this
		// transaction, so a failure anywhere puts the guard back too.
		await tx.execute(
			sql`alter table movements disable trigger movements_append_only`,
		);
		await tx.execute(
			sql`truncate movements, stock_levels, stock_counts, count_log`,
		);
		await tx.execute(
			sql`alter table movements enable trigger movements_append_only`,
		);
		await tx.update(orderLines).set({ saleBatchId: null });

		const groupIds = new Map<string, number>();
		for (const g of plan.groups) {
			const [row] = await tx
				.insert(productGroups)
				.values(g)
				.onConflictDoUpdate({
					target: productGroups.name,
					set: { name: g.name },
				})
				.returning({ id: productGroups.id });
			groupIds.set(g.name, row.id);
		}

		// Every SKU is looked up by skuKey, in any capitals, as a listing's or
		// order's is: one SKU names one product (sku_namespace in 0193).
		const seen = new Map<string, string>();
		for (const p of plan.products) {
			const twin = seen.get(skuKey(p.sku));
			if (twin !== undefined)
				throw new Error(
					`The export has ${twin} and ${p.sku}, one SKU in different capitals. Nothing changed.`,
				);
			seen.set(skuKey(p.sku), p.sku);
		}
		const existing = await tx.select().from(products);
		const bySku = new Map(existing.map((p) => [skuKey(p.sku), p]));
		// A product renamed here keeps its old SKU as an alias; the export,
		// which still has the old one, refreshes it rather than adding it
		// again, and never renames it back. One renamed only in capitals is
		// found by its SKU.
		const byId = new Map(existing.map((p) => [p.id, p]));
		for (const a of await tx.select().from(productAliases)) {
			const owner = byId.get(a.productId);
			if (owner && !bySku.has(skuKey(a.alias)))
				bySku.set(skuKey(a.alias), owner);
		}
		const barcodeOwner = new Map(
			existing.flatMap((p) => (p.barcode ? [[p.barcode, p.sku]] : [])),
		);
		const problems: string[] = [];
		const added: string[] = [];
		let updated = 0;
		for (const { groupName, ...p } of plan.products) {
			const groupId = groupName === null ? null : groupIds.get(groupName);
			// A barcode another product already has stays where it is.
			const ours = bySku.get(skuKey(p.sku))?.sku ?? p.sku;
			const barcode =
				p.barcode && (barcodeOwner.get(p.barcode) ?? ours) === ours
					? p.barcode
					: null;
			if (p.barcode && !barcode)
				problems.push(
					`${p.sku}: barcode ${p.barcode} is already on ${barcodeOwner.get(p.barcode)}; left off`,
				);
			const was = bySku.get(skuKey(p.sku));
			if (!was) {
				await tx.insert(products).values({
					...p,
					sku: p.sku.trim(),
					barcode,
					groupId: groupId ?? null,
				});
				if (barcode) barcodeOwner.set(barcode, p.sku);
				added.push(p.sku);
				continue;
			}
			if (was.kind !== p.kind)
				throw new Error(
					`${p.sku} is a ${was.kind} here but a ${p.kind} in the export. Nothing changed.`,
				);
			// Only what the export has; it never blanks a detail.
			const next = {
				name: p.name,
				variantName: p.variantName ?? was.variantName,
				groupId: groupId ?? was.groupId,
				imageUrl: p.imageUrl ?? was.imageUrl,
				category: p.category ?? was.category,
				barcode: barcode ?? was.barcode,
				unitCost: p.unitCost ?? was.unitCost,
			};
			// A variant needs a group, and a group alone needs no variant.
			if (next.variantName !== null && next.groupId === null)
				next.variantName = null;
			if (
				Object.entries(next).some(([k, v]) => was[k as keyof typeof was] !== v)
			) {
				await tx.update(products).set(next).where(eq(products.id, was.id));
				if (barcode) barcodeOwner.set(barcode, was.sku);
				updated++;
			}
		}

		const ids = new Map(
			(
				await tx.select({ id: products.id, sku: products.sku }).from(products)
			).map((p) => [skuKey(p.sku), p.id]),
		);
		for (const [key, p] of bySku) if (!ids.has(key)) ids.set(key, p.id);
		const idOf = (sku: string) => {
			const id = ids.get(skuKey(sku));
			if (id === undefined) throw new Error(`No product ${sku}`);
			return id;
		};
		for (const [bundle, parts] of plan.recipes)
			await setRecipe(
				tx,
				idOf(bundle),
				parts.map((c) => ({ productId: idOf(c.sku), quantity: c.quantity })),
			);
		// An alias the SKU or alias of a product here already is stays as it
		// is: its own is nothing new, and another's is that product's.
		const aliases = plan.aliases.flatMap((a) => {
			const productId = idOf(a.sku);
			const holder = ids.get(skuKey(a.alias));
			if (holder === undefined) {
				ids.set(skuKey(a.alias), productId);
				return [{ alias: a.alias.trim(), productId }];
			}
			if (holder !== productId)
				problems.push(
					`Alias ${a.alias} of ${a.sku}: it's ${byId.get(holder)?.sku ?? a.alias}'s already; left as it is`,
				);
			return [];
		});
		if (aliases.length > 0) await tx.insert(productAliases).values(aliases);

		// Sumtracker is where close-at was set, so it's taken as the export has
		// it, cleared where the export has none.
		for (const s of plan.shelves) {
			const was = bySku.get(skuKey(s.sku));
			if (!was || was.closeAt !== s.closeAt)
				await tx
					.update(products)
					.set({ closeAt: s.closeAt })
					.where(eq(products.id, idOf(s.sku)));
		}

		// What could be sold at the export: what's on the shelf less what's
		// booked, as Sumtracker set the channels. The booked orders were placed
		// before the export, so they take no stock here. Empty shelves too, so
		// they're on record as empty rather than unknown.
		const opening = plan.shelves.map((s) => ({
			sku: s.sku,
			quantity: s.inStock - s.booked,
		}));
		if (opening.length > 0)
			await postMovements(tx, {
				reference: "sumtracker-refresh",
				note: `Opening stock from the Sumtracker export of ${options.exportedAt.toISOString()}`,
				lines: opening.map((s) => ({
					productId: idOf(s.sku),
					locationId: location,
					delta: s.quantity,
					reason: "opening_balance" as const,
				})),
			});

		await tx.update(stores).set({ stockFrom: options.exportedAt });
		// The sales since the export, as ingestOrder takes them
		// (orderTakesStock).
		const since = await tx
			.select({
				id: orderLines.id,
				orderId: orderLines.orderId,
				productId: orderLines.productId,
				quantity: orderLines.quantity,
				orderName: orders.name,
				soldInStore: orders.soldInStore,
			})
			.from(orderLines)
			.innerJoin(orders, eq(orders.id, orderLines.orderId))
			.where(
				and(
					gte(orders.placedAt, options.exportedAt),
					eq(orders.fulfilledByChannel, false),
					sql`${orders.cancelledAt} is null`,
					sql`${orders.dropShipAt} is null`,
					isNotNull(orderLines.productId),
					sql`${orderLines.quantity} > 0`,
				),
			)
			.orderBy(orders.placedAt, orderLines.id);
		let salesRetaken = 0;
		for (const line of since) {
			const problem = await takeStock(
				tx,
				{ ...line, productId: line.productId as number },
				{ name: line.orderName, soldInStore: line.soldInStore },
				// No retail store, as checked above.
				{ shipping: location, store: null, pos: null, storeKeeps: 0 },
			);
			if (problem) problems.push(problem);
			else salesRetaken++;
		}

		const unknown = [...options.unlimited, ...options.countFirst].filter(
			(s) => !ids.has(skuKey(s)),
		);
		if (unknown.length > 0)
			throw new Error(
				`No product for: ${unknown.join(", ")}. Nothing changed.`,
			);
		const unlimited = options.unlimited.map((s) => idOf(s));
		await markNotCounted(tx, unlimited);
		const unlimitedSet = new Set(unlimited);
		const toCount = options.countFirst
			.map((s) => idOf(s))
			.filter((id) => !unlimitedSet.has(id));
		await requestCounts(tx, { productIds: toCount, locationId: location });

		const planned = new Set(plan.products.map((p) => idOf(p.sku)));

		return {
			updated,
			added,
			untouched: existing.filter((p) => !planned.has(p.id)).map((p) => p.sku),
			openingStock: plan.openingStock.length,
			salesRetaken,
			problems,
		};
	});
}
