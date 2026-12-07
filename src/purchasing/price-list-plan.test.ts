import { describe, expect, it } from "vitest";
import {
	followedPrice,
	type Offer,
	type PriceListRow,
	patternOf,
	planCounts,
	planPriceList,
} from "./price-list-plan";

let nextId = 1;
const offer = (sku: string, over: Partial<Offer> = {}): Offer => ({
	productId: nextId++,
	sku,
	name: sku,
	supplierSku: null,
	cost: 10,
	unit: "EACH",
	supplierCount: 1,
	breaks: [],
	...over,
});
const row = (supplierSku: string, cost: number | null, over = {}) =>
	({ supplierSku, cost, ...over }) as PriceListRow;

describe("planPriceList", () => {
	it("prices by their part number, then by our SKU when they use ours", () => {
		const h9100 = offer("CAN-H9100", { supplierSku: "H9100" });
		const h9200 = offer("CAN-H9200", { cost: null });
		const plan = planPriceList({
			rows: [row("h9100", 12.5), row("CAN-H9200", 8)],
			offers: [h9100, h9200],
			elsewhere: [],
		});
		expect(plan.rows).toMatchObject([
			{
				kind: "change",
				matchedBy: "supplier_sku",
				// Their capitals don't replace ours.
				before: { supplierSku: "H9100", cost: 10 },
				after: { supplierSku: "H9100", cost: 12.5 },
				percent: 25,
			},
			{
				kind: "change",
				matchedBy: "our_sku",
				after: { supplierSku: "CAN-H9200", cost: 8 },
				percent: null,
			},
		]);
		expect(plan.missing).toEqual([]);
	});

	it("reports a part number that only looks like ours, with the pattern, and changes nothing", () => {
		const offers = [
			offer("CAN-B700"),
			offer("CAN-B800"),
			offer("CAN-H9300", { supplierSku: "H9300" }),
		];
		const plan = planPriceList({
			rows: [row("B700-V1", 20), row("B800-V1", 21), row("H9300-V1", 5)],
			offers,
			elsewhere: [],
		});
		expect(plan.rows.map((r) => r.kind)).toEqual([
			"mismatch",
			"mismatch",
			"mismatch",
		]);
		expect(plan.rows[0]).toMatchObject({
			why: "pattern",
			product: { sku: "CAN-B700" },
			pattern: "CAN-* ↔ *-V1",
		});
		expect(plan.patterns).toEqual([
			{ pattern: "CAN-* ↔ *-V1", rows: 2 },
			{ pattern: "* ↔ *-V1", rows: 1 },
		]);
		// Found, so not missing from the list.
		expect(plan.missing).toEqual([]);
	});

	it("matches a lookalike once the row says which product it is", () => {
		const plan = planPriceList({
			rows: [row("B700-V1", 20, { sku: "can-b700" })],
			offers: [offer("CAN-B700", { supplierSku: "B700" })],
			elsewhere: [],
		});
		expect(plan.rows[0]).toMatchObject({
			kind: "change",
			matchedBy: "given",
			before: { supplierSku: "B700" },
			after: { supplierSku: "B700-V1", cost: 20 },
		});
	});

	it("won't put our SKU on a product that has another part number", () => {
		const plan = planPriceList({
			rows: [row("CAN-H9200", 9)],
			offers: [offer("CAN-H9200", { supplierSku: "715900422" })],
			elsewhere: [],
		});
		expect(plan.rows[0]).toMatchObject({
			kind: "mismatch",
			why: "recorded",
			ours: "715900422",
		});
	});

	it("won't give one part number to two products", () => {
		const plan = planPriceList({
			rows: [row("X100", 9, { sku: "B" })],
			offers: [offer("A", { supplierSku: "X100" }), offer("B")],
			elsewhere: [],
		});
		expect(plan.rows[0]).toMatchObject({
			kind: "mismatch",
			why: "taken",
			ours: "A",
		});
	});

	it("sorts out what it can't price", () => {
		const plan = planPriceList({
			rows: [
				row("NEW-1", 3),
				row("SET-1", 3),
				row("", 3),
				row("NEG", -1),
				row("DUP", 1),
				row("dup", 2),
				row("CASE1", 30, { packSize: 12 }),
				row("SAME", 10),
			],
			offers: [
				offer("C1", { supplierSku: "CASE1", supplierCount: 6 }),
				offer("S", { supplierSku: "SAME" }),
				offer("GONE", { supplierSku: "G1" }),
			],
			elsewhere: [
				{ productId: 99, sku: "SET-1", why: "A tool set, bought as its parts" },
			],
		});
		expect(plan.rows.map((r) => r.kind)).toEqual([
			"unknown",
			"not_sold",
			"invalid",
			"invalid",
			"duplicate",
			"duplicate",
			"unit",
			"same",
		]);
		expect(plan.rows[6]).toMatchObject({ ours: 6, theirs: 12 });
		expect(plan.missing.map((m) => m.sku)).toEqual(["GONE"]);
		expect(planCounts(plan)).toMatchObject({ invalid: 2, duplicate: 2 });
	});

	it("refuses a pack size it can't read, rather than pricing the wrong unit", () => {
		// A case price on a list, against an EACH offer.
		const each = () => [offer("X", { supplierSku: "X" })];
		for (const packSize of ["12 EA", 0, 1.5])
			expect(
				planPriceList({
					rows: [row("X", 120, { packSize })],
					offers: each(),
					elsewhere: [],
				}).rows[0],
			).toMatchObject({
				kind: "invalid",
				why: `Pack size can't be ${typeof packSize === "string" ? `"${packSize}"` : packSize}`,
			});
	});

	it("refuses two rows for one product", () => {
		const plan = planPriceList({
			rows: [row("P1", 1), row("P1-ALT", 2, { sku: "OURS" })],
			offers: [offer("OURS", { supplierSku: "P1" })],
			elsewhere: [],
		});
		expect(plan.rows.map((r) => r.kind)).toEqual(["duplicate", "duplicate"]);
		expect(plan.missing).toEqual([]);
	});

	it("keeps the price when the list gives none, and warns of bulk prices left above it", () => {
		const plan = planPriceList({
			rows: [row("P1", null), row("P2", 7)],
			offers: [
				offer("A", { supplierSku: "P1" }),
				offer("B", {
					supplierSku: "P2",
					breaks: [
						{ minQuantity: 10, cost: 8 },
						{ minQuantity: 50, cost: 6 },
					],
				}),
			],
			elsewhere: [],
		});
		expect(plan.rows[0].kind).toBe("same");
		expect(plan.rows[1]).toMatchObject({
			kind: "change",
			warnings: ["Bulk price from 10 (8) is no longer under 7"],
		});
	});

	it("marks skipped rows by part number", () => {
		const plan = planPriceList({
			rows: [row("P1", 1)],
			offers: [offer("A", { supplierSku: "P1" })],
			elsewhere: [],
			skip: ["p1"],
		});
		expect(plan.rows[0]).toMatchObject({ kind: "change", skipped: true });
	});
});

describe("patternOf", () => {
	it("shows how each side dresses the shared core", () => {
		expect(patternOf("CAN-B700", "B700-V1", "B700")).toBe("CAN-* ↔ *-V1");
		expect(patternOf("B700", "b700v1", "B700")).toBe("* ↔ *V1");
	});
});

describe("followedPrice", () => {
	const breaks = [{ minQuantity: 10, cost: 8 }];
	it("moves a line at the old price for its quantity", () => {
		expect(followedPrice({ quantity: 2, unitCost: 10 }, breaks, 10, 12)).toBe(
			12,
		);
		// At 10 it pays the bulk price, which the list didn't change.
		expect(
			followedPrice({ quantity: 10, unitCost: 8 }, breaks, 10, 12),
		).toBeUndefined();
		// But a new price under the bulk price applies.
		expect(followedPrice({ quantity: 10, unitCost: 8 }, breaks, 10, 7)).toBe(7);
	});

	it("keeps a price set by hand, and prices an unpriced line", () => {
		expect(
			followedPrice({ quantity: 2, unitCost: 9.5 }, [], 10, 12),
		).toBeUndefined();
		expect(followedPrice({ quantity: 2, unitCost: null }, [], null, 12)).toBe(
			12,
		);
	});
});
