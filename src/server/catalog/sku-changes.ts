import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import {
	listSkuChanges,
	reopenSkuChange,
	resolveSkuChange,
	type SkuChangeSettled,
} from "#/channels/sku-changes";
import { getDb } from "#/db/client";
import { renameProductSku, undoSkuRename } from "#/products/sku";

// Changing a product's SKU, and settling listings whose channel SKU changed
// (src/channels/sku-changes.ts). The same core functions as Claude's tools.

const id = "number.integer > 0";
const copy = "('catalog' | 'group' | 'cost' | 'suppliers' | 'size')[]";

const settled = type({
	listingId: id,
	since: "string.date.iso",
	from: "string | null",
	to: "string",
}).array();

const rename = type({
	productId: id,
	sku: "string > 0",
	was: "string > 0",
	aliasAdded: "string | null",
	aliasesDropped: "string[]",
	settled,
});

export const renameSku = createServerFn({ method: "POST" })
	.validator(type({ productId: id, sku: "string > 0" }))
	.handler(async ({ data }) =>
		renameProductSku(getDb(), data.productId, data.sku),
	);

export const undoRenameSku = createServerFn({ method: "POST" })
	.validator(rename)
	.handler(async ({ data }) => undoSkuRename(getDb(), data));

export const getSkuChanges = createServerFn({ method: "GET" }).handler(
	async () => listSkuChanges(getDb()),
);

// A settled change as the page keeps it for undo: dates as ISO text.
export type SettledSkuChange = Omit<SkuChangeSettled, "since"> & {
	since: string;
};

export const resolveListingSkuChange = createServerFn({ method: "POST" })
	.validator(
		type({
			listingId: id,
			to: "string > 0",
			decision: type({ action: "'rename' | 'keep'" })
				.or({ action: "'move'", sku: "string > 0" })
				.or({ action: "'split'", "name?": "string", copy }),
		}),
	)
	.handler(async ({ data }): Promise<SettledSkuChange> => {
		const done = await resolveSkuChange(
			getDb(),
			data.listingId,
			data.to,
			data.decision,
		);
		return { ...done, since: done.since.toISOString() };
	});

export const reopenListingSkuChange = createServerFn({ method: "POST" })
	.validator(
		type({
			listingId: id,
			title: "string",
			from: "string | null",
			to: "string > 0",
			since: "string.date.iso",
			productId: id,
			productSku: "string",
			outcome: type({ action: "'rename'", rename })
				.or({ action: "'move'", productId: id, sku: "string" })
				.or({ action: "'split'", productId: id, sku: "string", copied: copy })
				.or({ action: "'keep'", alias: "string > 0", settled }),
		}),
	)
	.handler(async ({ data }) =>
		reopenSkuChange(getDb(), { ...data, since: new Date(data.since) }),
	);
