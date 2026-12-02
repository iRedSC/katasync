import { and, eq } from "drizzle-orm";
import type { Db } from "#/db/client";
import { locations } from "#/db/schema";
import { readQuantityMode } from "#/inventory/commitments";
import { brokenPromises } from "#/inventory/commitments-shelves";
import { isOurs } from "#/inventory/locations";
import { mergedAway } from "#/products/merged";
import {
	assertPositiveInteger,
	LedgerError,
	lockStockProducts,
	postMovements,
	type StockLevel,
} from "./ledger/post";

// Units booked under the wrong product moved to the right one, on the same
// shelf: a mislabeled box, or a listing that made a stand-in product. One
// batch takes them off one and puts them on the other, each line with its
// own reason (product_move_out, product_move_in), so it never shows as a
// count or a variance, and undo_stock_change puts both back together. No
// cost moves: each keeps its average, as counts do, since the units are the
// other product's and cost what it costs.
//
// The source may be archived (a stand-in made by mistake can hold stock
// still); the destination must be carried. Neither can be merged (its stock
// is the product it became), nor a tool set, which has no stock of its own,
// and the source can't go below zero or give up units promised to orders.

export async function moveToProduct(
	db: Db,
	input: {
		fromProductId: number;
		toProductId: number;
		locationId: number;
		quantity: number;
		reason: string;
		reference?: string;
	},
): Promise<{
	batchId: string;
	from: { sku: string; onHand: number };
	to: { sku: string; onHand: number };
}> {
	assertPositiveInteger(input.quantity);
	const reason = input.reason.trim();
	if (reason === "")
		throw new LedgerError("Say why, e.g. mislabeled, so the move reads right");
	if (input.fromProductId === input.toProductId)
		throw new LedgerError("Pick another product to move them to");

	return db.transaction(async (tx) => {
		const [location] = await tx
			.select({ name: locations.name })
			.from(locations)
			.where(and(eq(locations.id, input.locationId), isOurs));
		if (!location)
			throw new LedgerError("Stock moves between products on our own shelves");
		const mode = await readQuantityMode(tx);
		const locked = await lockStockProducts(tx, [
			input.fromProductId,
			input.toProductId,
		]);
		const from = locked.find((p) => p.id === input.fromProductId);
		const to = locked.find((p) => p.id === input.toProductId);
		if (!from || !to) throw new LedgerError("Unknown stock product");
		// Posting would land on the product it became, past these checks.
		for (const [p, way] of [
			[from, "from"],
			[to, "to"],
		] as const) {
			const merged = await mergedAway(tx, p);
			if (merged)
				throw new LedgerError(
					`${merged.said}; move them ${way} ${merged.into}`,
				);
		}
		for (const p of [from, to])
			if (p.kind === "bundle")
				throw new LedgerError(
					`${p.sku} is a tool set, with no stock of its own; move its parts`,
				);
		if (to.archivedAt)
			throw new LedgerError(`${to.sku} is archived; restore it first`);

		const promised = await brokenPromises(tx, mode, [
			{
				productId: from.id,
				locationId: input.locationId,
				quantity: input.quantity,
			},
		]);
		if (promised.length > 0)
			throw new LedgerError(
				`Can't move ${input.quantity} × ${from.sku}: they're promised to orders`,
			);

		const result = await postMovements(tx, {
			reference: input.reference,
			note: `${reason}: ${input.quantity} ${from.sku} to ${to.sku}`,
			lines: [
				{
					productId: from.id,
					locationId: input.locationId,
					delta: -input.quantity,
					reason: "product_move_out",
				},
				{
					productId: to.id,
					locationId: input.locationId,
					delta: input.quantity,
					reason: "product_move_in",
				},
			],
		});
		const level = (id: number) =>
			result.levels.find((l: StockLevel) => l.productId === id)?.onHand ?? 0;
		const left = level(from.id);
		if (left < 0)
			throw new LedgerError(
				`${location.name} has only ${left + input.quantity} × ${from.sku}; count it there if that's wrong`,
			);
		return {
			batchId: result.batchId,
			from: { sku: from.sku, onHand: left },
			to: { sku: to.sku, onHand: level(to.id) },
		};
	});
}
