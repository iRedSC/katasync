import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import { getDb } from "#/db/client";
import { mergeProducts } from "#/products/merge/merge";
import { undoMerge } from "#/products/merge/undo";
import { pushProductsNow } from "#/stock-push/on-change";

// Merging one product into another from its page. The same core functions
// as Claude's merge_products and unmerge_products, so the preview, the
// refusals, and the result are the same.

const pair = type({ source: "string > 0", target: "string > 0" });

// What merging would do, changing nothing; a refusal says why.
export const previewMerge = createServerFn({ method: "POST" })
	.validator(pair)
	.handler(({ data }) => mergeProducts(getDb(), { ...data, dryRun: true }));

// The target sells the source's stock now, so channels hear at once.
export const applyMerge = createServerFn({ method: "POST" })
	.validator(pair)
	.handler(async ({ data }) => {
		const db = getDb();
		const merged = await mergeProducts(db, { ...data, dryRun: false });
		await pushProductsNow(db, [merged.target.id]);
		return merged;
	});

export const undoProductMerge = createServerFn({ method: "POST" })
	.validator(type({ mergeId: "number.integer > 0" }))
	.handler(async ({ data }) => {
		const db = getDb();
		const { productIds, ...undone } = await undoMerge(db, data.mergeId);
		await pushProductsNow(db, productIds);
		return undone;
	});
