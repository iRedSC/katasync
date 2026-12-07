import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	priceListChanges,
	priceListDraftLines,
	priceListImports,
	productSuppliers,
	products,
	purchaseOrderLines,
	purchaseOrders,
	supplierCatalogs,
	supplierOffers,
	supplierUnavailable,
} from "#/db/schema";
import { breaksByOffer, bulkPricesOf } from "./bulk-prices";
import { setOfferTerms } from "./catalogs";
import { discountProblem } from "./discount";
import { PurchaseOrderError } from "./orders";
import { lineDiscounts } from "./orders/discount-checks";
import {
	type Elsewhere,
	followedPrice,
	type KeptLine,
	type Offer,
	type PriceListRow,
	planPriceList,
} from "./price-list-plan";

// Supplier price lists against the database: what one would change, applying
// it as one batch, and undoing that batch (rules in ./price-list-plan.ts).

export const MAX_PRICE_LIST_ROWS = 5000;

async function planInputs(db: Db, supplierId: number, rows: PriceListRow[]) {
	if (rows.length > MAX_PRICE_LIST_ROWS)
		throw new PurchaseOrderError(
			`A list can have ${MAX_PRICE_LIST_ROWS} rows at most; split it`,
		);
	const terms = await db
		.select({
			productId: supplierOffers.productId,
			sku: products.sku,
			name: products.name,
			supplierSku: supplierOffers.supplierSku,
			cost: supplierOffers.cost,
			unit: supplierOffers.unit,
			supplierCount: supplierOffers.supplierCount,
		})
		.from(supplierOffers)
		.innerJoin(products, eq(products.id, supplierOffers.productId))
		.where(eq(supplierOffers.supplierId, supplierId));
	const breaks = breaksByOffer(
		await bulkPricesOf(
			db,
			terms.map((t) => t.productId),
		),
	);
	const offers: Offer[] = terms.map((t) => ({
		...t,
		breaks: breaks.get(`${t.productId}:${supplierId}`) ?? [],
	}));
	// Products a row names by our SKU that this supplier doesn't sell, so the
	// row can say why rather than that there's no such product.
	const sold = new Set(offers.map((o) => o.productId));
	const named = [
		...new Set(
			rows.flatMap((r) =>
				[r.sku, r.supplierSku].flatMap((s) =>
					s?.trim() ? [s.trim().toLowerCase()] : [],
				),
			),
		),
	];
	const found =
		named.length === 0
			? []
			: await db
					.select({
						productId: products.id,
						sku: products.sku,
						kind: products.kind,
						catalogId: products.catalogId,
						carried: sql<boolean>`${supplierCatalogs.supplierId} is not null`,
						unavailable: sql<boolean>`${supplierUnavailable.supplierId} is not null`,
					})
					.from(products)
					.leftJoin(
						supplierCatalogs,
						and(
							eq(supplierCatalogs.catalogId, products.catalogId),
							eq(supplierCatalogs.supplierId, supplierId),
						),
					)
					.leftJoin(
						supplierUnavailable,
						and(
							eq(supplierUnavailable.productId, products.id),
							eq(supplierUnavailable.supplierId, supplierId),
						),
					)
					.where(inArray(sql`lower(${products.sku})`, named));
	const elsewhere: Elsewhere[] = found
		.filter((p) => !sold.has(p.productId))
		.map((p) => ({
			productId: p.productId,
			sku: p.sku,
			why:
				p.kind === "bundle"
					? "A tool set, bought as its parts"
					: p.catalogId === null
						? "In no catalog"
						: p.unavailable
							? "Marked unavailable from this supplier"
							: "This supplier doesn't carry its catalog",
		}));
	return { offers, elsewhere };
}

// What the list would change, writing nothing.
export async function previewPriceList(
	db: Db,
	input: { supplierId: number; rows: PriceListRow[]; skip?: string[] },
) {
	const { offers, elsewhere } = await planInputs(
		db,
		input.supplierId,
		input.rows,
	);
	return planPriceList({ ...input, offers, elsewhere });
}

// Holds the supplier's drafts, then its terms, in the order setPurchaseUnit
// takes them, so a price list and a unit change can't wait on each other.
// Returns the products whose terms rows it holds.
async function lockSupplierTerms(tx: Db, supplierId: number) {
	await tx
		.select({ id: purchaseOrders.id })
		.from(purchaseOrders)
		.where(
			and(
				eq(purchaseOrders.supplierId, supplierId),
				inArray(purchaseOrders.status, ["draft", "suggested"]),
			),
		)
		.orderBy(purchaseOrders.id)
		.for("update");
	const held = await tx
		.select({ productId: productSuppliers.productId })
		.from(productSuppliers)
		.where(eq(productSuppliers.supplierId, supplierId))
		.orderBy(productSuppliers.productId)
		.for("update");
	return new Set(held.map((h) => h.productId));
}

