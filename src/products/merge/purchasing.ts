import { and, eq, isNull, ne, notInArray } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	poFlags,
	productBulkPrices,
	productSuppliers,
	purchaseOrderAmendments,
	purchaseOrderLines,
	purchaseOrderSentSets,
	purchaseOrderSkippedParts,
	suppliers,
	supplierUnavailable,
} from "#/db/schema";
import { type Product, sharedPoLines } from "./checks";
import { addTo, drop, inserted, type Journal, relink } from "./journal";

// Supplier terms and POs. Terms are settings: where both have terms with
// one supplier, the target's stay and the source's are dropped. A PO with
// both on it was decided in checks.ts: a draft's two lines become one (same
// unit, quantities added), a sent one is refused, and a closed or
// cancelled one keeps the source's line as it was received.
export async function movePurchasing(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
) {
	const targetSuppliers = new Set(
		(
			await tx
				.select({ supplierId: productSuppliers.supplierId })
				.from(productSuppliers)
				.where(eq(productSuppliers.productId, target.id))
		).map((t) => t.supplierId),
	);
	await moveUnavailable(tx, j, source, target, targetSuppliers);
	await moveTerms(tx, j, source, target, targetSuppliers);
	await movePoRows(tx, j, source, target);
}

const termsText = (t: typeof productSuppliers.$inferSelect) =>
	`${t.cost === null ? "no price" : `$${t.cost}`} per ${t.unit}${t.packSize > 1 ? ` of ${t.packSize}` : ""}`;

async function moveTerms(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
	targetSuppliers: Set<number>,
) {
	const terms = await tx
		.select({ terms: productSuppliers, supplier: suppliers.name })
		.from(productSuppliers)
		.innerJoin(suppliers, eq(suppliers.id, productSuppliers.supplierId))
		.where(eq(productSuppliers.productId, source.id))
		.orderBy(suppliers.name);
	for (const { terms: t, supplier } of terms) {
		const bySupplier = (productId: number) =>
			and(
				eq(productSuppliers.productId, productId),
				eq(productSuppliers.supplierId, t.supplierId),
			);
		// Bulk prices hang off the terms' key, which can't change under
		// them: they come off first and go back on under the target.
		const bulk = await drop(
			tx,
			j,
			"product_bulk_prices.product_id",
			and(
				eq(productBulkPrices.productId, source.id),
				eq(productBulkPrices.supplierId, t.supplierId),
			),
		);
		if (targetSuppliers.has(t.supplierId)) {
			const [theirs] = await tx
				.select()
				.from(productSuppliers)
				.where(bySupplier(target.id));
			await drop(tx, j, "product_suppliers.product_id", bySupplier(source.id));
			j.conflicts.push(
				`${supplier}'s terms: kept ${target.sku}'s (${termsText(theirs)}), dropped ${source.sku}'s (${termsText(t)}${bulk.length > 0 ? ", with its bulk prices" : ""})`,
			);
			continue;
		}
		await relink(
			tx,
			j,
			"product_suppliers.product_id",
			source.id,
			target.id,
			"supplier terms",
			eq(productSuppliers.supplierId, t.supplierId),
		);
		if (bulk.length === 0) continue;
		const made = await tx
			.insert(productBulkPrices)
			.values(
				bulk.map((b) => ({
					productId: target.id,
					supplierId: Number(b.supplier_id),
					packSize: Number(b.pack_size),
					minQuantity: Number(b.min_quantity),
					cost: Number(b.cost),
				})),
			)
			.returning({
				supplierId: productBulkPrices.supplierId,
				minQuantity: productBulkPrices.minQuantity,
			});
		inserted(
			j,
			"product_bulk_prices.product_id",
			made.map((m) => [m.supplierId, m.minQuantity]),
		);
	}
}

async function movePoRows(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
) {
	const shared = await sharedPoLines(tx, source, target);
	const kept: number[] = [];
	for (const s of shared) {
		if (s.status === "closed" || s.status === "cancelled") {
			kept.push(s.po);
			j.kept.push(
				`PO ${s.po}'s line for ${source.sku}, ${s.status} beside ${target.sku}'s`,
			);
			continue;
		}
		// Only drafts and suggestions are left: a sent one was refused.
		await drop(
			tx,
			j,
			"purchase_order_lines.product_id",
			eq(purchaseOrderLines.id, s.line.id),
		);
		await addTo(
			tx,
			j,
			"purchase_order_lines.product_id",
			target.id,
			[s.targetLine.id],
			s.line.quantity,
		);
		j.conflicts.push(
			`PO ${s.po} had both: one line of ${s.line.quantity + s.targetLine.quantity} ${s.targetLine.unit}`,
		);
	}
	await relink(
		tx,
		j,
		"purchase_order_lines.product_id",
		source.id,
		target.id,
		"PO lines",
		kept.length > 0
			? notInArray(purchaseOrderLines.purchaseOrderId, kept)
			: undefined,
	);
	await relink(
		tx,
		j,
		"purchase_order_amendments.product_id",
		source.id,
		target.id,
		"PO changes",
		kept.length > 0
			? notInArray(purchaseOrderAmendments.purchaseOrderId, kept)
			: undefined,
	);
	await moveSentSets(tx, j, source, target, kept);
	await moveSkippedParts(tx, j, source, target, kept);
	await moveFlags(tx, j, source, target, kept);
}

