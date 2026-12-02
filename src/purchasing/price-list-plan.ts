import { type PriceBreak, priceAt } from "./bulk";

// What a supplier's price list would change, worked out without the
// database so the browser and Claude see the same plan the server applies.
// Rows match our products by the supplier's part number, then by our SKU
// when the supplier uses ours. A part number that only looks like one of
// ours (CAN-B700 here, B700-V1 on their list) is reported with the pattern,
// never matched silently: the row says which product it is (`sku`) once
// someone has checked.

export type PriceListRow = {
	supplierSku: string;
	description?: string | null;
	// Per the supplier's unit. Null when the list gives none.
	cost: number | null;
	// How many one of their units holds, when the list says. Text is what a
	// list gave that couldn't be read as one, kept so the row is refused
	// rather than read as giving none.
	packSize?: number | string | null;
	unit?: string | null;
	msrp?: number | null;
	// Our SKU, when the list or whoever checked it says which product it is.
	sku?: string | null;
};

// A product this supplier sells, with its terms.
export type Offer = {
	productId: number;
	sku: string;
	name: string;
	supplierSku: string | null;
	cost: number | null;
	unit: string;
	// How many the supplier says one unit holds; what a list's pack size is.
	supplierCount: number;
	breaks: PriceBreak[];
};

// A product found by SKU that this supplier doesn't sell, and why.
export type Elsewhere = { productId: number; sku: string; why: string };

export type Product = { productId: number; sku: string; name: string };
export type Terms = { supplierSku: string | null; cost: number | null };
export type MatchedBy = "supplier_sku" | "our_sku" | "given";

// What a row would do. Only `change` rows are applied.
export type RowPlan = { row: PriceListRow; index: number } & (
	| {
			kind: "change";
			product: Product;
			matchedBy: MatchedBy;
			before: Terms;
			after: Terms;
			// Price change in percent, null when there was no price.
			percent: number | null;
			// Bulk prices the new price leaves no cheaper.
			warnings: string[];
	  }
	| { kind: "same"; product: Product; matchedBy: MatchedBy }
	| {
			kind: "mismatch";
			product: Product;
			// pattern: their part number only looks like this product's.
			// recorded: it's our SKU, but we have another part number for it.
			// taken: another product already has this part number.
			why: "pattern" | "recorded" | "taken";
			ours: string;
			pattern: string | null;
	  }
	| { kind: "unit"; product: Product; ours: number; theirs: number }
	| { kind: "not_sold"; product: Product; why: string }
	| { kind: "unknown"; candidates: string[] }
	| { kind: "duplicate"; why: string; product: Product | null }
	| { kind: "invalid"; why: string }
);

export type PriceListPlan = {
	rows: (RowPlan & { skipped: boolean })[];
	// Products it sells that the list leaves out: likely discontinued.
	missing: (Product & { supplierSku: string | null })[];
	// How their part numbers differ from ours, most rows first.
	patterns: { pattern: string; rows: number }[];
};

const key = (s: string) => s.trim().toLowerCase();
const letters = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
// Pieces of a part number that identify an item: 3 or more letters and
// digits, with a digit. "CAN-B700" and "B700-V1" share B700.
const cores = (s: string) =>
	s
		.toUpperCase()
		.split(/[^A-Z0-9]+/)
		.filter((t) => t.length >= 3 && /\d/.test(t));

// How `theirs` dresses the core differently from `ours`: "CAN-* ↔ *-V1".
export function patternOf(ours: string, theirs: string, core: string) {
	const o = ours.toUpperCase().indexOf(core);
	const t = theirs.toUpperCase().indexOf(core);
	if (o < 0 || t < 0) return null;
	const wrap = (s: string, at: number) =>
		`${s.slice(0, at)}*${s.slice(at + core.length)}`.toUpperCase();
	return `${wrap(ours, o)} ↔ ${wrap(theirs, t)}`;
}

const sameCost = (a: number | null, b: number | null) =>
	a === null || b === null ? a === b : Math.abs(a - b) < 0.00005;

function rowProblem(row: PriceListRow): string | null {
	if (row.supplierSku.trim() === "") return "No part number";
	if (row.cost !== null && !(Number.isFinite(row.cost) && row.cost >= 0))
		return `Price can't be ${row.cost}`;
	if (typeof row.packSize === "string")
		return `Pack size can't be "${row.packSize}"`;
	if (
		row.packSize != null &&
		!(Number.isInteger(row.packSize) && row.packSize > 0)
	)
		return `Pack size can't be ${row.packSize}`;
	return null;
}