// A product the supplier sells with no terms row of its own has nothing to
// lock, so a price saved meanwhile (by hand, or by receiving) could be
// overwritten and recorded as never there. Makes the row (EACH, no price,
// as setPurchaseUnit does), or waits for the one being saved, and holds it.
async function holdTerms(tx: Db, supplierId: number, productIds: number[]) {
	await tx.execute(sql`
		insert into ${productSuppliers} (product_id, supplier_id, supplier_count)
		select ${supplierOffers.productId}, ${supplierOffers.supplierId}, 1
		from ${supplierOffers}
		where ${supplierOffers.supplierId} = ${supplierId}
			and ${inArray(supplierOffers.productId, productIds)}
		on conflict do nothing`);
	await tx
		.select({ productId: productSuppliers.productId })
		.from(productSuppliers)
		.where(
			and(
				eq(productSuppliers.supplierId, supplierId),
				inArray(productSuppliers.productId, productIds),
			),
		)
		.orderBy(productSuppliers.productId)
		.for("update");
}

// Moves a draft line to a price unless its discounts can't be on it at that
// price (discountProblem, as every price change is checked). Returns why
// not, or null once moved.
async function moveLine(
	tx: Db,
	line: { id: number; quantity: number },
	unitCost: number | null,
) {
	const problem = discountProblem(
		{ quantity: line.quantity, unitCost },
		await lineDiscounts(tx, [line.id]),
	);
	if (problem) return problem;
	await tx
		.update(purchaseOrderLines)
		.set({ unitCost })
		.where(eq(purchaseOrderLines.id, line.id));
	return null;
}

// Draft and suggested lines at the supplier's price for their quantity move
// to the new one, each recorded on the batch so undoing it moves back only
// those; a price set by hand stays. Only lines in the supplier's own pack
// size, which its bulk prices are in. A line whose discounts the new price
// can't carry keeps its price and is reported.
async function followDrafts(
	tx: Db,
	importId: number,
	supplierId: number,
	productId: number,
	from: number | null,
	to: number | null,
) {
	const result = { moved: 0, kept: [] as KeptLine[] };
	const [terms] = await tx
		.select({ packSize: productSuppliers.packSize })
		.from(productSuppliers)
		.where(
			and(
				eq(productSuppliers.productId, productId),
				eq(productSuppliers.supplierId, supplierId),
			),
		);
	if (!terms) return result;
	const breaks =
		breaksByOffer(await bulkPricesOf(tx, [productId])).get(
			`${productId}:${supplierId}`,
		) ?? [];
	const lines = await tx
		.select({
			id: purchaseOrderLines.id,
			purchaseOrderId: purchaseOrderLines.purchaseOrderId,
			quantity: purchaseOrderLines.quantity,
			unitCost: purchaseOrderLines.unitCost,
			sku: products.sku,
		})
		.from(purchaseOrderLines)
		.innerJoin(
			purchaseOrders,
			eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId),
		)
		.innerJoin(products, eq(products.id, purchaseOrderLines.productId))
		.where(
			and(
				eq(purchaseOrderLines.productId, productId),
				eq(purchaseOrderLines.packSize, terms.packSize),
				eq(purchaseOrders.supplierId, supplierId),
				inArray(purchaseOrders.status, ["draft", "suggested"]),
			),
		)
		.orderBy(purchaseOrderLines.id);
	for (const line of lines) {
		const unitCost = followedPrice(line, breaks, from, to);
		if (unitCost === undefined) continue;
		const why = await moveLine(tx, line, unitCost);
		if (why) {
			result.kept.push({
				purchaseOrderId: line.purchaseOrderId,
				lineId: line.id,
				sku: line.sku,
				why,
			});
			continue;
		}
		await tx.insert(priceListDraftLines).values({
			importId,
			lineId: line.id,
			costBefore: line.unitCost,
			costAfter: unitCost,
		});
		result.moved++;
	}
	return result;
}

