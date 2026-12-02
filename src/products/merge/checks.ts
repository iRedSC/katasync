import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "#/db/client";
import {
	locations,
	productComponents,
	products,
	purchaseOrderLines,
	purchaseOrders,
	stockLevels,
} from "#/db/schema";
import { committedUnits, readQuantityMode } from "#/inventory/commitments";
import { lockRecipes } from "#/inventory/ledger/post";
import { ProductError } from "../details";

// Which merges are refused, and why. A merge that would have to guess is
// refused, saying what to settle first, rather than doing something nobody
// chose: two kinds of product, kits of different parts, a promise to an
// order, stock on its way, or a PO sent with both on it.

export type Product = typeof products.$inferSelect;

const kindName = { simple: "simple product", kit: "kit", bundle: "tool set" };

async function named(tx: Db, sku: string) {
	const [row] = await tx
		.select()
		.from(products)
		.where(eq(products.sku, sku.trim()));
	if (!row) throw new ProductError(`No product with SKU ${sku}`);
	return row;
}

// Both products, locked with every product the merge rewrites a column of
// (kits holding the source, its whole sets, refurbs made from it, products
// merged into it), lowest id first as every stock write locks them, so no
// sale, count, or recipe change lands between the checks and the merge.
export async function lockPair(tx: Db, sourceSku: string, targetSku: string) {
	const source = await named(tx, sourceSku);
	const target = await named(tx, targetSku);
	if (source.id === target.id)
		throw new ProductError(`Can't merge ${source.sku} into itself`);
	const parents = await tx
		.select({ id: productComponents.parentProductId })
		.from(productComponents)
		.where(eq(productComponents.componentProductId, source.id));
	const pointing = await tx
		.select({ id: products.id })
		.from(products)
		.where(
			or(
				eq(products.wholeSetOfId, source.id),
				eq(products.refurbishedFromId, source.id),
				eq(products.mergedIntoId, source.id),
			),
		);
	const { products: locked } = await lockRecipes(
		tx,
		[source.id, target.id, ...parents.map((p) => p.id)],
		pointing.map((p) => p.id),
	);
	const find = (id: number) => {
		const row = locked.find((p) => p.id === id);
		if (!row) throw new ProductError(`Unknown product ${id}`);
		return row;
	};
	return { source: find(source.id), target: find(target.id) };
}

const skuOf = async (tx: Db, id: number) =>
	(await tx.select().from(products).where(eq(products.id, id)))[0]?.sku ??
	String(id);

// What keeps source from merging into target, in words; empty when nothing.
export async function blockers(tx: Db, source: Product, target: Product) {
	const why: string[] = [];
	if (source.mergedIntoId !== null)
		why.push(
			`${source.sku} was already merged into ${await skuOf(tx, source.mergedIntoId)}`,
		);
	if (target.mergedIntoId !== null)
		why.push(
			`${target.sku} was merged into ${await skuOf(tx, target.mergedIntoId)}; merge into that instead`,
		);
	else if (target.archivedAt !== null)
		why.push(`${target.sku} is archived; restore it first`);
	if (source.kind !== target.kind)
		why.push(
			`${source.sku} is a ${kindName[source.kind]} and ${target.sku} a ${kindName[target.kind]}; make them the same kind first`,
		);
	else if (source.kind !== "simple" && !(await sameParts(tx, source, target)))
		why.push("their parts differ; give them the same parts first");
	for (const p of [source, target]) {
		if (p.refurbishedFromId !== null)
			why.push(`${p.sku} is a refurbished one-off, a unit of its own`);
		if (p.wholeSetOfId !== null)
			why.push(
				`${p.sku} is a tool set's whole sets; merge the tool sets instead`,
			);
	}
	const wholes = await tx
		.select({ sku: products.sku })
		.from(products)
		.where(inArray(products.wholeSetOfId, [source.id, target.id]));
	if (wholes.length > 1)
		why.push(
			`both have whole sets (${wholes.map((w) => w.sku).join(", ")}); merge those first`,
		);
	const nested = await tx
		.select({ parent: productComponents.parentProductId })
		.from(productComponents)
		.where(
			or(
				and(
					eq(productComponents.parentProductId, source.id),
					eq(productComponents.componentProductId, target.id),
				),
				and(
					eq(productComponents.parentProductId, target.id),
					eq(productComponents.componentProductId, source.id),
				),
			),
		);
	if (nested.length > 0) why.push("one is a part of the other");
	if ((await readQuantityMode(tx)) === "committed") {
		const promised = (await committedUnits(tx, [source.id])).get(source.id);
		if (promised)
			why.push(
				`${promised} of ${source.sku} promised to open orders; ship or cancel them first`,
			);
	}
	const [moving] = await tx
		.select({ units: sql<number>`sum(${stockLevels.onHand})::int` })
		.from(stockLevels)
		.innerJoin(locations, eq(locations.id, stockLevels.locationId))
		.where(
			and(
				eq(stockLevels.productId, source.id),
				eq(locations.kind, "transit"),
				ne(stockLevels.onHand, 0),
			),
		);
	if (moving?.units)
		why.push(`${moving.units} of ${source.sku} in transit; receive it first`);
	why.push(...(await sharedPoBlockers(tx, source, target)));
	return why;
}

async function sameParts(tx: Db, a: Product, b: Product) {
	const parts = await tx
		.select({
			parent: productComponents.parentProductId,
			part: productComponents.componentProductId,
			quantity: productComponents.quantity,
		})
		.from(productComponents)
		.where(inArray(productComponents.parentProductId, [a.id, b.id]));
	const of = (id: number) =>
		parts
			.filter((p) => p.parent === id)
			.map((p) => `${p.part}x${p.quantity}`)
			.sort()
			.join(",");
	return of(a.id) === of(b.id);
}

// The lines of POs that have both products, side by side.
export async function sharedPoLines(tx: Db, source: Product, target: Product) {
	const theirs = alias(purchaseOrderLines, "target_line");
	return tx
		.select({
			po: purchaseOrders.id,
			status: purchaseOrders.status,
			line: purchaseOrderLines,
			targetLine: theirs,
		})
		.from(purchaseOrderLines)
		.innerJoin(
			purchaseOrders,
			eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId),
		)
		.innerJoin(
			theirs,
			and(
				eq(theirs.purchaseOrderId, purchaseOrderLines.purchaseOrderId),
				eq(theirs.productId, target.id),
			),
		)
		.where(eq(purchaseOrderLines.productId, source.id))
		.orderBy(purchaseOrders.id)
		.for("update", { of: purchaseOrders });
}

// A draft or suggested PO with both becomes one line, so both must be
// ordered in the same unit; a sent one was printed with two lines, which
// can't become one.
async function sharedPoBlockers(tx: Db, source: Product, target: Product) {
	const why: string[] = [];
	for (const s of await sharedPoLines(tx, source, target)) {
		if (s.status === "sent")
			why.push(
				`PO ${s.po} was sent with both on it; receive or close it first`,
			);
		else if (
			(s.status === "draft" || s.status === "suggested") &&
			s.line.packSize !== s.targetLine.packSize
		)
			why.push(
				`PO ${s.po} orders them in different units (${s.line.unit} of ${s.line.packSize}, ${s.targetLine.unit} of ${s.targetLine.packSize}); make them match first`,
			);
	}
	return why;
}
