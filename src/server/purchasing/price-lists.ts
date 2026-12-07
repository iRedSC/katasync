import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import { getDb } from "#/db/client";
import {
	applyPriceList,
	MAX_PRICE_LIST_ROWS,
	previewPriceList,
	setPriceListUndone,
} from "#/purchasing/price-lists";
import { MAX_TIERS, setTiers } from "#/purchasing/tiers";

// A supplier's price list from its page, and its spend tiers.

const listRow = type({
	supplierSku: "string",
	"description?": "string | null",
	cost: "number >= 0 | null",
	// Text or a bad number is refused by row (rowProblem), so it shows.
	"packSize?": "number | string | null",
	"unit?": "string | null",
	"msrp?": "number >= 0 | null",
	"sku?": "string | null",
});

const listInput = type({
	supplierId: "number.integer > 0",
	rows: listRow.array().atLeastLength(1).atMostLength(MAX_PRICE_LIST_ROWS),
	skip: "string[]",
});

// What the list would change, writing nothing. POST for the list's size.
export const previewSupplierPriceList = createServerFn({ method: "POST" })
	.validator(listInput)
	.handler(async ({ data }) => previewPriceList(getDb(), data));

export const importSupplierPriceList = createServerFn({ method: "POST" })
	.validator(listInput.and({ tier: "string | null", source: "string | null" }))
	.handler(async ({ data }) => applyPriceList(getDb(), data));

// Undoes an import, or with undone false puts it back in place.
export const undoSupplierPriceList = createServerFn({ method: "POST" })
	.validator(type({ importId: "number.integer > 0", "undone?": "boolean" }))
	.handler(async ({ data }) =>
		setPriceListUndone(getDb(), data.importId, data.undone ?? true),
	);

// Replaces a supplier's tiers and period; returns what it had, for Undo.
export const setSupplierTiers = createServerFn({ method: "POST" })
	.validator(
		type({
			supplierId: "number.integer > 0",
			period: type({
				kind: "'year'",
				startMonth: "1 <= number.integer <= 12",
			}).or({ kind: "'rolling'" }),
			tiers: type({ name: "string > 0", amount: "number > 0" })
				.array()
				.atMostLength(MAX_TIERS),
		}),
	)
	.handler(async ({ data }) => setTiers(getDb(), data.supplierId, data));