// Moves the draft lines a batch moved back to the price each had, for the
// products whose price goes back. One sent, or priced again, since stays,
// as does one whose discounts the old price can't carry; each is reported.
async function followDraftsBack(
	tx: Db,
	importId: number,
	productIds: number[],
) {
	const result = { moved: 0, kept: [] as KeptLine[] };
	if (productIds.length === 0) return result;
	const lines = await tx
		.select({
			id: purchaseOrderLines.id,
			purchaseOrderId: purchaseOrderLines.purchaseOrderId,
			quantity: purchaseOrderLines.quantity,
			unitCost: purchaseOrderLines.unitCost,
			status: purchaseOrders.status,
			sku: products.sku,
			costBefore: priceListDraftLines.costBefore,
			costAfter: priceListDraftLines.costAfter,
		})
		.from(priceListDraftLines)
		.innerJoin(
			purchaseOrderLines,
			eq(purchaseOrderLines.id, priceListDraftLines.lineId),
		)
		.innerJoin(
			purchaseOrders,
			eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId),
		)
		.innerJoin(products, eq(products.id, purchaseOrderLines.productId))
		.where(
			and(
				eq(priceListDraftLines.importId, importId),
				inArray(purchaseOrderLines.productId, productIds),
			),
		)
		.orderBy(purchaseOrderLines.id);
	for (const line of lines) {
		const why =
			line.status !== "draft" && line.status !== "suggested"
				? "Sent since"
				: !sameNumber(line.unitCost, line.costAfter)
					? "Priced again since"
					: await moveLine(tx, line, line.costBefore);
		if (why)
			result.kept.push({
				purchaseOrderId: line.purchaseOrderId,
				lineId: line.id,
				sku: line.sku,
				why,
			});
		else result.moved++;
	}
	return result;
}

const label = (raw: string | null | undefined) => raw?.trim() || null;

// Applies every change the list makes, except rows skipped, as one batch
// recorded with its tier, all or none. The plan is worked out again with the
// supplier's terms held, every row it changes included, so it's what's
// written. Returns the plan, the batch (null when nothing changed), and the
// draft lines that followed or were kept.
export async function applyPriceList(
	db: Db,
	input: {
		supplierId: number;
		rows: PriceListRow[];
		skip?: string[];
		tier?: string | null;
		source?: string | null;
	},
) {
	return db.transaction(async (tx) => {
		const held = await lockSupplierTerms(tx, input.supplierId);
		let plan = await previewPriceList(tx, input);
		const changesOf = (p: typeof plan) =>
			p.rows.flatMap((r) => (r.kind === "change" && !r.skipped ? [r] : []));
		for (;;) {
			const unheld = changesOf(plan)
				.map((c) => c.product.productId)
				.filter((id) => !held.has(id));
			if (unheld.length === 0) break;
			await holdTerms(tx, input.supplierId, unheld);
			for (const id of unheld) held.add(id);
			plan = await previewPriceList(tx, input);
		}
		const changes = changesOf(plan);
		if (changes.length === 0)
			return {
				plan,
				importId: null,
				changed: 0,
				draftLines: 0,
				draftLinesKept: [] as KeptLine[],
			};
		const [batch] = await tx
			.insert(priceListImports)
			.values({
				supplierId: input.supplierId,
				tier: label(input.tier),
				source: label(input.source),
			})
			.returning({ id: priceListImports.id });
		let draftLines = 0;
		const draftLinesKept: KeptLine[] = [];
		for (const c of changes) {
			const { productId } = c.product;
			await setOfferTerms(tx, productId, input.supplierId, c.after);
			await tx.insert(priceListChanges).values({
				importId: batch.id,
				productId,
				supplierSkuBefore: c.before.supplierSku,
				supplierSkuAfter: c.after.supplierSku,
				costBefore: c.before.cost,
				costAfter: c.after.cost,
			});
			const drafts = await followDrafts(
				tx,
				batch.id,
				input.supplierId,
				productId,
				c.before.cost,
				c.after.cost,
			);
			draftLines += drafts.moved;
			draftLinesKept.push(...drafts.kept);
		}
		return {
			plan,
			importId: batch.id,
			changed: changes.length,
			draftLines,
			draftLinesKept,
		};
	});
}

