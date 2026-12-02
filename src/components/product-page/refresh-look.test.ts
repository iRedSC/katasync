import { describe, expect, test } from "vitest";
import type { Refresh } from "#/products/refresh";
import { describeRefresh, refreshLook } from "./refresh-look";

const base = { sku: "CAN-H9200", productId: 1, store: "Shopify" };
const barcodeTaken = {
	field: "barcode" as const,
	reason: "999 is already on CAN-H9100",
};

describe("refreshLook", () => {
	test("a refresh that left a field out never reads as matching", () => {
		const unchanged: Refresh = {
			...base,
			outcome: "unchanged",
			skipped: [barcodeTaken],
		};
		expect(refreshLook(unchanged)).toBe("partial");
		expect(describeRefresh(unchanged)).toBe(
			"Barcode not taken: 999 is already on CAN-H9100",
		);
	});

	test("a change that left a field out says both", () => {
		const changed: Refresh = {
			...base,
			outcome: "changed",
			changes: [{ field: "name", before: "Old", after: "New" }],
			skipped: [barcodeTaken],
			undo: { name: "Old" },
		};
		expect(refreshLook(changed)).toBe("partial");
		expect(describeRefresh(changed)).toBe(
			"Name: Old → New\nBarcode not taken: 999 is already on CAN-H9100",
		);
	});

	test("all taken is done, nothing to take is the same", () => {
		expect(
			refreshLook({
				...base,
				outcome: "changed",
				changes: [{ field: "name", before: "Old", after: "New" }],
				skipped: [],
				undo: { name: "Old" },
			}),
		).toBe("done");
		expect(refreshLook({ ...base, outcome: "unchanged", skipped: [] })).toBe(
			"same",
		);
		expect(
			refreshLook({ sku: "X", outcome: "refused", reason: "No listing" }),
		).toBe("refused");
	});
});
