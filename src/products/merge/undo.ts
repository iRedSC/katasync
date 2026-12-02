import { and, desc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { productMerges, products } from "#/db/schema";
import { isUndone, undoBatch } from "#/inventory/ledger";
import { lockStockProducts } from "#/inventory/ledger/post";
import { ProductError } from "../details";
import { asRow, fieldsOf } from "./fields";
import { propOf, restoreRows } from "./journal";
import { type RefName, refOf } from "./refs";
import type { Key, MergeStep, ProductFields } from "./types";

// Undoing a merge replays its journal backwards: rows moved go back, rows
// dropped come back as they were, quantities added come off, the source
// gets its SKU, group, and shelves back and is carried again (if it was
// before). Whatever changed since is left as it is now and said: a listing
// relinked since stays where it was put, a field edited since keeps the
// edit. A chain undoes newest first: a target merged on since must have
// that merge undone before this one.

// The live merge of the product with this SKU, as it was before merging
// (the target's alias now) or as it is (its merged SKU).
export async function liveMergeOf(db: Db, sku: string) {
	const [found] = await db
		.select({ id: productMerges.id })
		.from(productMerges)
		.innerJoin(products, eq(products.id, productMerges.sourceId))
		.where(
			and(
				isNull(productMerges.undoneAt),
				or(
					eq(productMerges.sourceSku, sku.trim()),
					eq(products.sku, sku.trim()),
				),
			),
		)
		.orderBy(desc(productMerges.id))
		.limit(1);
	if (!found) throw new ProductError(`${sku} isn't merged into anything`);
	return found.id;
}

const CHUNK = 1000;

function keysAre(name: RefName, keys: Key[]): SQL {
	const r = refOf(name);
	if (r.key.length === 1)
		return inArray(
			r.key[0],
			keys.map((k) => k[0]),
		);
	return or(
		...keys.map((k) => and(...r.key.map((c, i) => eq(c, k[i])))),
	) as SQL;
}

type Undoing = {
	from: number;
	to: number;
	// The products' SKUs as people know them: the source's from before.
	names: Map<number, string>;
	problems: string[];
};

// A table as words, for saying what couldn't go back.
const tableWords = (ref: RefName) =>
	ref.startsWith("purchase_order_moved_parts")
		? "parts skipped on POs"
		: ref.split(".")[0].replaceAll("_", " ");

const words = (field: string) =>
	field.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`);

async function reverse(tx: Db, step: MergeStep, u: Undoing) {
	const { from, to, problems } = u;
	switch (step.kind) {
		case "stock":
			if (await isUndone(tx, step.batchId))
				problems.push("its stock move was already undone on its own");
			else await undoBatch(tx, step.batchId);
			return;
		case "inserted": {
			const r = refOf(step.ref);
			await tx
				.delete(r.table)
				.where(and(eq(r.column, to), keysAre(step.ref, step.keys)));
			return;
		}
		case "relink": {
			const r = refOf(step.ref);
			let back = 0;
			for (let i = 0; i < step.keys.length; i += CHUNK) {
				const rows = await tx
					.update(r.table)
					.set({ [propOf(r.table, r.column)]: from } as never)
					.where(
						and(
							eq(r.column, to),
							keysAre(step.ref, step.keys.slice(i, i + CHUNK)),
						),
					)
					.returning({ one: sql`1` });
				back += rows.length;
			}
			if (back < step.keys.length)
				problems.push(
					`${tableWords(step.ref)}: ${step.keys.length - back} changed since and stayed`,
				);
			return;
		}
		case "added": {
			const r = refOf(step.ref);
			if (!r.amount) return;
			const rows = await tx
				.update(r.table)
				.set({
					[propOf(r.table, r.amount)]: sql`${r.amount} - ${step.amount}`,
				} as never)
				.where(
					and(
						eq(r.column, to),
						keysAre(step.ref, [step.key]),
						sql`${r.amount} > ${step.amount}`,
					),
				)
				.returning({ one: sql`1` });
			if (rows.length === 0)
				problems.push(
					`${tableWords(step.ref)}: couldn't take ${step.amount} back off, it changed since`,
				);
			return;
		}
		case "dropped": {
			const missed = await restoreRows(tx, step.ref, step.rows);
			if (missed > 0)
				problems.push(
					`${tableWords(step.ref)}: ${missed} couldn't come back, their place was taken since`,
				);
			return;
		}
		case "product":
			await restoreFields(tx, step, u);
			return;
	}
}

// Each field goes back only if it still says what the merge set.
async function restoreFields(
	tx: Db,
	step: Extract<MergeStep, { kind: "product" }>,
	{ names, problems }: Undoing,
) {
	const [now] = await tx
		.select()
		.from(products)
		.where(eq(products.id, step.productId));
	if (!now) return;
	const fields = Object.keys(step.after) as (keyof ProductFields)[];
	const current = fieldsOf(now, fields);
	const back: ProductFields = {};
	const edited: string[] = [];
	for (const f of fields)
		if (current[f] === step.after[f])
			Object.assign(back, { [f]: step.before[f] });
		else edited.push(f);
	if (back.sku !== undefined) {
		const [taken] = await tx
			.select({ id: products.id })
			.from(products)
			.where(eq(products.sku, back.sku));
		if (taken) {
			problems.push(
				`another product took ${back.sku} since; it stays ${now.sku}`,
			);
			delete back.sku;
		}
	}
	if (edited.length > 0)
		problems.push(
			`${names.get(now.id) ?? now.sku}'s ${edited.map(words).join(", ")} changed since and stayed`,
		);
	if (Object.keys(back).length > 0)
		await tx.update(products).set(asRow(back)).where(eq(products.id, now.id));
}

export async function undoMerge(db: Db, mergeId: number) {
	return db.transaction(async (tx) => {
		const [merge] = await tx
			.select()
			.from(productMerges)
			.where(eq(productMerges.id, mergeId))
			.for("update");
		if (!merge) throw new ProductError(`No merge ${mergeId}`);
		if (merge.undoneAt) throw new ProductError("That merge was already undone");
		const locked = await lockStockProducts(tx, [
			merge.sourceId,
			merge.targetId,
		]);
		const target = locked.find((p) => p.id === merge.targetId);
		if (target?.mergedIntoId) {
			const [later] = await tx
				.select({ sku: productMerges.sourceSku, into: products.sku })
				.from(productMerges)
				.innerJoin(products, eq(products.id, productMerges.targetId))
				.where(
					and(
						eq(productMerges.sourceId, target.id),
						isNull(productMerges.undoneAt),
					),
				);
			throw new ProductError(
				`${later?.sku ?? target.sku} was merged into ${later?.into} since; undo that first`,
			);
		}
		const problems: string[] = [];
		const names = new Map([
			[merge.sourceId, merge.sourceSku],
			[merge.targetId, target?.sku ?? String(merge.targetId)],
		]);
		for (const step of [...merge.journal].reverse())
			await reverse(tx, step, {
				from: merge.sourceId,
				to: merge.targetId,
				names,
				problems,
			});
		await tx
			.update(productMerges)
			.set({ undoneAt: new Date() })
			.where(eq(productMerges.id, merge.id));
		return {
			sku: merge.sourceSku,
			target: target?.sku ?? String(merge.targetId),
			productIds: [merge.sourceId, merge.targetId],
			problems,
		};
	});
}
