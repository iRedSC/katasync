import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	costEntries,
	movements,
	productComponents,
	products,
	stockLevels,
} from "#/db/schema";
import { type CostLine, postBatchCosts } from "#/inventory/valuation";

export class LedgerError extends Error {
	name = "LedgerError";
}

type MovementReason = (typeof movements.$inferInsert)["reason"];

export type MovementLine = {
	productId: number;
	locationId: number;
	delta: number;
	reason: MovementReason;
};

export type StockLevel = {
	productId: number;
	locationId: number;
	onHand: number;
};

// The only way stock changes. Inserts the movements and updates stock_levels in
// one transaction, so the two can't drift apart. `costs` is the value that
// moves with them where it isn't the average (src/inventory/valuation.ts),
// kept with the batch so undoing it takes that value back out.
export async function postMovements(
	db: Db,
	input: {
		lines: MovementLine[];
		reference?: string;
		note?: string;
		costs?: CostLine[];
	},
): Promise<{ batchId: string; levels: StockLevel[] }> {
	const { lines } = input;
	if (lines.length === 0) throw new LedgerError("No movement lines");

	const seen = new Set<string>();
	for (const line of lines) {
		// An opening balance of 0 is a record that the shelf was empty.
		if (
			!Number.isInteger(line.delta) ||
			(line.delta === 0 && line.reason !== "opening_balance")
		) {
			throw new LedgerError(
				`Delta must be a nonzero integer, got ${line.delta}`,
			);
		}
		// Twice for one reason is a mistake; a receipt can also write off
		// oversold stock on the same shelf (see postReceipt).
		const key = `${line.productId}:${line.locationId}:${line.reason}`;
		if (seen.has(key)) {
			throw new LedgerError(
				`Product ${line.productId} appears twice at location ${line.locationId}`,
			);
		}
		seen.add(key);
	}

	return db.transaction(async (tx) => {
		const { lines, costs, locked } = await ontoMerged(
			tx,
			input.lines,
			input.costs ?? [],
		);
		const bundles = locked.filter((product) => product.kind === "bundle");
		if (bundles.length > 0) {
			throw new LedgerError(
				`Bundles have no stock of their own: ${bundles.map((b) => b.sku).join(", ")}`,
			);
		}

		const batchId = crypto.randomUUID();
		await postBatchCosts(tx, costs, batchId);
		await tx.insert(movements).values(
			lines.map((line) => ({
				...line,
				batchId,
				reference: input.reference,
				note: input.note,
			})),
		);

		// Update rows in a fixed order so concurrent batches lock them in the same
		// order and can't deadlock. The upsert locks each row until commit.
		const ordered = [...lines].sort(
			(a, b) => a.productId - b.productId || a.locationId - b.locationId,
		);
		const levels: StockLevel[] = [];
		for (const line of ordered) {
			const [level] = await tx
				.insert(stockLevels)
				.values({
					productId: line.productId,
					locationId: line.locationId,
					onHand: line.delta,
				})
				.onConflictDoUpdate({
					target: [stockLevels.productId, stockLevels.locationId],
					set: { onHand: sql`${stockLevels.onHand} + ${line.delta}` },
				})
				.returning();
			levels.push(level);
		}
		return { batchId, levels };
	});
}

// Locks the products the lines and costs name and returns them, with any
// naming a merged product (products.mergedIntoId) moved onto the product it
// was merged into: a pre-merge sale cancelled, or a count undone, lands
// where the merge put that stock, so a merged product never holds any
// again. Lines that meet on one shelf for one reason add up, and drop out
// if that comes to nothing. Merging locks the product it merges, so once
// locked here none of them can be merged before this commits.
async function ontoMerged(
	tx: Db,
	lines: MovementLine[],
	costs: CostLine[],
): Promise<{
	lines: MovementLine[];
	costs: CostLine[];
	locked: (typeof products.$inferSelect)[];
}> {
	for (;;) {
		const locked = await lockStockProducts(tx, [
			...lines.map((line) => line.productId),
			...costs.map((cost) => cost.productId),
		]);
		const into = new Map(
			locked.flatMap((p) =>
				p.mergedIntoId === null ? [] : [[p.id, p.mergedIntoId] as const],
			),
		);
		if (into.size === 0) return { lines, costs, locked };
		const onto = (id: number) => into.get(id) ?? id;
		const summed = new Map<string, MovementLine>();
		for (const line of lines) {
			const productId = onto(line.productId);
			const key = `${productId}:${line.locationId}:${line.reason}`;
			const had = summed.get(key);
			summed.set(key, {
				...line,
				productId,
				delta: (had?.delta ?? 0) + line.delta,
			});
		}
		lines = [...summed.values()].filter(
			(line) => line.delta !== 0 || line.reason === "opening_balance",
		);
		if (lines.length === 0)
			throw new LedgerError("Nothing moves once merged products are mapped");
		costs = costs.map((cost) => ({
			...cost,
			productId: onto(cost.productId),
		}));
	}
}

