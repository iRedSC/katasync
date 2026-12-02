import type { RefName } from "./refs";

// What merging one product into another reports, the same for a dry run
// and the real one, so the preview is what applying does.

// A row a column change moved, by the columns that find it once its
// product column says the target (refs.ts).
export type Key = (string | number)[];

export type MergeSummary = {
	source: { id: number; sku: string };
	target: { id: number; sku: string };
	// How many rows of each kind move to the target, e.g. "listings: 3", and
	// of the target's listings whose SKU change it settles.
	moved: { what: string; count: number }[];
	// Each shelf the source held stock on, with the target's before and after.
	stock: { location: string; source: number; target: number; after: number }[];
	// The target's average cost before and after the source's units join it,
	// and the value put on goods already sold, for units that met an oversold
	// shelf (stock.ts).
	cost: {
		source: number | null;
		target: number | null;
		after: number | null;
		sold: number;
	};
	// The target's blank details filled from the source's.
	filled: { field: string; value: string }[];
	// Where both had something that can only be one: what was kept, and what
	// of the source's was dropped or added together.
	conflicts: string[];
	// What stays with the source, and why.
	kept: string[];
	// The source's SKU, now an alias of the target, so old orders and
	// imports find the target.
	alias: string;
};

// The details of a product a merge can change, as they were and became.
export type ProductFields = Partial<{
	sku: string;
	archivedAt: string | null;
	mergedIntoId: number | null;
	groupId: number | null;
	variantName: string | null;
	catalogId: number | null;
	imageUrl: string | null;
	imageByHand: boolean;
	category: string | null;
	barcode: string | null;
	weightGrams: number | null;
	lengthMm: number | null;
	widthMm: number | null;
	heightMm: number | null;
	minStock: number | null;
	maxStock: number | null;
	closeAt: number | null;
	aerosol: boolean;
	insureWhenShipped: boolean;
}>;

// Every change a merge made, in order. Undoing replays it backwards.
export type MergeStep =
	// Rows whose product column went from the source to the target.
	| { kind: "relink"; ref: RefName; keys: Key[] }
	// The source's rows deleted where the target already had one, kept
	// whole (to_jsonb) so undoing puts them back exactly.
	| { kind: "dropped"; ref: RefName; rows: Record<string, unknown>[] }
	// The target's row that took the source's quantity on top of its own.
	| { kind: "added"; ref: RefName; key: Key; amount: number }
	// Rows made for the target (the alias, copied bulk prices).
	| { kind: "inserted"; ref: RefName; keys: Key[] }
	| {
			kind: "product";
			productId: number;
			before: ProductFields;
			after: ProductFields;
	  }
	// The ledger batch that moved the source's stock and value, the
	// source's average its units left at, and each shelf as both had it.
	| {
			kind: "stock";
			batchId: string;
			unitCost: number | null;
			shelves: { locationId: number; source: number; target: number }[];
	  }
	// Listings that stopped waiting on a SKU decision because their SKU
	// names the target now, as they were.
	| {
			kind: "settled";
			listings: {
				id: number;
				externalSku: string | null;
				skuChangedAt: string;
				skuChangedFrom: string | null;
			}[];
	  };

export type MergeJournal = MergeStep[];
