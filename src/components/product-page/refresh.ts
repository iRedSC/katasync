import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { formatCount } from "#/lib/format";
import { optimism } from "#/lib/optimism";
import { offerUndo } from "#/lib/undo";
import type { Refresh } from "#/products/refresh";
import {
	refreshFromListings,
	undoRefreshes,
} from "#/server/catalog/product-edits";
import { describeRefresh, FIELD_LABEL, refreshLook } from "./refresh-look";

// Refreshing products from their primary-store listing, from the product
// page or the products list. Each product's answer is kept here, so its
// row can show what happened to it, until undone or the page is left.

const results = new Map<number, Refresh>();
const listeners = new Set<() => void>();
let version = 0;
function publish() {
	version++;
	for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => listeners.delete(l);
};

// What the last refresh did to this product, if it was refreshed here.
export function useRefreshResult(productId: number) {
	useSyncExternalStore(
		subscribe,
		() => version,
		() => 0,
	);
	return results.get(productId) ?? null;
}

const products = (n: number) =>
	`${formatCount(n)} ${n === 1 ? "product" : "products"}`;

// Refreshes them and offers to undo whatever changed. Returns each
// product's answer, or null when the request failed (already said).
export async function refreshFromListing(
	picked: { id: number; sku: string }[],
): Promise<Refresh[] | null> {
	const r = await optimism.change({
		send: () =>
			refreshFromListings({ data: { skus: picked.map((p) => p.sku) } }),
	});
	if (!r) return null;
	const bySku = new Map(picked.map((p) => [p.sku.toLowerCase(), p.id]));
	for (const x of r.value) {
		const id = bySku.get(x.sku.toLowerCase());
		if (id !== undefined) results.set(id, x);
	}
	publish();

	const changed = r.value.filter(
		(x): x is Refresh & { outcome: "changed" } => x.outcome === "changed",
	);
	const refused = r.value.filter((x) => x.outcome === "refused");
	const partial = r.value.filter((x) => refreshLook(x) === "partial");
	// What else to say after the count: those that couldn't be refreshed,
	// and those that left something out.
	const short = [
		refused.length ? `${formatCount(refused.length)} couldn't be` : "",
		partial.length ? `${formatCount(partial.length)} not fully` : "",
	]
		.filter(Boolean)
		.join("; ");
	if (changed.length === 0) {
		if (picked.length === 1) {
			const [only] = r.value;
			if (only.outcome === "refused") toast.error(only.reason);
			else if (partial.length > 0)
				toast.warning(`Not all taken from ${only.store}`, {
					description: describeRefresh(only),
				});
			else toast(`Already matches ${only.store}`);
		} else if (refused.length === r.value.length)
			toast.error("None could be refreshed");
		else if (short) toast.warning(`Nothing to change; ${short}`);
		else toast("Nothing to change");
		return r.value;
	}

	const message =
		picked.length === 1
			? `${changed[0].changes.map((c) => FIELD_LABEL[c.field]).join(", ")} from ${changed[0].store}`
			: `Refreshed ${products(changed.length)}${short ? `; ${short}` : ""}`;
	offerUndo(message, {
		tone: short ? "warning" : "success",
		description: picked.length === 1 ? describeRefresh(changed[0]) : undefined,
		undo: async () => {
			const back = await optimism.change({
				send: () =>
					undoRefreshes({
						data: {
							undos: changed.map((c) => ({
								productId: c.productId,
								edit: c.undo,
							})),
						},
					}),
			});
			if (!back) return null;
			for (const c of changed) results.delete(c.productId);
			publish();
			return `Put ${products(changed.length)} back`;
		},
	});
	return r.value;
}