export async function lockStockProducts(db: Db, productIds: number[]) {
	const ids = [...new Set(productIds)].sort((left, right) => left - right);
	if (ids.length === 0) return [];
	const rows = await db
		.select()
		.from(products)
		.where(inArray(products.id, ids))
		.orderBy(products.id)
		.for("update");
	if (rows.length !== ids.length)
		throw new LedgerError("Unknown stock product");
	return rows;
}

export async function batchProductIds(db: Db, batchIds: string[]) {
	if (batchIds.length === 0) return [];
	const entries = await db
		.select({ productId: movements.productId })
		.from(movements)
		.where(inArray(movements.batchId, batchIds))
		.union(
			db
				.select({ productId: costEntries.productId })
				.from(costEntries)
				.where(inArray(costEntries.batchId, batchIds)),
		);
	return entries.map((entry) => entry.productId);
}

export async function lockBatchProducts(
	db: Db,
	batchIds: string[],
	additionalProductIds: number[] = [],
) {
	return lockStockProducts(db, [
		...(await batchProductIds(db, batchIds)),
		...additionalProductIds,
	]);
}

// Takes back stock moves made before a product became a tool set
// (src/products/kind.ts): it has no shelf of its own now, so a unit of it
// means its parts. Lines naming one become its parts, merged with any for
// the same shelf, and its value stays behind, so the parts come and go at
// their averages. Locks the lines' products and parts first, so the recipe
// it reads can't change before the caller posts.
export async function asStocked(
	db: Db,
	lines: MovementLine[],
	costs: CostLine[] = [],
) {
	const { products: locked, recipes } = await lockRecipes(
		db,
		lines.map((line) => line.productId),
		costs.map((cost) => cost.productId),
	);
	const sets = new Set(
		locked.filter((p) => p.kind === "bundle").map((p) => p.id),
	);
	if (sets.size === 0) return { lines, costs };
	const merged = new Map<string, MovementLine>();
	for (const line of lines) {
		const units = sets.has(line.productId)
			? (recipes.get(line.productId) ?? []).map((part) => ({
					...line,
					productId: part.productId,
					delta: line.delta * part.quantity,
				}))
			: [line];
		for (const unit of units) {
			const key = `${unit.productId}:${unit.locationId}:${unit.reason}`;
			const seen = merged.get(key);
			merged.set(
				key,
				seen ? { ...seen, delta: seen.delta + unit.delta } : unit,
			);
		}
	}
	return {
		lines: [...merged.values()].filter(
			(line) => line.delta !== 0 || line.reason === "opening_balance",
		),
		costs: costs.filter((cost) => !sets.has(cost.productId)),
	};
}

export async function lockRecipe(
	db: Db,
	parentProductId: number,
	additionalProductIds: number[] = [],
) {
	const { recipes, products: locked } = await lockRecipes(
		db,
		[parentProductId],
		additionalProductIds,
	);
	const parent = locked.find((product) => product.id === parentProductId);
	if (!parent) throw new LedgerError(`Unknown product ${parentProductId}`);
	return {
		parent,
		recipe: recipes.get(parentProductId) ?? [],
		products: locked,
	};
}

export async function lockRecipes(
	db: Db,
	parentProductIds: number[],
	additionalProductIds: number[] = [],
) {
	const ids = [...new Set(parentProductIds)].sort(
		(left, right) => left - right,
	);
	const before = await recipesOf(db, ids);
	const locked = await lockStockProducts(db, [
		...ids,
		...before.map((part) => part.productId),
		...additionalProductIds,
	]);
	// A recipe that changed while this waited is fine as long as every part it
	// names is locked: the parents are locked now, so it can't change again.
	const current = await recipesOf(db, ids);
	const lockedIds = new Set(locked.map((product) => product.id));
	if (current.some((part) => !lockedIds.has(part.productId)))
		throw new LedgerError("The recipe changed; try again");
	const recipes = new Map<number, { productId: number; quantity: number }[]>();
	for (const part of current) {
		const parts = recipes.get(part.parentProductId) ?? [];
		parts.push({ productId: part.productId, quantity: part.quantity });
		recipes.set(part.parentProductId, parts);
	}
	return { products: locked, recipes };
}

async function recipesOf(db: Db, parentProductIds: number[]) {
	if (parentProductIds.length === 0) return [];
	return db
		.select({
			parentProductId: productComponents.parentProductId,
			productId: productComponents.componentProductId,
			quantity: productComponents.quantity,
		})
		.from(productComponents)
		.where(inArray(productComponents.parentProductId, parentProductIds))
		.orderBy(
			productComponents.parentProductId,
			productComponents.componentProductId,
		);
}

export async function getRecipe(db: Db, parentProductId: number) {
	return db
		.select({
			productId: productComponents.componentProductId,
			quantity: productComponents.quantity,
		})
		.from(productComponents)
		.where(eq(productComponents.parentProductId, parentProductId));
}

export async function getProduct(db: Db, productId: number) {
	const [sku] = await db
		.select()
		.from(products)
		.where(eq(products.id, productId));
	if (!sku) throw new LedgerError(`Unknown product ${productId}`);
	return sku;
}

export function assertPositiveInteger(quantity: number) {
	if (!Number.isInteger(quantity) || quantity <= 0) {
		throw new LedgerError(
			`Quantity must be a positive integer, got ${quantity}`,
		);
	}
}
