import { describe, expect, it } from "vitest";
import { parseDay } from "#/lib/period";
import { periodDays, type SpendLine, tierSpend } from "./tier-spend";

const day = (s: string) => {
	const d = parseDay(s);
	if (!d) throw new Error(s);
	return d;
};
// Noon in New York on Dec 3, 2026.
const now = new Date("2026-12-03T17:00:00Z");
// received: units that came, in one delivery.
const line = ({
	received = 0,
	...over
}: Partial<SpendLine> & { received?: number }): SpendLine => ({
	purchaseOrderId: 1,
	status: "sent",
	sentAt: new Date("2026-06-01T15:00:00Z"),
	quantity: 10,
	unitCost: 100,
	discounts: [],
	receipts: received > 0 ? [{ id: 1, quantity: received }] : [],
	...over,
});
const gold = { name: "Gold", amount: 80_000 };
const year = { kind: "year", startMonth: 1 } as const;

describe("periodDays", () => {
	it("knows calendar, program, and rolling years", () => {
		expect(periodDays(year, day("2026-12-03"))).toEqual({
			from: "2026-01-01",
			to: "2026-12-31",
		});
		expect(
			periodDays({ kind: "year", startMonth: 7 }, day("2026-03-15")),
		).toEqual({
			from: "2025-07-01",
			to: "2026-06-30",
		});
		expect(
			periodDays({ kind: "year", startMonth: 7 }, day("2026-07-01")),
		).toEqual({
			from: "2026-07-01",
			to: "2027-06-30",
		});
		expect(periodDays({ kind: "rolling" }, day("2026-12-03"))).toEqual({
			from: "2025-12-04",
			to: "2026-12-03",
		});
	});
});

describe("tierSpend", () => {
	it("counts each line once however many deliveries it came in", () => {
		// A Can-Am year: a PO in two boxes, one partly here, a back order.
		const s = tierSpend({
			period: year,
			tiers: [gold, { name: "Silver", amount: 40_000 }],
			now,
			charges: [],
			lines: [
				// 30 cases at $1,000, all 30 in, over two deliveries (the sum).
				line({ quantity: 30, unitCost: 1000, received: 30 }),
				// 10 back-ordered, 4 of them here.
				line({ quantity: 10, unitCost: 500, received: 4 }),
				// An extra that came in, then was undone (receipts net to 0).
				line({ purchaseOrderId: 2, quantity: 2, unitCost: 250, received: 0 }),
			],
		});
		expect(s.cents).toMatchObject({
			received: 3_200_000,
			onOrder: 300_000 + 50_000,
			spent: 3_550_000,
			drafts: 0,
		});
		expect(s.pos).toBe(2);
		expect(s.tiers.map((t) => [t.name, t.reached, t.toGo])).toEqual([
			["Silver", false, 450_000],
			["Gold", false, 4_450_000],
		]);
	});

	it("leaves out cancelled POs, cut lines, suggestions, and last year's", () => {
		const s = tierSpend({
			period: year,
			tiers: [gold],
			now,
			charges: [],
			lines: [
				line({ status: "cancelled" }),
				line({ quantity: 0 }),
				line({ status: "suggested", sentAt: null }),
				line({ sentAt: new Date("2025-12-31T20:00:00Z") }),
				// 11pm Dec 31 in New York is still last year.
				line({ sentAt: new Date("2026-01-01T04:00:00Z") }),
				line({ unitCost: 1 }),
			],
		});
		expect(s.cents.spent).toBe(1000);
	});

	it("counts only what came on a PO that stopped waiting", () => {
		const s = tierSpend({
			period: year,
			tiers: [],
			now,
			charges: [],
			lines: [line({ status: "closed", quantity: 10, received: 6 })],
		});
		expect(s.cents).toMatchObject({ received: 60_000, onOrder: 0 });
	});

	it("takes discounts and credits off, and keeps freight apart", () => {
		const s = tierSpend({
			period: year,
			tiers: [],
			now,
			charges: [
				{ purchaseOrderId: 1, kind: "freight", amount: 250 },
				{ purchaseOrderId: 1, kind: "credit", amount: -50 },
				{ purchaseOrderId: 9, kind: "freight", amount: 999 },
			],
			lines: [
				line({
					received: 10,
					discounts: [
						{
							units: "rest",
							off: { kind: "percent", percent: 10 },
							receiptId: null,
						},
					],
				}),
				line({
					unitCost: 20,
					discounts: [
						{
							units: 1,
							off: { kind: "percent", percent: 100 },
							receiptId: null,
						},
					],
				}),
				line({ purchaseOrderId: 9, status: "cancelled" }),
			],
		});
		expect(s.cents).toMatchObject({
			received: 90_000 - 5000,
			onOrder: 18_000,
			notCounted: 25_000,
		});
	});

	it("takes a discount that came with a delivery off that delivery only", () => {
		// 10 ordered at $100; 5 came, all free.
		const free = (status: SpendLine["status"]) =>
			line({
				status,
				receipts: [{ id: 7, quantity: 5 }],
				discounts: [
					{ units: 5, off: { kind: "percent", percent: 100 }, receiptId: 7 },
				],
			});
		const closed = tierSpend({
			period: year,
			tiers: [],
			now,
			charges: [],
			lines: [free("closed")],
		});
		expect(closed.cents).toMatchObject({ received: 0, onOrder: 0, spent: 0 });
		const sent = tierSpend({
			period: year,
			tiers: [],
			now,
			charges: [],
			lines: [free("sent")],
		});
		expect(sent.cents).toMatchObject({ received: 0, onOrder: 50_000 });
	});

	it("shows drafts apart from what's been sent", () => {
		const s = tierSpend({
			period: year,
			tiers: [{ name: "Gold", amount: 1500 }],
			now,
			charges: [],
			lines: [
				line({ received: 10 }),
				line({
					purchaseOrderId: 3,
					status: "draft",
					sentAt: null,
					unitCost: 60,
				}),
				line({
					purchaseOrderId: 3,
					status: "draft",
					sentAt: null,
					unitCost: null,
				}),
			],
		});
		expect(s.cents).toMatchObject({ spent: 100_000, drafts: 60_000 });
		expect(s.unpriced).toBe(1);
		expect(s.tiers[0]).toMatchObject({ toGo: 50_000, toGoWithDrafts: 0 });
	});

	it("paces a year by how far in it is, and rolling by the last 90 days", () => {
		const lines = [
			line({ received: 10, sentAt: new Date("2026-11-20T15:00:00Z") }),
			line({ received: 10, sentAt: new Date("2026-02-01T15:00:00Z") }),
		];
		const y = tierSpend({
			period: year,
			tiers: [gold],
			now,
			charges: [],
			lines,
		});
		// 337 of 365 days in.
		expect(y.pace).toBe(Math.round((200_000 * 365) / 337));
		const r = tierSpend({
			period: { kind: "rolling" },
			tiers: [gold],
			now,
			charges: [],
			lines,
		});
		expect(r.pace).toBe(Math.round((100_000 * 365) / 90));
		const early = tierSpend({
			period: year,
			tiers: [],
			now: new Date("2026-01-10T17:00:00Z"),
			charges: [],
			lines,
		});
		expect(early.pace).toBeNull();
	});
});
