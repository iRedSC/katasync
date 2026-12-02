import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { lockListings } from "#/channels/listing-claims";
import { settleNamedSkuChanges } from "#/channels/listing-sku";
import type { Db } from "#/db/client";
import { repairParts } from "#/db/repair-schema";
import {
	listings,
	locations,
	productComponents,
	products,
	shelfTargets,
	transferLines,
} from "#/db/schema";
import type { Product } from "./checks";
import { addTo, count, drop, type Journal, relink } from "./journal";
import { movePurchasing } from "./purchasing";

// Everything that names the source and can name the target instead. Where
// both have a row that can only be one, the rule is fixed: quantities add
// up (parts of a kit, a transfer's line, a repair's parts, a draft PO's
// line), and settings keep the target's (a refill target, supplier terms),
// with the source's dropped and reported. Each change goes in the journal.
export async function moveRows(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
) {
	const from = source.id;
	const to = target.id;
	const own = await tx
		.select({ id: listings.id })
		.from(listings)
		.where(eq(listings.productId, from));
	if (own.length > 0)
		await lockListings(
			tx,
			own.map((l) => l.id),
		);
	await relink(tx, j, "listings.product_id", from, to, "listings");
	await relink(tx, j, "order_lines.product_id", from, to, "order lines");
	await relink(
		tx,
		j,
		"order_returns.refurb_product_id",
		from,
		to,
		"returns refurbished as it",
	);
	await relink(tx, j, "repairs.product_id", from, to, "bench jobs");
	await relink(tx, j, "repairs.refurb_product_id", from, to, "bench refurbs");
	await relink(tx, j, "repair_tools.product_id", from, to, "repaired tools");
	await moveRepairParts(tx, j, source, target);
	await relink(
		tx,
		j,
		"products.refurbished_from_id",
		from,
		to,
		"refurbs made from it",
	);
	await relink(tx, j, "products.whole_set_of_id", from, to, "whole sets");
	await relink(
		tx,
		j,
		"products.merged_into_id",
		from,
		to,
		"products merged into it before",
	);
	await relink(tx, j, "product_aliases.product_id", from, to, "aliases");
	await moveParts(tx, j, source, target);
	await moveTransferLines(tx, j, source, target);
	await moveShelfTargets(tx, j, source, target);
	await movePurchasing(tx, j, source, target);
}

// The target's listings waiting on a SKU decision whose SKU names it now,
// through the source's SKU become its alias or a listing moved over, stop
// waiting, as after a rename. Run once the alias exists. Journaled as they
// were, so undoing puts the wait back.
export async function settleListings(tx: Db, j: Journal, target: Product) {
	const waiting = await tx
		.select({
			id: listings.id,
			externalSku: listings.externalSku,
			skuChangedAt: sql<string>`${listings.skuChangedAt}::text`,
			skuChangedFrom: listings.skuChangedFrom,
		})
		.from(listings)
		.where(
			and(eq(listings.productId, target.id), isNotNull(listings.skuChangedAt)),
		);
	if (waiting.length === 0) return;
	const settled = new Set(await settleNamedSkuChanges(tx, [target.id]));
	const rows = waiting.filter((l) => settled.has(l.id));
	if (rows.length === 0) return;
	j.steps.push({ kind: "settled", listings: rows });
	count(j, "SKU changes settled", rows.length);
}

async function moveRepairParts(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
) {
	const mine = await tx
		.select()
		.from(repairParts)
		.where(eq(repairParts.productId, source.id));
	for (const part of mine) {
		const [theirs] = await tx
			.select()
			.from(repairParts)
			.where(
				and(
					eq(repairParts.repairId, part.repairId),
					part.toolId === null
						? isNull(repairParts.toolId)
						: eq(repairParts.toolId, part.toolId),
					eq(repairParts.productId, target.id),
				),
			);
		if (!theirs) continue;
		await drop(tx, j, "repair_parts.product_id", eq(repairParts.id, part.id));
		await addTo(
			tx,
			j,
			"repair_parts.product_id",
			target.id,
			[theirs.id],
			part.quantity,
		);
		j.conflicts.push(
			`Repair R${part.repairId} used both: now ${theirs.quantity + part.quantity} × ${target.sku}`,
		);
	}
	await relink(
		tx,
		j,
		"repair_parts.product_id",
		source.id,
		target.id,
		"repair parts",
	);
}

