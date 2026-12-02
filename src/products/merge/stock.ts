import { and, eq, ne } from "drizzle-orm";
import type { Db } from "#/db/client";
import { locations, products, stockLevels } from "#/db/schema";
import { postMovements } from "#/inventory/ledger/post";
import type { CostLine } from "#/inventory/valuation";
import type { Product } from "./checks";
import type { Journal } from "./journal";
import type { MergeSummary } from "./types";

// The source's stock joins the target's, shelf by shelf, as one ledger
// batch: what each shelf held adds to the target's there (an oversold
// shelf's shortfall too), and the source's shelves end at 0. Its value goes
// with it at its average cost, so the target's average blends the two.
// Movements are append-only, so this is how stock moves rather than
// rewriting the source's history. Undoing the merge undoes this batch.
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
	};
	if (shelves.length === 0) return { stock: [], cost };

	const held = shelves.reduce((n, s) => n + Math.max(0, s.onHand), 0);
	const costs: CostLine[] =
		held > 0 && source.unitCost !== null
			? [
					{
						productId: source.id,
						kind: "merge",
						units: -held,
						value: -held * source.unitCost,
						note: `Merged into ${target.sku}`,
					},
					{
						productId: target.id,
						kind: "merge",
						units: held,
						value: held * source.unitCost,
						note: `Merged from ${source.sku}`,
					},
				]
			: [];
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
	j.steps.push({ kind: "stock", batchId });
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
		cost: { ...cost, after: after?.unitCost ?? null },
	};
}
