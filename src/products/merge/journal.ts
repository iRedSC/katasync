import { and, eq, getTableColumns, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Db } from "#/db/client";
import { type RefName, refOf } from "./refs";
import type { Key, MergeStep } from "./types";

// The changes a merge makes, each written to the journal as it's made, so
// undoing can replay them backwards (undo.ts). Nothing here decides what
// moves; merge rules live in rows.ts.

export type Journal = {
	steps: MergeStep[];
	// Rows moved to the target, by what they are ("listings").
	moved: Map<string, number>;
	conflicts: string[];
	kept: string[];
};

export const newJournal = (): Journal => ({
	steps: [],
	moved: new Map(),
	conflicts: [],
	kept: [],
});

export const count = (j: Journal, what: string, n: number) => {
	if (n > 0) j.moved.set(what, (j.moved.get(what) ?? 0) + n);
};

// The TypeScript name of a column, which update().set() takes.
function propOf(table: PgTable, column: PgColumn) {
	for (const [prop, c] of Object.entries(getTableColumns(table)))
		if (c === column) return prop;
	throw new Error(`${column.name} isn't a column of its table`);
}

const keyColumns = (name: RefName) =>
	Object.fromEntries(refOf(name).key.map((c, i) => [`k${i}`, c]));

const asKey = (row: Record<string, unknown>) =>
	Object.keys(row)
		.sort()
		.map((k) => row[k] as string | number);

export const keyIs = (name: RefName, key: Key) =>
	and(...refOf(name).key.map((c, i) => eq(c, key[i]))) as SQL;

export const keysAre = (name: RefName, keys: Key[]) =>
	or(...keys.map((key) => keyIs(name, key))) as SQL;

export const productIs = (name: RefName, productId: number) =>
	eq(refOf(name).column, productId);

// Points the source's rows (those `where` also picks) at the target.
export async function relink(
	tx: Db,
	j: Journal,
	name: RefName,
	from: number,
	to: number,
	what: string,
	where?: SQL,
) {
	const r = refOf(name);
	const rows = await tx
		.update(r.table)
		.set({ [propOf(r.table, r.column)]: to } as never)
		.where(and(eq(r.column, from), where))
		.returning(keyColumns(name));
	const keys = (rows as Record<string, unknown>[]).map(asKey);
	if (keys.length > 0) j.steps.push({ kind: "relink", ref: name, keys });
	count(j, what, keys.length);
	return keys;
}

// Deletes rows, kept whole in the journal so undoing puts them back as
// they were.
export async function drop(
	tx: Db,
	j: Journal,
	name: RefName,
	where: SQL | undefined,
) {
	const r = refOf(name);
	if (!where) throw new Error(`Dropping from ${name} needs a condition`);
	const { rows } = (await tx.execute(
		sql`delete from ${r.table} where ${where} returning to_jsonb(${r.table}) as row`,
	)) as unknown as { rows: { row: Record<string, unknown> }[] };
	if (rows.length > 0)
		j.steps.push({ kind: "dropped", ref: name, rows: rows.map((r) => r.row) });
	return rows.map((r) => r.row);
}

// Adds to the amount (refs.ts) of the target's row found by `key`.
export async function addTo(
	tx: Db,
	j: Journal,
	name: RefName,
	to: number,
	key: Key,
	amount: number,
) {
	const r = refOf(name);
	if (!r.amount) throw new Error(`${name} has no amount to add to`);
	await tx
		.update(r.table)
		.set({
			[propOf(r.table, r.amount)]: sql`${r.amount} + ${amount}`,
		} as never)
		.where(and(eq(r.column, to), keyIs(name, key)));
	j.steps.push({ kind: "added", ref: name, key, amount });
}

// Records rows made for the target, found by their keys.
export function inserted(j: Journal, name: RefName, keys: Key[]) {
	if (keys.length > 0) j.steps.push({ kind: "inserted", ref: name, keys });
}

// Puts dropped rows back exactly, ids and all. One that can't come back
// now (its place was taken, or what it hangs off is gone) is left out and
// counted, each in its own savepoint so the rest still do.
export async function restoreRows(
	tx: Db,
	name: RefName,
	rows: Record<string, unknown>[],
) {
	const { table } = refOf(name);
	let missed = 0;
	for (const row of rows) {
		const back = await tx
			.transaction(async (sp) => {
				const { rows } = (await sp.execute(
					sql`insert into ${table} overriding system value select * from jsonb_populate_record(null::${table}, ${JSON.stringify(row)}::jsonb) on conflict do nothing returning 1 as one`,
				)) as unknown as { rows: unknown[] };
				return rows.length > 0;
			})
			.catch((error: unknown) => {
				if (violates(error)) return false;
				throw error;
			});
		if (!back) missed++;
	}
	return missed;
}

// A row breaking a key, unique index, or check: Postgres's integrity
// constraint errors, which drizzle wraps.
const violates = (error: unknown): boolean => {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string" && code.startsWith("23")) return true;
	const cause = (error as { cause?: unknown }).cause;
	return cause !== undefined && cause !== error && violates(cause);
};

export { propOf };
