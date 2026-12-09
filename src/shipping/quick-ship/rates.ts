import type { BoxSize } from "../quick-ship";
import type { Rate } from "../shippo";

// Turns each box's rates into one price per service: only services offered
// for every box, costs added up, the slowest box's days. With one box this
// is just that box's rates. Buying prices each box again (see buyDispatch),
// so only the service is taken from here.
// What an extra (insurance, a signature) adds to each service: its price
// with the extra less its price without, keyed by carrier and service.
// Services only offered one way have no entry.
export function extraCosts(
	withIt: Rate[],
	without: Rate[],
): Map<string, number> {
	const keyOf = (r: Rate) => `${r.carrier}|${r.service}`;
	const before = new Map(without.map((r) => [keyOf(r), r.cost]));
	const costs = new Map<string, number>();
	for (const r of withIt) {
		const base = before.get(keyOf(r));
		if (base !== undefined)
			costs.set(keyOf(r), Math.round((r.cost - base) * 100) / 100);
	}
	return costs;
}

const MM_PER_INCH = 25.4;
const GRAMS_PER_POUND = 453.59237;

// A box an inch longer on its longest side and a pound heavier: priced next
// to the real one, it shows whether the box sits just under a carrier's
// line (a length, a weight, a size class) where the price jumps.
export function grown<B extends BoxSize & { weightGrams: number }>(box: B): B {
	const sides = [box.lengthMm, box.widthMm, box.heightMm];
	const longest = sides.indexOf(Math.max(...sides));
	sides[longest] += Math.round(MM_PER_INCH);
	return {
		...box,
		lengthMm: sides[0],
		widthMm: sides[1],
		heightMm: sides[2],
		weightGrams: box.weightGrams + Math.round(GRAMS_PER_POUND),
	};
}

// A pound more usually adds a dollar or two; past both of these it's a
// surcharge or a size class, not the usual step.
const SURCHARGE_AT = 5;
const SURCHARGE_SHARE = 0.2;

// What growing the box (see grown) adds to each service, keyed by carrier
// and service, only where that's a jump worth warning about.
export function surchargeJumps(
	rates: Rate[],
	grownRates: Rate[],
): Map<string, number> {
	const now = new Map(rates.map((r) => [`${r.carrier}|${r.service}`, r.cost]));
	const jumps = new Map<string, number>();
	for (const [key, jump] of extraCosts(grownRates, rates)) {
		const cost = now.get(key) ?? 0;
		if (jump >= SURCHARGE_AT && jump >= cost * SURCHARGE_SHARE) {
			jumps.set(key, jump);
		}
	}
	return jumps;
}

export function combineRates(perBox: Rate[][]): Rate[] {
	if (perBox.length === 0) return [];
	const keyOf = (r: Rate) => `${r.carrier}|${r.service}`;
	const quotes = new Map<string, Rate>();
	for (const first of perBox[0]) {
		const key = keyOf(first);
		if (quotes.has(key)) continue;
		const matches = perBox.map((rates) =>
			rates
				.filter((r) => keyOf(r) === key)
				.sort((a, b) => a.cost - b.cost)
				.at(0),
		);
		if (matches.some((m) => m === undefined)) continue;
		const found = matches as Rate[];
		const days = found.map((m) => m.days);
		quotes.set(key, {
			// One box: its own rate (TikTok buys by this service id).
			id: found.map((m) => m.id).join("+"),
			carrier: first.carrier,
			service: first.service,
			serviceName: first.serviceName,
			cost: Math.round(found.reduce((sum, m) => sum + m.cost, 0) * 100) / 100,
			days: days.some((d) => d === null)
				? null
				: Math.max(...(days as number[])),
		});
	}
	return [...quotes.values()];
}

export type ServiceHistory = {
	service: string;
	sameContents: number;
	samePackage: number;
};

// Most likely first: the service these exact contents shipped with before,
// then what this box usually ships with, then cheapest.
export function rankRates<R extends { service: string; cost: number }>(
	rates: R[],
	history: ServiceHistory[],
): R[] {
	const score = new Map(
		history.map((h) => [h.service, h.sameContents * 10 + h.samePackage]),
	);
	return [...rates].sort(
		(a, b) =>
			(score.get(b.service) ?? 0) - (score.get(a.service) ?? 0) ||
			a.cost - b.cost,
	);
}
