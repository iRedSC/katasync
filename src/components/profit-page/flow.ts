// Where a sale's money went, as lengths of one bar: what was spent, part by
// part, and what was kept. The bar is as long as whichever is more, the
// money taken or the money spent, so a loss runs past the mark where the
// money ran out instead of being squeezed to fit.

export type Money = {
	revenue: number;
	shippingCharged: number;
	// Null when nobody knows it.
	cost: number | null;
	fees: number;
	labels: number;
	postageAdjustments: number;
	refunds: number;
	adjustments: number;
};

// What money leaves on, in the order the bar shows them.
export const SPENT = [
	"cost",
	"fees",
	"labels",
	"postageAdjustments",
	"refunds",
	"adjustments",
] as const satisfies readonly (keyof Money)[];
export type Spent = (typeof SPENT)[number];

export type Flow = {
	// Money in: sales, shipping the buyer paid, and any charge that came
	// back as a credit (a reimbursement is a negative adjustment).
	taken: number;
	spent: number;
	// Each part that took money, as a share of the bar.
	parts: { key: Spent; amount: number; share: number }[];
	// What was kept, as a share of the bar; nothing on a loss.
	kept: number;
	// Where the money taken ends along the bar: 1 unless it lost money.
	mark: number;
};

export function flow(m: Money): Flow {
	const amounts = SPENT.map((key) => ({ key, amount: m[key] ?? 0 }));
	const credits = amounts.reduce((t, a) => t - Math.min(0, a.amount), 0);
	const taken = m.revenue + m.shippingCharged + credits;
	const costs = amounts.filter((a) => a.amount > 0);
	const spent = costs.reduce((t, a) => t + a.amount, 0);
	const length = Math.max(taken, spent);
	if (length <= 0) return { taken, spent, parts: [], kept: 0, mark: 1 };
	return {
		taken,
		spent,
		parts: costs.map((a) => ({ ...a, share: a.amount / length })),
		kept: Math.max(0, taken - spent) / length,
		mark: Math.max(0, taken) / length,
	};
}

// Many sales as one, for a total's bar. A sale with no cost adds none.
export function total(items: Money[]): Money {
	const sum = (f: (m: Money) => number) => items.reduce((t, m) => t + f(m), 0);
	return {
		revenue: sum((m) => m.revenue),
		shippingCharged: sum((m) => m.shippingCharged),
		cost: sum((m) => m.cost ?? 0),
		fees: sum((m) => m.fees),
		labels: sum((m) => m.labels),
		postageAdjustments: sum((m) => m.postageAdjustments),
		refunds: sum((m) => m.refunds),
		adjustments: sum((m) => m.adjustments),
	};
}