// Kits and tool sets holding the source hold the target instead, as many
// as both together where they held both.
async function moveParts(tx: Db, j: Journal, source: Product, target: Product) {
	const holding = await tx
		.select({
			parentId: productComponents.parentProductId,
			parent: products.sku,
			quantity: productComponents.quantity,
		})
		.from(productComponents)
		.innerJoin(products, eq(products.id, productComponents.parentProductId))
		.where(eq(productComponents.componentProductId, source.id));
	for (const h of holding) {
		const [theirs] = await tx
			.select({ quantity: productComponents.quantity })
			.from(productComponents)
			.where(
				and(
					eq(productComponents.parentProductId, h.parentId),
					eq(productComponents.componentProductId, target.id),
				),
			);
		if (!theirs) continue;
		await drop(
			tx,
			j,
			"product_components.component_product_id",
			and(
				eq(productComponents.parentProductId, h.parentId),
				eq(productComponents.componentProductId, source.id),
			),
		);
		await addTo(
			tx,
			j,
			"product_components.component_product_id",
			target.id,
			[h.parentId],
			h.quantity,
		);
		j.conflicts.push(
			`${h.parent} held both: now ${theirs.quantity + h.quantity} × ${target.sku}`,
		);
	}
	await relink(
		tx,
		j,
		"product_components.component_product_id",
		source.id,
		target.id,
		"places it's a part",
	);
}

async function moveTransferLines(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
) {
	const mine = await tx
		.select()
		.from(transferLines)
		.where(eq(transferLines.productId, source.id));
	for (const line of mine) {
		const [theirs] = await tx
			.select()
			.from(transferLines)
			.where(
				and(
					eq(transferLines.transferId, line.transferId),
					eq(transferLines.productId, target.id),
				),
			);
		if (!theirs) continue;
		await drop(
			tx,
			j,
			"transfer_lines.product_id",
			eq(transferLines.id, line.id),
		);
		await addTo(
			tx,
			j,
			"transfer_lines.product_id",
			target.id,
			[theirs.id],
			line.quantity,
		);
		j.conflicts.push(
			`Transfer ${line.transferId} moved both: now ${theirs.quantity + line.quantity} × ${target.sku}`,
		);
	}
	await relink(
		tx,
		j,
		"transfer_lines.product_id",
		source.id,
		target.id,
		"transfer lines",
	);
}

// A refill target is a setting: where both have one, the target's stays.
async function moveShelfTargets(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
) {
	const mine = await tx
		.select({
			locationId: shelfTargets.locationId,
			location: locations.name,
			target: shelfTargets.target,
		})
		.from(shelfTargets)
		.innerJoin(locations, eq(locations.id, shelfTargets.locationId))
		.where(eq(shelfTargets.productId, source.id));
	for (const t of mine) {
		const [theirs] = await tx
			.select({ target: shelfTargets.target })
			.from(shelfTargets)
			.where(
				and(
					eq(shelfTargets.productId, target.id),
					eq(shelfTargets.locationId, t.locationId),
				),
			);
		if (!theirs) continue;
		await drop(
			tx,
			j,
			"shelf_targets.product_id",
			and(
				eq(shelfTargets.productId, source.id),
				eq(shelfTargets.locationId, t.locationId),
			),
		);
		j.conflicts.push(
			`Refill target at ${t.location}: kept ${target.sku}'s ${theirs.target}, dropped ${source.sku}'s ${t.target}`,
		);
	}
	await relink(
		tx,
		j,
		"shelf_targets.product_id",
		source.id,
		target.id,
		"refill targets",
	);
}
