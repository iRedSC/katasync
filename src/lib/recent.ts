import type { Db } from "#/db/client";

// What an expensive whole-catalog read returned, kept for a few minutes per
// database, so hovering down a list or a page reloading after a sync doesn't
// read a year of orders again each time. Calls that arrive while one is under
// way share it. A failed read isn't kept, so the next call tries again.
export function recent<T>(
	ttlMs: number,
	read: (db: Db) => Promise<T>,
): (db: Db) => Promise<T> {
	const held = new WeakMap<Db, { at: number; value: Promise<T> }>();
	return (db) => {
		const now = Date.now();
		const kept = held.get(db);
		if (kept && now - kept.at < ttlMs) return kept.value;
		const value = read(db);
		held.set(db, { at: now, value });
		value.catch(() => {
			if (held.get(db)?.value === value) held.delete(db);
		});
		return value;
	};
}
