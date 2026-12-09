import { describe, expect, test } from "vitest";
import type { Rate } from "../shippo";
import {
	combineRates,
	extraCosts,
	grown,
	rankRates,
	surchargeJumps,
} from "./rates";

describe("rankRates", () => {
	const rate = (service: string, cost: number): Rate => ({
		id: service,
		carrier: "USPS",
		service,
		serviceName: service,
		cost,
		days: 2,
	});

	test("same contents beat same box, which beats cheapest", () => {
		const ranked = rankRates(
			[rate("cheap", 5), rate("box", 9), rate("contents", 12)],
			[
				{ service: "box", sameContents: 0, samePackage: 4 },
				{ service: "contents", sameContents: 1, samePackage: 0 },
			],
		);
		expect(ranked.map((r) => r.service)).toEqual(["contents", "box", "cheap"]);
	});
});

describe("near a surcharge", () => {
	test("grows the longest side by an inch and adds a pound", () => {
		const box = { packageId: 3, lengthMm: 300, widthMm: 1219, heightMm: 100 };
		expect(grown({ ...box, weightGrams: 2000 })).toEqual({
			packageId: 3,
			lengthMm: 300,
			widthMm: 1244,
			heightMm: 100,
			weightGrams: 2454,
		});
	});

	test("warns on a jump, not on the usual step up", () => {
		const rate = (service: string, cost: number): Rate => ({
			id: service,
			carrier: "UPS",
			service,
			serviceName: service,
			cost,
			days: 3,
		});
		const jumps = surchargeJumps(
			[rate("ground", 20), rate("air", 60), rate("cheap", 8)],
			[rate("ground", 34.25), rate("air", 66), rate("cheap", 9.5)],
		);
		// air's $6 is under a fifth of its price; cheap's is under $5.
		expect([...jumps]).toEqual([["UPS|ground", 14.25]]);
	});
});

describe("combineRates", () => {
	const rate = (id: string, service: string, cost: number, days = 3): Rate => ({
		id,
		carrier: "USPS",
		service,
		serviceName: `USPS ${service}`,
		cost,
		days,
	});

	test("an extra's cost is each service's price with it less without", () => {
		const costs = extraCosts(
			[rate("a", "ground", 9.35), rate("b", "priority", 12)],
			[rate("c", "ground", 7.1), rate("d", "express", 30)],
		);
		expect([...costs]).toEqual([["USPS|ground", 2.25]]);
	});

	test("one box is just its rates", () => {
		expect(combineRates([[rate("a", "ground", 7)]])).toEqual([
			rate("a", "ground", 7),
		]);
	});

	test("adds up each service across boxes, keeping only shared ones", () => {
		const quotes = combineRates([
			[rate("a1", "ground", 7.1, 3), rate("a2", "priority", 10)],
			[rate("b1", "ground", 8.2, 5)],
		]);
		expect(quotes).toEqual([
			{
				id: "a1+b1",
				carrier: "USPS",
				service: "ground",
				serviceName: "USPS ground",
				cost: 15.3,
				days: 5,
			},
		]);
	});
});
