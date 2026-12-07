import { eq } from "drizzle-orm";
import type { Db } from "#/db/client";
import { productMerges } from "#/db/schema";
import { ProductError } from "../details";
import { blockers, lockPair } from "./checks";
import { settleProducts } from "./fields";
import { newJournal } from "./journal";
import { moveRows, settleListings } from "./rows";
import { moveStock } from "./stock";
import type { MergeSummary } from "./types";

// Merging a product into another: a duplicate (CA-D200 and CAN-D200), or one
// a sync made from a listing whose SKU was fixed. Everything the source owns
// moves to the target, its stock and value join the target's, and the
// source is archived pointing at it, its SKU now the target's alias. All in
// one transaction, journaled so undoMerge can reverse it.
//
// A dry run is the real merge, rolled back: what it reports is exactly what
// applying does, and none of it is kept. The ids it drew stay used, as any
// rolled-back insert's do; nothing reads meaning into their gaps. Refusals
// (checks.ts) come the same way from both.

export type MergeResult = MergeSummary & {
	// The merge to undo; null on a dry run, which kept nothing.
	mergeId: number | null;
};

class RolledBack extends Error {
	constructor(readonly summary: MergeSummary) {
		super("Dry run");
	}
}

export async function mergeProducts(
	db: Db,
	input: { source: string; target: string; dryRun: boolean },
): Promise<MergeResult> {
	try {
		return await db.transaction(async (tx) => {
			const { source, target } = await lockPair(tx, input.source, input.target);
			const why = await blockers(tx, source, target);
			if (why.length > 0)
				throw new ProductError(
					`Can't merge ${source.sku} into ${target.sku}: ${why.join("; ")}`,
				);
			const [record] = await tx
				.insert(productMerges)
				.values({
					sourceId: source.id,
					targetId: target.id,
					sourceSku: source.sku,
					summary: {} as MergeSummary,
					journal: [],
				})
				.returning({ id: productMerges.id });
			const j = newJournal();
			// Before the source is marked merged, which sends its stock moves
			// to the target.
			const { stock, cost } = await moveStock(tx, j, source, target);
			await moveRows(tx, j, source, target);
			const filled = await settleProducts(tx, j, source, target, record.id);
			await settleListings(tx, j, target);
			const summary: MergeSummary = {
				source: { id: source.id, sku: source.sku },
				target: { id: target.id, sku: target.sku },
				moved: [...j.moved].map(([what, count]) => ({ what, count })),
				stock,
				cost,
				filled,
				conflicts: j.conflicts,
				kept: [
					`${source.sku}'s stock history, cost history, and counts, on its own page; its sales count toward ${target.sku}'s reordering`,
					...j.kept,
				],
				alias: source.sku,
			};
			const batch = j.steps.find((s) => s.kind === "stock");
			await tx
				.update(productMerges)
				.set({
					summary,
					journal: j.steps,
					batchId: batch?.kind === "stock" ? batch.batchId : null,
				})
				.where(eq(productMerges.id, record.id));
			if (input.dryRun) throw new RolledBack(summary);
			return { ...summary, mergeId: record.id };
		});
	} catch (error) {
		if (error instanceof RolledBack) return { ...error.summary, mergeId: null };
		throw error;
	}
}