// A row that isn't matched outright, against the products the supplier
// sells: the one product whose SKU or part number looks like it.
function lookalike(row: PriceListRow, offers: Offer[]) {
	const theirs = row.supplierSku.trim();
	const found = new Map<number, { offer: Offer; ours: string; core: string }>();
	for (const offer of offers)
		for (const ours of [offer.supplierSku, offer.sku]) {
			if (!ours || found.has(offer.productId)) continue;
			if (letters(ours) === letters(theirs) && letters(ours) !== "")
				found.set(offer.productId, { offer, ours, core: "" });
			else {
				const core = cores(theirs).find((c) => cores(ours).includes(c));
				if (core) found.set(offer.productId, { offer, ours, core });
			}
		}
	return [...found.values()];
}

export function planPriceList(input: {
	rows: PriceListRow[];
	offers: Offer[];
	elsewhere: Elsewhere[];
	// Part numbers to leave out, as the rows give them.
	skip?: string[];
}): PriceListPlan {
	const { rows, offers, elsewhere } = input;
	const skip = new Set((input.skip ?? []).map(key));
	const bySupplierSku = new Map<string, Offer[]>();
	for (const o of offers)
		if (o.supplierSku)
			bySupplierSku.set(key(o.supplierSku), [
				...(bySupplierSku.get(key(o.supplierSku)) ?? []),
				o,
			]);
	const bySku = new Map(offers.map((o) => [key(o.sku), o]));
	const elsewhereBySku = new Map(elsewhere.map((e) => [key(e.sku), e]));
	const product = (o: Offer | Elsewhere): Product => ({
		productId: o.productId,
		sku: o.sku,
		name: "name" in o ? o.name : o.sku,
	});

	const listed = new Map<string, number>();
	for (const r of rows)
		listed.set(key(r.supplierSku), (listed.get(key(r.supplierSku)) ?? 0) + 1);

	const plans: RowPlan[] = rows.map((row, index): RowPlan => {
		const base = { row, index };
		const problem = rowProblem(row);
		if (problem) return { ...base, kind: "invalid", why: problem };
		if ((listed.get(key(row.supplierSku)) ?? 0) > 1)
			return {
				...base,
				kind: "duplicate",
				why: "Listed more than once",
				product: null,
			};
		const theirs = row.supplierSku.trim();
		let match: { offer: Offer; by: MatchedBy } | null = null;
		if (row.sku?.trim()) {
			const offer = bySku.get(key(row.sku));
			const away = elsewhereBySku.get(key(row.sku));
			if (offer) match = { offer, by: "given" };
			else if (away)
				return {
					...base,
					kind: "not_sold",
					product: product(away),
					why: away.why,
				};
			else return { ...base, kind: "unknown", candidates: [] };
		} else {
			const bySupplier = bySupplierSku.get(key(theirs)) ?? [];
			if (bySupplier.length > 1)
				return {
					...base,
					kind: "duplicate",
					why: `${bySupplier.map((o) => o.sku).join(" and ")} both have this part number`,
					product: null,
				};
			if (bySupplier.length === 1)
				match = { offer: bySupplier[0], by: "supplier_sku" };
			else {
				const offer = bySku.get(key(theirs));
				const away = elsewhereBySku.get(key(theirs));
				if (offer) match = { offer, by: "our_sku" };
				else if (away)
					return {
						...base,
						kind: "not_sold",
						product: product(away),
						why: away.why,
					};
			}
		}
		if (!match) {
			const like = lookalike(row, offers);
			if (like.length === 1) {
				const [{ offer, ours, core }] = like;
				return {
					...base,
					kind: "mismatch",
					product: product(offer),
					why: "pattern",
					ours,
					pattern:
						core === "" ? "Punctuation differs" : patternOf(ours, theirs, core),
				};
			}
			return {
				...base,
				kind: "unknown",
				candidates: like.map((l) => l.offer.sku).slice(0, 5),
			};
		}
		const { offer, by } = match;
		if (
			by === "our_sku" &&
			offer.supplierSku &&
			key(offer.supplierSku) !== key(theirs)
		)
			return {
				...base,
				kind: "mismatch",
				product: product(offer),
				why: "recorded",
				ours: offer.supplierSku,
				pattern: null,
			};
		const holder = bySupplierSku
			.get(key(theirs))
			?.find((o) => o.productId !== offer.productId);
		if (holder)
			return {
				...base,
				kind: "mismatch",
				product: product(offer),
				why: "taken",
				ours: holder.sku,
				pattern: null,
			};
		if (
			typeof row.packSize === "number" &&
			row.packSize !== offer.supplierCount
		)
			return {
				...base,
				kind: "unit",
				product: product(offer),
				ours: offer.supplierCount,
				theirs: row.packSize,
			};
		const before: Terms = { supplierSku: offer.supplierSku, cost: offer.cost };
		const after: Terms = {
			// Same part number in other capitals keeps ours.
			supplierSku:
				offer.supplierSku && key(offer.supplierSku) === key(theirs)
					? offer.supplierSku
					: theirs,
			cost: row.cost ?? offer.cost,
		};
		if (
			after.supplierSku === before.supplierSku &&
			sameCost(after.cost, before.cost)
		)
			return { ...base, kind: "same", product: product(offer), matchedBy: by };
		return {
			...base,
			kind: "change",
			product: product(offer),
			matchedBy: by,
			before,
			after,
			percent:
				before.cost === null || before.cost === 0 || after.cost === null
					? null
					: Math.round(((after.cost - before.cost) / before.cost) * 1000) / 10,
			warnings: bulkWarnings(after.cost, offer.breaks),
		};
	});

	// Two rows can't both set one product's terms.
	const hits = new Map<number, number>();
	for (const p of plans)
		if (p.kind === "change" || p.kind === "same")
			hits.set(p.product.productId, (hits.get(p.product.productId) ?? 0) + 1);
	const settled = plans.map((p): RowPlan => {
		if (
			(p.kind === "change" || p.kind === "same") &&
			(hits.get(p.product.productId) ?? 0) > 1
		)
			return {
				row: p.row,
				index: p.index,
				kind: "duplicate",
				why: `Another row is ${p.product.sku} too`,
				product: p.product,
			};
		return p;
	});

	const seen = new Set(
		settled.flatMap((p) =>
			"product" in p && p.product ? [p.product.productId] : [],
		),
	);
	const counts = new Map<string, number>();
	for (const p of settled)
		if (p.kind === "mismatch" && p.pattern)
			counts.set(p.pattern, (counts.get(p.pattern) ?? 0) + 1);

	return {
		rows: settled.map((p) => ({
			...p,
			skipped: skip.has(key(p.row.supplierSku)),
		})),
		missing: offers
			.filter((o) => !seen.has(o.productId))
			.map((o) => ({ ...product(o), supplierSku: o.supplierSku }))
			.sort((a, b) => a.sku.localeCompare(b.sku)),
		patterns: [...counts]
			.map(([pattern, rows]) => ({ pattern, rows }))
			.sort((a, b) => b.rows - a.rows || a.pattern.localeCompare(b.pattern)),
	};
}

