import type { Refresh, RefreshField } from "#/products/refresh";

// How a refresh's answer shows: done (green) when it took all the listing
// showed, partial (amber) when it left something out, same (grey) when
// there was nothing to take, refused (red) when it couldn't. A product with
// fields skipped never reads as matching its listing.

export type RefreshLook = "done" | "partial" | "same" | "refused";

export const FIELD_LABEL: Record<RefreshField, string> = {
	name: "Name",
	imageUrl: "Photo",
	barcode: "Barcode",
	variantName: "Variant name",
};

export function refreshLook(r: Refresh): RefreshLook {
	if (r.outcome === "refused") return "refused";
	if (r.skipped.length > 0) return "partial";
	return r.outcome === "changed" ? "done" : "same";
}

// One line per field changed, as "Name: was → now".
export function describeChanges(r: Refresh & { outcome: "changed" }) {
	return r.changes
		.map(
			(c) =>
				`${FIELD_LABEL[c.field]}: ${c.field === "imageUrl" ? "new photo" : `${c.before ?? "none"} → ${c.after}`}`,
		)
		.join("\n");
}

// One line per field left out, as "Barcode not taken: why".
export function describeSkips(r: Refresh) {
	if (r.outcome === "refused") return "";
	return r.skipped
		.map((s) => `${FIELD_LABEL[s.field]} not taken: ${s.reason}`)
		.join("\n");
}

// All a refresh did and didn't, for a tooltip or toast.
export function describeRefresh(r: Refresh) {
	if (r.outcome === "refused") return r.reason;
	return [r.outcome === "changed" ? describeChanges(r) : "", describeSkips(r)]
		.filter(Boolean)
		.join("\n");
}
