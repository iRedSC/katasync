import { parse } from "csv-parse/browser/esm/sync";
import type { PriceListRow } from "#/purchasing/price-list-plan";

// A price list as pasted or uploaded: its columns, which of our fields each
// is, and the rows it makes. In the browser, so mapping a column shows its
// values at once.

export const FIELDS = {
	supplierSku: "Part number",
	cost: "Price",
	description: "Description",
	packSize: "Pack size",
	unit: "Unit",
	msrp: "MSRP",
	sku: "Our SKU",
} as const;
export type Field = keyof typeof FIELDS;
// Which column each field is read from, or none.
export type Mapping = Record<Field, number | null>;

export const REQUIRED: Field[] = ["supplierSku", "cost"];

export type Sheet = { headers: string[]; rows: string[][] };

// Comma, tab (pasted from a spreadsheet), or semicolon separated, whichever
// the first line has most of. Null when there's nothing to read.
export function readSheet(text: string): Sheet | null {
	const first = text.split(/\r?\n/, 1)[0] ?? "";
	const delimiter = [",", "\t", ";"].reduce((best, d) =>
		first.split(d).length > first.split(best).length ? d : best,
	);
	const grid: string[][] = parse(text, {
		delimiter,
		bom: true,
		skip_empty_lines: true,
		relax_column_count: true,
		trim: true,
	});
	const [headers, ...rows] = grid;
	if (!headers || rows.length === 0) return null;
	return { headers, rows };
}

const GUESSES: [Field, RegExp][] = [
	["sku", /^(our|my|store|katasync)\s*sku$/i],
	["msrp", /msrp|retail|suggested|list\s*price|\bmap\b/i],
	["packSize", /pack|case\s*qty|per\s*(case|box|pack)|qty\s*per|inner|^qty$/i],
	["unit", /^(unit|uom|u\/m|sell\s*unit)$/i],
	["cost", /cost|price|dealer|net|each|amount/i],
	["description", /desc|name|title|product/i],
	["supplierSku", /part|item|sku|number|no\.?$|code|model/i],
];

// A first guess at which column is which, by their headers: each field takes
// the first column that looks like it and that nothing else took.
export function guessMapping(headers: string[]): Mapping {
	const taken = new Set<number>();
	const mapping = Object.fromEntries(
		Object.keys(FIELDS).map((f) => [f, null]),
	) as Mapping;
	for (const [field, pattern] of GUESSES) {
		const at = headers.findIndex((h, i) => !taken.has(i) && pattern.test(h));
		if (at >= 0) {
			mapping[field] = at;
			taken.add(at);
		}
	}
	return mapping;
}

// "$1,234.50" as 1234.5; null when blank or not a number.
export function money(raw: string | undefined): number | null {
	const t = raw?.replace(/[$,\s]/g, "") ?? "";
	if (t === "") return null;
	const n = Number(t);
	return Number.isFinite(n) ? n : null;
}

const PACKS = "CS|CASE|BX|BOX|PK|PACK|BG|BAG|CT|CTN|CARTON";
const COUNTS = "EA|EACH|PC|PCS|CT|COUNT|PK|PACK";
// "12 EA", "12/CS", "CS/12", "Case of 12": a pack size with its unit.
const PACK_WITH_UNIT = new RegExp(
	`^(?:(\\d+)\\s*(?:${COUNTS})|(\\d+)\\s*\\/\\s*(?:${PACKS})|(?:${PACKS})\\s*(?:\\/|of)\\s*(\\d+))$`,
	"i",
);

// A pack size cell: the number, read from the forms above too; blank is
// none. Anything else stays text, and a number like 0 or 1.5 stays as it
// is, so the row is refused rather than read as giving no pack size.
export function packSizeOf(raw: string | null): number | string | null {
	if (raw === null) return null;
	const n = money(raw);
	if (n !== null) return n;
	const m = PACK_WITH_UNIT.exec(raw.trim());
	const digits = m?.slice(1).find((d) => d !== undefined);
	return digits === undefined ? raw : Number(digits);
}

// The rows the mapping makes. Rows with no part number are left out, as
// headings and blank lines in a list are.
export function rowsOf(sheet: Sheet, m: Mapping): PriceListRow[] {
	const cell = (r: string[], f: Field) => {
		const at = m[f];
		const v = at === null ? "" : (r[at] ?? "").trim();
		return v === "" ? null : v;
	};
	return sheet.rows.flatMap((r) => {
		const supplierSku = cell(r, "supplierSku");
		if (!supplierSku) return [];
		return [
			{
				supplierSku,
				cost: money(cell(r, "cost") ?? undefined),
				description: cell(r, "description"),
				packSize: packSizeOf(cell(r, "packSize")),
				unit: cell(r, "unit"),
				msrp: money(cell(r, "msrp") ?? undefined),
				sku: cell(r, "sku"),
			},
		];
	});
}