// Bulk prices that a new price leaves no cheaper, which would never apply.
function bulkWarnings(cost: number | null, breaks: PriceBreak[]) {
	if (cost === null) return [];
	return breaks
		.filter((b) => b.cost >= cost)
		.map(
			(b) =>
				`Bulk price from ${b.minQuantity} (${b.cost}) is no longer under ${cost}`,
		);
}

// What a draft line at the supplier's price pays once the price moves:
// the line follows when it was at the old price for its quantity, and
// keeps a price set by hand. Undefined when it stays.
export function followedPrice(
	line: { quantity: number; unitCost: number | null },
	breaks: PriceBreak[],
	from: number | null,
	to: number | null,
): number | null | undefined {
	const was = priceAt({ cost: from, breaks }, line.quantity);
	if (!sameCost(was, line.unitCost)) return undefined;
	const now = priceAt({ cost: to, breaks }, line.quantity);
	return sameCost(now, line.unitCost) ? undefined : now;
}

// A draft line a list (or its undo) left at its price, and why.
export type KeptLine = {
	purchaseOrderId: number;
	lineId: number;
	sku: string;
	why: string;
};

// For people: "CAN-H9100 on PO 1001: Priced again since; ...".
export const describeKept = (lines: KeptLine[]) =>
	lines.map((l) => `${l.sku} on PO ${l.purchaseOrderId}: ${l.why}`).join("; ");

export const planCounts = (plan: PriceListPlan) => {
	const out: Record<RowPlan["kind"], number> = {
		change: 0,
		same: 0,
		mismatch: 0,
		unit: 0,
		not_sold: 0,
		unknown: 0,
		duplicate: 0,
		invalid: 0,
	};
	for (const r of plan.rows) out[r.kind]++;
	return out;
};
