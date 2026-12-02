import { addDays, type Day, dayFromParts, dayOf, partsOf } from "#/lib/period";
import { type Discount, receiptUnitCost } from "./discount";

// Spend with a supplier toward its tier thresholds (e.g. Gold at $80,000 a
// year), on its own and free of the database so the sums can be tested.
//
// Each PO line counts once: each delivery at what its units cost after
// discounts, as receiving values them (receiptUnitCost), so a discount that
// came with one delivery comes off that delivery only; and what's still
// coming at what the rest cost. Several deliveries (or an undone one) never
// count a line twice. A PO counts from the day it was sent:
//   received: units that came, on sent and closed POs.
//   on order: what a sent PO still waits for, back orders included.
//   drafts: draft POs, not yet sent; suggested ones aren't counted.
// A closed PO stopped waiting for what didn't come, so only what came
// counts. Cancelled POs, and lines cut to 0, count nothing. A PO credit
// takes money off like a discount does; freight, duty and fees aren't
// buying product, so they don't count toward a tier and are shown apart.

export type TierPeriod =
	| { kind: "year"; startMonth: number }
	| { kind: "rolling" };

export type SpendLine = {
	purchaseOrderId: number;
	status: "suggested" | "draft" | "sent" | "closed" | "cancelled";
	sentAt: Date | null;
	quantity: number;
	unitCost: number | null;
	// receiptId: the delivery a discount came with, or null for the line's.
	discounts: (Discount & { receiptId: number | null })[];
	// Deliveries standing (not undone), in the line's unit.
	receipts: { id: number; quantity: number }[];
};

export type SpendCharge = {
	purchaseOrderId: number;
	kind: "freight" | "duty" | "fee" | "credit";
	// USD; a credit is negative.
	amount: number;
};

export type Tier = { name: string; amount: number };

// Rolling pace looks at this many recent days.
export const PACE_DAYS = 90;
// A year's pace is left out until it's this far in: a week's buying says
// little about a year.
export const MIN_PACE_DAYS = 30;

// The days a period covers on `today`, both ends included.
export function periodDays(period: TierPeriod, today: Day) {
	const { year, month, date } = partsOf(today);
	if (period.kind === "rolling") {
		const from = dayFromParts(year - 1, month, date + 1);
		return { from, to: today };
	}
	const start = period.startMonth - 1;
	const from = dayFromParts(month >= start ? year : year - 1, start, 1);
	const { year: y } = partsOf(from);
	return { from, to: addDays(dayFromParts(y + 1, start, 1), -1) };
}

const daysBetween = (from: Day, to: Day) =>
	Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

// A line's cents split into what came and what hasn't.
function split(l: SpendLine) {
	if (l.quantity <= 0) return { priced: true, came: 0, coming: 0 };
	if (l.unitCost === null) return { priced: false, came: 0, coming: 0 };
	const line = { quantity: l.quantity, unitCost: l.unitCost };
	const worth = (receipt: { id: number; quantity: number }) =>
		Math.round(
			receipt.quantity *
				receiptUnitCost({ line, discounts: l.discounts, receipt }) *
				100,
		);
	const received = l.receipts.reduce((n, r) => n + r.quantity, 0);
	const left = Math.max(l.quantity - received, 0);
	return {
		priced: true,
		came: l.receipts.reduce((n, r) => n + worth(r), 0),
		// As a delivery with no discount of its own: no receipt is id 0.
		coming: left === 0 ? 0 : worth({ id: 0, quantity: left }),
	};
}

export type TierSpend = ReturnType<typeof tierSpend>;

export function tierSpend(input: {
	period: TierPeriod;
	tiers: Tier[];
	lines: SpendLine[];
	charges: SpendCharge[];
	now: Date;
}) {
	const today = dayOf(input.now);
	const { from, to } = periodDays(input.period, today);
	const paceFrom = addDays(today, -(PACE_DAYS - 1));
	const inPeriod = (at: Date | null) =>
		at !== null && dayOf(at) >= from && dayOf(at) <= today;
	const counts = (status: SpendLine["status"], sentAt: Date | null) =>
		status === "draft" ||
		((status === "sent" || status === "closed") && inPeriod(sentAt));

	let received = 0;
	let onOrder = 0;
	let drafts = 0;
	let recent = 0;
	let unpriced = 0;
	const pos = new Set<number>();
	const status = new Map<number, SpendLine["status"]>();
	const sentAt = new Map<number, Date | null>();
	for (const l of input.lines) {
		status.set(l.purchaseOrderId, l.status);
		sentAt.set(l.purchaseOrderId, l.sentAt);
		if (!counts(l.status, l.sentAt)) continue;
		const { priced, came, coming } = split(l);
		if (!priced) unpriced++;
		if (l.status === "draft") {
			drafts += came + coming;
			continue;
		}
		pos.add(l.purchaseOrderId);
		received += came;
		// A closed PO waits for nothing more.
		if (l.status === "sent") onOrder += coming;
		const counted = came + (l.status === "sent" ? coming : 0);
		if (l.sentAt && dayOf(l.sentAt) >= paceFrom) recent += counted;
	}
	let credits = 0;
	let notCounted = 0;
	for (const c of input.charges) {
		const s = status.get(c.purchaseOrderId);
		if (!s || !counts(s, sentAt.get(c.purchaseOrderId) ?? null)) continue;
		const cents = Math.round(c.amount * 100);
		if (c.kind !== "credit") notCounted += cents;
		else if (s === "draft") drafts += cents;
		else {
			credits += cents;
			const at = sentAt.get(c.purchaseOrderId);
			if (at && dayOf(at) >= paceFrom) recent += cents;
		}
	}
	// Credits come off what came first, then what's coming.
	const fromReceived = Math.max(credits, -received);
	received += fromReceived;
	onOrder += credits - fromReceived;
	const spent = received + onOrder;
	const elapsed = daysBetween(from, today);
	const length = daysBetween(from, to);
	const pace =
		input.period.kind === "rolling"
			? Math.round((recent * 365) / PACE_DAYS)
			: elapsed < MIN_PACE_DAYS
				? null
				: Math.round((spent * length) / elapsed);
	return {
		period: { ...input.period, from, to, elapsedDays: elapsed, days: length },
		cents: { received, onOrder, spent, drafts, notCounted },
		pos: pos.size,
		unpriced,
		pace,
		tiers: [...input.tiers]
			.sort((a, b) => a.amount - b.amount)
			.map((t) => {
				const cents = Math.round(t.amount * 100);
				return {
					...t,
					cents,
					reached: spent >= cents,
					toGo: Math.max(cents - spent, 0),
					toGoWithDrafts: Math.max(cents - spent - drafts, 0),
					onPace: pace === null ? null : pace >= cents,
				};
			}),
	};
}

export const PERIOD_MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
] as const;
