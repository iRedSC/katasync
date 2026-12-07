import { and, eq, ne } from "drizzle-orm";
import type { Db } from "#/db/client";
import { locations, products, stockLevels } from "#/db/schema";
import { postMovements } from "#/inventory/ledger/post";
import { applyCost, type CostLine } from "#/inventory/valuation";
import type { Product } from "./checks";
import type { Journal } from "./journal";
import type { MergeSummary } from "./types";

// The source's stock joins the target's, shelf by shelf, as one ledger
// batch: what each shelf held adds to the target's there (an oversold
// shelf's shortfall too), and the source's shelves end at 0. Movements are
// append-only, so this is how stock moves rather than rewriting the
// source's history. Undoing the merge gives back what the target still
// holds of it (undo.ts).
//
// Value follows the units. Those the target holds more of come in at the
// source's average and blend into the target's. Those that meet an
// oversold shelf were sold already: one product's sale there went out at
// its own average with nothing on the shelf to take it from (valuation.ts),
// so the difference between that and what the items cost goes on what's
// sold. Nothing is lost or counted twice.
export async function moveStock(
	tx: Db,
	j: Journal,
	source: Product,
	target: Product,
): Promise<Pick<MergeSummary, "stock" | "cost">> {
	const shelves = await tx
		.select({
			locationId: stockLevels.locationId,
			location: locations.name,
			onHand: stockLevels.onHand,
		})
		.from(stockLevels)
		.innerJoin(locations, eq(locations.id, stockLevels.locationId))
		.where(and(eq(stockLevels.productId, source.id), ne(stockLevels.onHand, 0)))
		.orderBy(locations.name);
	const before = new Map(
		(
			await tx
				.select({
					locationId: stockLevels.locationId,
					onHand: stockLevels.onHand,
				})
				.from(stockLevels)
				.where(eq(stockLevels.productId, target.id))
		).map((s) => [s.locationId, s.onHand]),
	);
	const cost = {
		source: source.unitCost,
		target: target.unitCost,
		after: target.unitCost,
		sold: 0,
	};
	if (shelves.length === 0) return { stock: [], cost };

	const both = shelves.map((s) => ({
		locationId: s.locationId,
		source: s.onHand,
		target: before.get(s.locationId) ?? 0,
	}));
	const split = splitUnits(both);
	const held = [...before.values()].reduce((n, h) => n + Math.max(0, h), 0);
	const costs = valueLines(source, target, held, split);
	const { batchId } = await postMovements(tx, {
		reference: `merge:${source.sku}:${target.sku}`,
		note: `${source.sku} merged into ${target.sku}`,
		costs,
		lines: shelves.flatMap((s) => [
			{
				productId: source.id,
				locationId: s.locationId,
				delta: -s.onHand,
				reason: "merge" as const,
			},
			{
				productId: target.id,
				locationId: s.locationId,
				delta: s.onHand,
				reason: "merge" as const,
			},
		]),
	});
	j.steps.push({
		kind: "stock",
		batchId,
		unitCost: source.unitCost,
		shelves: both,
	});
	const [after] = await tx
		.select({ unitCost: products.unitCost })
		.from(products)
		.where(eq(products.id, target.id));
	return {
		stock: shelves.map((s) => {
			const had = before.get(s.locationId) ?? 0;
			return {
				location: s.location,
				source: s.onHand,
				target: had,
				after: had + s.onHand,
			};
		}),
		cost: {
			...cost,
			after: after?.unitCost ?? null,
			sold: costs
				.filter((c) => c.units === 0 && c.share === 0)
				.reduce((n, c) => n + (c.value ?? 0), 0),
		},
	};
}

// How many more items a shelf of the target holds for the source's units
// there. Shelves hold none below 0 (heldOf), so of the source's items, those
// beyond this met the target's oversold shelf; and from an oversold source
// shelf it's below 0, the target's items it takes back.
export const addedOn = (s: { source: number; target: number }) =>
	Math.max(0, s.target + s.source) - Math.max(0, s.target);

// Where the units go, across shelves: `added` are items the target holds
// more of, `filled` the source's that met its oversold shelves, `usedUp`
// the target's that the source's oversold shelves take.
export function splitUnits(shelves: { source: number; target: number }[]) {
	let added = 0;
	let filled = 0;
	let usedUp = 0;
	for (const s of shelves) {
		const change = addedOn(s);
		if (s.source > 0) {
			added += change;
			filled += s.source - change;
		} else usedUp -= change;
	}
	return { added, filled, usedUp };
}

// `held` is what the target held before, on every shelf.
function valueLines(
	source: Product,
	target: Product,
	held: number,
	{ added, filled, usedUp }: ReturnType<typeof splitUnits>,
): CostLine[] {
	const from = source.unitCost;
	const to = target.unitCost;
	// What the target's items are worth once the source's join them, which
	// those used up leave at.
	const blended =
		from === null
			? to
			: applyCost(held, to, { units: added, value: added * from }).avgAfter;
	const lines: CostLine[] = [];
	const sold = (productId: number, value: number, note: string) => {
		if (value !== 0)
			lines.push({ productId, kind: "merge", units: 0, value, share: 0, note });
	};
	if (from !== null && added + filled > 0)
		lines.push({
			productId: source.id,
			kind: "merge",
			units: -(added + filled),
			value: -(added + filled) * from,
			note: `Merged into ${target.sku}`,
		});
	if (from !== null && added > 0)
		lines.push({
			productId: target.id,
			kind: "merge",
			units: added,
			value: added * from,
			note: `Merged from ${source.sku}`,
		});
	if (from !== null && filled > 0) {
		if (to !== null)
			sold(
				target.id,
				filled * (from - to),
				`${filled} of ${source.sku} filled oversold shelves`,
			);
		// No average to have sold them at: they went out with no cost, and
		// take this one as their first (valuation.ts).
		else if (added === 0)
			lines.push({
				productId: target.id,
				kind: "merge",
				units: 0,
				value: filled * from,
				perItem: from,
				note: `${filled} of ${source.sku} filled oversold shelves`,
			});
	}
	if (from !== null && blended !== null && usedUp > 0)
		sold(
			target.id,
			usedUp * (blended - from),
			`${source.sku}'s oversold shelves took ${usedUp}`,
		);
	return lines;
}