// Puts back the terms a batch changed, as one, or (undone false) sets them
// as the batch did again, so an undo can itself be undone. A part number or
// price changed since (by hand, or a later list) is kept and reported.
// Undoing moves back only the draft lines the batch moved; setting it again
// moves the drafts at the old price again, as applying it did.
export async function setPriceListUndone(
	db: Db,
	importId: number,
	undone: boolean,
) {
	return db.transaction(async (tx) => {
		const [batch] = await tx
			.select()
			.from(priceListImports)
			.where(eq(priceListImports.id, importId))
			.for("update");
		if (!batch) throw new PurchaseOrderError("No such price list import");
		if ((batch.undoneAt !== null) === undone)
			throw new PurchaseOrderError(
				undone
					? "That price list is already undone"
					: "That price list is already in place",
			);
		await lockSupplierTerms(tx, batch.supplierId);
		const changes = await tx
			.select({
				change: priceListChanges,
				sku: products.sku,
				nowSku: productSuppliers.supplierSku,
				nowCost: productSuppliers.cost,
			})
			.from(priceListChanges)
			.innerJoin(products, eq(products.id, priceListChanges.productId))
			.leftJoin(
				productSuppliers,
				and(
					eq(productSuppliers.productId, priceListChanges.productId),
					eq(productSuppliers.supplierId, batch.supplierId),
				),
			)
			.where(eq(priceListChanges.importId, importId));
		let restored = 0;
		const kept: { sku: string; field: "supplier_sku" | "cost" }[] = [];
		const following: {
			productId: number;
			from: number | null;
			to: number | null;
		}[] = [];
		for (const { change: c, sku, nowSku, nowCost } of changes) {
			// Undoing goes from what the list set to what was there; redoing,
			// the other way.
			const [skuFrom, skuTo] = undone
				? [c.supplierSkuAfter, c.supplierSkuBefore]
				: [c.supplierSkuBefore, c.supplierSkuAfter];
			const [costFrom, costTo] = undone
				? [c.costAfter, c.costBefore]
				: [c.costBefore, c.costAfter];
			const skuMoves = skuFrom !== skuTo;
			const costMoves = !sameNumber(costFrom, costTo);
			const skuBack = skuMoves && nowSku === skuFrom;
			const costBack = costMoves && sameNumber(nowCost, costFrom);
			if (skuMoves && !skuBack) kept.push({ sku, field: "supplier_sku" });
			if (costMoves && !costBack) kept.push({ sku, field: "cost" });
			if (!skuBack && !costBack) continue;
			// Straight to the row, not setOfferTerms: what it held is put back
			// even if the supplier has stopped carrying the catalog since.
			await tx
				.update(productSuppliers)
				.set({
					...(skuBack ? { supplierSku: skuTo } : {}),
					...(costBack ? { cost: costTo } : {}),
				})
				.where(
					and(
						eq(productSuppliers.productId, c.productId),
						eq(productSuppliers.supplierId, batch.supplierId),
					),
				);
			restored++;
			if (costBack)
				following.push({ productId: c.productId, from: costFrom, to: costTo });
		}
		let drafts: { moved: number; kept: KeptLine[] };
		if (undone)
			drafts = await followDraftsBack(
				tx,
				importId,
				following.map((f) => f.productId),
			);
		else {
			// Recorded afresh: what this moves is what undoing it moves back.
			await tx
				.delete(priceListDraftLines)
				.where(eq(priceListDraftLines.importId, importId));
			drafts = { moved: 0, kept: [] };
			for (const f of following) {
				const d = await followDrafts(
					tx,
					importId,
					batch.supplierId,
					f.productId,
					f.from,
					f.to,
				);
				drafts.moved += d.moved;
				drafts.kept.push(...d.kept);
			}
		}
		await tx
			.update(priceListImports)
			.set({ undoneAt: undone ? new Date() : null })
			.where(eq(priceListImports.id, importId));
		return {
			importId,
			restored,
			kept,
			draftLines: drafts.moved,
			draftLinesKept: drafts.kept,
		};
	});
}

export const undoPriceListImport = (db: Db, importId: number) =>
	setPriceListUndone(db, importId, true);

const sameNumber = (a: number | null, b: number | null) =>
	a === null || b === null ? a === b : Math.abs(a - b) < 0.00005;

// A supplier's imports, newest first, with how many products each changed.
export async function priceListImportsOf(db: Db, supplierId: number) {
	return db
		.select({
			id: priceListImports.id,
			tier: priceListImports.tier,
			source: priceListImports.source,
			createdAt: priceListImports.createdAt,
			undoneAt: priceListImports.undoneAt,
			changed: sql<number>`(select count(*)::int from ${priceListChanges} where ${priceListChanges.importId} = ${priceListImports.id})`,
		})
		.from(priceListImports)
		.where(eq(priceListImports.supplierId, supplierId))
		.orderBy(desc(priceListImports.id))
		.limit(20);
}

// The list each product's current price came from: the newest batch, not
// undone, that set the price it has now.
export async function priceSources(db: Db, supplierId: number) {
	return db
		.selectDistinctOn([priceListChanges.productId], {
			productId: priceListChanges.productId,
			importId: priceListImports.id,
			tier: priceListImports.tier,
			at: priceListImports.createdAt,
		})
		.from(priceListChanges)
		.innerJoin(
			priceListImports,
			eq(priceListImports.id, priceListChanges.importId),
		)
		.innerJoin(
			productSuppliers,
			and(
				eq(productSuppliers.productId, priceListChanges.productId),
				eq(productSuppliers.supplierId, supplierId),
			),
		)
		.where(
			and(
				eq(priceListImports.supplierId, supplierId),
				isNull(priceListImports.undoneAt),
				sql`${productSuppliers.cost} is not distinct from ${priceListChanges.costAfter}`,
			),
		)
		.orderBy(priceListChanges.productId, desc(priceListImports.id));
}