async function moveSentSets(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
	kept: number[],
) {
	const sent = await tx
		.select()
		.from(purchaseOrderSentSets)
		.where(eq(purchaseOrderSentSets.setProductId, source.id));
	for (const s of sent) {
		if (kept.includes(s.purchaseOrderId)) continue;
		const [theirs] = await tx
			.select()
			.from(purchaseOrderSentSets)
			.where(
				and(
					eq(purchaseOrderSentSets.purchaseOrderId, s.purchaseOrderId),
					eq(purchaseOrderSentSets.setProductId, target.id),
				),
			);
		if (!theirs) continue;
		await drop(
			tx,
			j,
			"purchase_order_sent_sets.set_product_id",
			and(
				eq(purchaseOrderSentSets.purchaseOrderId, s.purchaseOrderId),
				eq(purchaseOrderSentSets.setProductId, source.id),
			),
		);
		await addTo(
			tx,
			j,
			"purchase_order_sent_sets.set_product_id",
			target.id,
			[s.purchaseOrderId],
			s.sets,
		);
	}
	await relink(
		tx,
		j,
		"purchase_order_sent_sets.set_product_id",
		source.id,
		target.id,
		"tool sets sent on POs",
		kept.length > 0
			? notInArray(purchaseOrderSentSets.purchaseOrderId, kept)
			: undefined,
	);
}

// A part skipped on a PO means the same for either product, so where both
// were skipped one row stays.
async function moveSkippedParts(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
	kept: number[],
) {
	const t = purchaseOrderSkippedParts;
	for (const [name, mine, other] of [
		[
			"purchase_order_moved_parts.set_product_id",
			t.setProductId,
			t.partProductId,
		],
		[
			"purchase_order_moved_parts.part_product_id",
			t.partProductId,
			t.setProductId,
		],
	] as const) {
		const rows = await tx.select().from(t).where(eq(mine, source.id));
		for (const r of rows) {
			if (kept.includes(r.purchaseOrderId)) continue;
			const otherId =
				mine === t.setProductId ? r.partProductId : r.setProductId;
			const [both] = await tx
				.select()
				.from(t)
				.where(
					and(
						eq(t.purchaseOrderId, r.purchaseOrderId),
						eq(mine, target.id),
						eq(other, otherId),
					),
				);
			if (both)
				await drop(
					tx,
					j,
					name,
					and(
						eq(t.purchaseOrderId, r.purchaseOrderId),
						eq(mine, source.id),
						eq(other, otherId),
					),
				);
		}
		await relink(
			tx,
			j,
			name,
			source.id,
			target.id,
			"parts skipped on POs",
			kept.length > 0 ? notInArray(t.purchaseOrderId, kept) : undefined,
		);
	}
}

// One open flag of each kind per product and PO: where both have one, the
// target's stays.
async function moveFlags(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
	kept: number[],
) {
	const open = and(isNull(poFlags.resolvedAt), ne(poFlags.kind, "note"));
	const mine = await tx
		.select()
		.from(poFlags)
		.where(and(eq(poFlags.productId, source.id), open));
	for (const f of mine) {
		if (kept.includes(f.purchaseOrderId)) continue;
		const [theirs] = await tx
			.select({ id: poFlags.id })
			.from(poFlags)
			.where(
				and(
					eq(poFlags.purchaseOrderId, f.purchaseOrderId),
					eq(poFlags.productId, target.id),
					eq(poFlags.kind, f.kind),
					open,
				),
			);
		if (!theirs) continue;
		await drop(tx, j, "po_flags.product_id", eq(poFlags.id, f.id));
		j.conflicts.push(
			`PO ${f.purchaseOrderId}: kept ${target.sku}'s open ${f.kind.replace("_", " ")} flag, dropped ${source.sku}'s`,
		);
	}
	await relink(
		tx,
		j,
		"po_flags.product_id",
		source.id,
		target.id,
		"PO flags",
		kept.length > 0 ? notInArray(poFlags.purchaseOrderId, kept) : undefined,
	);
}

// A supplier marked as not having the source: the mark moves, unless the
// target has terms there (it's sold there; the target's word stands) or a
// mark of its own. Run before supplier terms move, so "the target's terms"
// are its own.
async function moveUnavailable(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
	targetSuppliers: Set<number>,
) {
	const marks = await tx
		.select({
			supplierId: supplierUnavailable.supplierId,
			supplier: suppliers.name,
		})
		.from(supplierUnavailable)
		.innerJoin(suppliers, eq(suppliers.id, supplierUnavailable.supplierId))
		.where(eq(supplierUnavailable.productId, source.id));
	const theirs = new Set(
		(
			await tx
				.select({ supplierId: supplierUnavailable.supplierId })
				.from(supplierUnavailable)
				.where(eq(supplierUnavailable.productId, target.id))
		).map((m) => m.supplierId),
	);
	const stay = marks.filter(
		(m) => theirs.has(m.supplierId) || targetSuppliers.has(m.supplierId),
	);
	for (const m of stay) {
		await drop(
			tx,
			j,
			"supplier_unavailable.product_id",
			and(
				eq(supplierUnavailable.productId, source.id),
				eq(supplierUnavailable.supplierId, m.supplierId),
			),
		);
		if (!theirs.has(m.supplierId))
			j.conflicts.push(
				`${m.supplier} was marked out of ${source.sku}, but has terms for ${target.sku}; it stays available there`,
			);
	}
	await relink(
		tx,
		j,
		"supplier_unavailable.product_id",
		source.id,
		target.id,
		"suppliers marked out of it",
		stay.length > 0
			? notInArray(
					supplierUnavailable.supplierId,
					stay.map((m) => m.supplierId),
				)
			: undefined,
	);
}
