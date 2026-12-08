import { expect, test } from "vitest";
import { flow, type Money, total } from "./flow";

const sale: Money = {
	revenue: 100,
	shippingCharged: 0,
	cost: 40,
	fees: 15,
	labels: 5,
	postageAdjustments: 0,
	refunds: 0,
	adjustments: 0,
};

test("a sale that made money fills the bar with what it spent and kept", () => {
	const f = flow(sale);
	expect(f.parts).toEqual([
		{ key: "cost", amount: 40, share: 0.4 },
		{ key: "fees", amount: 15, share: 0.15 },
		{ key: "labels", amount: 5, share: 0.05 },
	]);
	expect(f.kept).toBeCloseTo(0.4);
	expect(f.mark).toBe(1);
});

test("a loss runs past where the money ran out", () => {
	const f = flow({ ...sale, refunds: 100 });
	expect(f).toMatchObject({ taken: 100, spent: 160, kept: 0 });
	expect(f.mark).toBeCloseTo(100 / 160);
	expect(f.parts.reduce((t, p) => t + p.share, 0)).toBeCloseTo(1);
});

test("a credit counts as money in, and the shares still fill the bar", () => {
	const f = flow({ ...sale, shippingCharged: 10, adjustments: -20 });
	expect(f.taken).toBe(130);
	expect(f.parts.map((p) => p.key)).toEqual(["cost", "fees", "labels"]);
	expect(f.parts.reduce((t, p) => t + p.share, 0) + f.kept).toBeCloseTo(1);
});

test("an unknown cost takes nothing, and no money at all draws nothing", () => {
	expect(flow({ ...sale, cost: null }).kept).toBeCloseTo(0.8);
	expect(
		flow({ ...sale, revenue: 0, cost: null, fees: 0, labels: 0 }),
	).toMatchObject({ parts: [], kept: 0, mark: 1 });
});

test("sales total part by part", () => {
	expect(total([sale, { ...sale, cost: null, refunds: 3 }])).toMatchObject({
		revenue: 200,
		cost: 40,
		fees: 30,
		refunds: 3,
	});
});
