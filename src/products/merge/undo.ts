import {
	and,
	desc,
	eq,
	inArray,
	isNull,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	listings,
	locations,
	productBulkPrices,
	productMerges,
	products,
	stockLevels,
	suppliers,
} from "#/db/schema";
import { committedUnits, readQuantityMode } from "#/inventory/commitments";
import { isUndone, type MovementLine, undoBatch } from "#/inventory/ledger";
import { lockStockProducts } from "#/inventory/ledger/post";
import type { CostLine } from "#/inventory/valuation";
import { ProductError } from "../details";
import { lockSku, skuHolder } from "../sku";
import { asRow, fieldsOf } from "./fields";
import { propOf, restoreRows } from "./journal";
import { type RefName, refOf } from "./refs";
import { addedOn } from "./stock";
import type { Key, MergeStep, ProductFields } from "./types";

// Undoing a merge replays its journal backwards: rows moved go back, rows
// dropped come back as they were, quantities added come off, the source
// gets its SKU, group, and shelves back and is carried again (if it was
// before). Whatever changed since is left as it is now and said: a listing
// relinked since stays where it was put, a field edited since keeps the
// edit, a SKU, barcode, or variant label another product took since stays
// its, terms given bulk prices since stay with the target, and stock the
// target sold or promised since stays sold. Nothing changed since can make
// the undo fail as a whole, and nothing it puts back breaks what's true
// now. A chain undoes newest first: a target merged on since must have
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
	// Suppliers whose terms stay with the target: bulk prices were added to
	// them since, which hang off them there.
	pinned: Set<number>;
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
			await giveBackStock(tx, step, u);
			return;
		case "settled":
			await unsettle(tx, step, u);
			return;
		case "inserted": {
			const r = refOf(step.ref);
			const keys =
				step.ref === "product_bulk_prices.product_id"
					? await withoutLaterTiers(tx, step.keys, u)
					: step.keys;
			if (keys.length > 0)
				await tx
					.delete(r.table)
					.where(and(eq(r.column, to), keysAre(step.ref, keys)));
			return;
		}
		case "relink": {
			const r = refOf(step.ref);
			const keys =
				step.ref === "product_suppliers.product_id"
					? await unpinnedTerms(tx, step.keys, u)
					: step.keys;
			let back = 0;
			for (let i = 0; i < keys.length; i += CHUNK) {
				const rows = await tx
					.update(r.table)
					.set({ [propOf(r.table, r.column)]: from } as never)
					.where(
						and(eq(r.column, to), keysAre(step.ref, keys.slice(i, i + CHUNK))),
					)
					.returning({ one: sql`1` });
				back += rows.length;
			}
			if (back < keys.length)
				problems.push(
					`${tableWords(step.ref)}: ${keys.length - back} changed since and stayed`,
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
			// The source's bulk prices on terms that stay with the target are
			// there already, as the copies the merge made.
			const rows =
				step.ref === "product_bulk_prices.product_id"
					? step.rows.filter((r) => !u.pinned.has(Number(r.supplier_id)))
					: step.rows;
			const missed = await restoreRows(tx, step.ref, rows);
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

// Each field goes back only if it still says what the merge set, and only
// if no other product took the value since: a SKU (any capitals, aliases
// too, under the SKU lock), a barcode, or a label in its variant group.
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
	const name = names.get(now.id) ?? now.sku;
	const fields = Object.keys(step.after) as (keyof ProductFields)[];
	const current = fieldsOf(now, fields);
	const back: ProductFields = {};
	const edited: string[] = [];
	for (const f of fields)
		if (current[f] === step.after[f])
			Object.assign(back, { [f]: step.before[f] });
		else edited.push(f);
	if (back.sku !== undefined) {
		await lockSku(tx, back.sku);
		const holder = await skuHolder(tx, back.sku, now.id);
		if (holder) {
			problems.push(
				`${holder.kind === "product" ? `${holder.sku} has` : `${holder.of} has`} ${back.sku} since; ${name} stays ${now.sku}`,
			);
			delete back.sku;
		}
	}
	if (back.barcode != null) {
		const [taken] = await tx
			.select({ sku: products.sku })
			.from(products)
			.where(and(eq(products.barcode, back.barcode), ne(products.id, now.id)));
		if (taken) {
			problems.push(
				`${taken.sku} has barcode ${back.barcode} since; ${name} doesn't get it back`,
			);
			delete back.barcode;
		}
	}
	await restoreGroup(tx, now, back, name, problems);
	if (edited.length > 0)
		problems.push(
			`${name}'s ${edited.map(words).join(", ")} changed since and stayed`,
		);
	if (Object.keys(back).length > 0)
		await tx.update(products).set(asRow(back)).where(eq(products.id, now.id));
}

// A place in a variant group comes back only if its label is still free
// there, and a label only with a group to be in.
async function restoreGroup(
	tx: Db,
	now: typeof products.$inferSelect,
	back: ProductFields,
	name: string,
	problems: string[],
) {
	if (!("groupId" in back) && !("variantName" in back)) return;
	const groupId = "groupId" in back ? (back.groupId ?? null) : now.groupId;
	const label =
		"variantName" in back ? (back.variantName ?? null) : now.variantName;
	if (groupId !== null && label !== null) {
		const [taken] = await tx
			.select({ sku: products.sku })
			.from(products)
			.where(
				and(
					eq(products.groupId, groupId),
					sql`lower(${products.variantName}) = lower(${label})`,
					ne(products.id, now.id),
				),
			);
		if (taken) {
			problems.push(
				`${taken.sku} is ${label} in its variant group since; ${name} stays out of it`,
			);
			delete back.groupId;
			delete back.variantName;
		}
	} else if (groupId === null && label !== null) {
		problems.push(`${name} stays in its variant group, its label is ${label}`);
		delete back.groupId;
	}
}

// Of the bulk prices the merge copied onto the target's terms, those it
// can take off: not on terms given bulk prices of their own since, which
// stay with the target whole (unpinnedTerms).
async function withoutLaterTiers(tx: Db, keys: Key[], u: Undoing) {
	const made = new Set(keys.map(([s, q]) => `${s}:${q}`));
	const tiers = await tx
		.select({
			supplierId: productBulkPrices.supplierId,
			minQuantity: productBulkPrices.minQuantity,
		})
		.from(productBulkPrices)
		.where(
			and(
				eq(productBulkPrices.productId, u.to),
				inArray(
					productBulkPrices.supplierId,
					keys.map(([s]) => Number(s)),
				),
			),
		);
	const later = new Set(
		tiers
			.filter((t) => !made.has(`${t.supplierId}:${t.minQuantity}`))
			.map((t) => t.supplierId),
	);
	return keys.filter(([s]) => !later.has(Number(s)));
}

// Supplier terms the merge moved can go back unless bulk prices hang off
// them on the target now. Those stay with it, bulk prices and all: moving
// the terms would strand the prices, and a copy would guess which of the
// target's changes since were meant for the source.
async function unpinnedTerms(tx: Db, keys: Key[], u: Undoing) {
	const ids = keys.map(([s]) => Number(s));
	const pinned = await tx
		.selectDistinct({
			supplierId: productBulkPrices.supplierId,
			name: suppliers.name,
		})
		.from(productBulkPrices)
		.innerJoin(suppliers, eq(suppliers.id, productBulkPrices.supplierId))
		.where(
			and(
				eq(productBulkPrices.productId, u.to),
				inArray(productBulkPrices.supplierId, ids),
			),
		)
		.orderBy(suppliers.name);
	for (const p of pinned) {
		u.pinned.add(p.supplierId);
		u.problems.push(
			`${p.name}'s terms stay with ${u.names.get(u.to)}, bulk prices were added to them since`,
		);
	}
	return keys.filter(([s]) => !u.pinned.has(Number(s)));
}

// The listings the merge settled wait on their SKU change again, where
// they still sell the target with the same channel SKU and nothing settled
// or changed them since.
async function unsettle(
	tx: Db,
	step: Extract<MergeStep, { kind: "settled" }>,
	u: Undoing,
) {
	let back = 0;
	for (const l of step.listings) {
		const rows = await tx
			.update(listings)
			.set({
				skuChangedAt: sql`${l.skuChangedAt}::timestamptz`,
				skuChangedFrom: l.skuChangedFrom,
			})
			.where(
				and(
					eq(listings.id, l.id),
					eq(listings.productId, u.to),
					isNull(listings.skuChangedAt),
					sql`${listings.externalSku} is not distinct from ${l.externalSku}`,
				),
			)
			.returning({ one: sql`1` });
		back += rows.length;
	}
	if (back < step.listings.length)
		u.problems.push(
			`listings: ${step.listings.length - back} SKU changes changed since and stay settled`,
		);
}

// The source's stock comes back from the target, shelf by shelf, but only
// what the target still has of it free: units it sold or promised since,
// and the source's that filled its oversold shelf, were sold, and giving
// them back would make them available twice. A source's shortfall stays
// with the target too: handing it back would give the target units
// nobody can find. Value comes back at the average it left at.
async function giveBackStock(
	tx: Db,
	step: Extract<MergeStep, { kind: "stock" }>,
	u: Undoing,
) {
	const { from, to, problems } = u;
	if (await isUndone(tx, step.batchId)) {
		problems.push("its stock move was already undone on its own");
		return;
	}
	const source = u.names.get(from);
	const target = u.names.get(to);
	const shelves = await tx
		.select({ locationId: stockLevels.locationId, onHand: stockLevels.onHand })
		.from(stockLevels)
		.where(eq(stockLevels.productId, to));
	const now = new Map(shelves.map((s) => [s.locationId, s]));
	const promised =
		(await readQuantityMode(tx)) === "committed"
			? ((await committedUnits(tx, [to])).get(to) ?? 0)
			: 0;
	let free = Math.max(
		0,
		shelves.reduce((n, s) => n + Math.max(0, s.onHand), 0) - promised,
	);
	const lines: MovementLine[] = [];
	let units = 0;
	const named = await tx
		.select({ id: locations.id, name: locations.name })
		.from(locations)
		.where(
			inArray(
				locations.id,
				step.shelves.map((s) => s.locationId),
			),
		);
	const where = new Map(named.map((l) => [l.id, l.name]));
	const sorted = [...step.shelves].sort((a, b) =>
		(where.get(a.locationId) ?? "").localeCompare(
			where.get(b.locationId) ?? "",
		),
	);
	for (const s of sorted) {
		const at = where.get(s.locationId) ?? String(s.locationId);
		if (s.source < 0) {
			problems.push(
				`${at}: ${source}'s shortfall of ${-s.source} stays with ${target}`,
			);
			continue;
		}
		const added = addedOn(s);
		const x = Math.min(
			added,
			Math.max(0, now.get(s.locationId)?.onHand ?? 0),
			free,
		);
		free -= x;
		units += x;
		if (x > 0)
			lines.push(
				{ productId: to, locationId: s.locationId, delta: -x, reason: "merge" },
				{
					productId: from,
					locationId: s.locationId,
					delta: x,
					reason: "merge",
				},
			);
		if (s.source > added)
			problems.push(
				`${at}: ${s.source - added} of ${source} stay with ${target}, they filled its oversold shelf`,
			);
		if (added > x)
			problems.push(
				`${at}: ${added - x} of ${source} stay with ${target}, sold or promised since`,
			);
	}
	if (lines.length === 0) return;
	const costs: CostLine[] =
		step.unitCost === null
			? []
			: [
					{
						productId: from,
						kind: "undo",
						units,
						value: units * step.unitCost,
						note: `Unmerged from ${target}`,
					},
					{
						productId: to,
						kind: "undo",
						units: -units,
						value: -units * step.unitCost,
						note: `Unmerged ${source}`,
					},
				];
	await undoBatch(tx, step.batchId, { lines, costs });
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
		const undoing: Undoing = {
			from: merge.sourceId,
			to: merge.targetId,
			names,
			problems,
			pinned: new Set(),
		};
		for (const step of [...merge.journal].reverse())
			await reverse(tx, step, undoing);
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
