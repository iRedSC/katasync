import { beforeEach, expect, test } from "vitest";
import type { Db } from "#/db/client";
import { createProduct } from "#/test/db";
import { saveCostReport } from "./charges";
import { type ProfitFixture, profitFixture } from "./profit.fixtures";
import { profitLineDetail } from "./profit-line";

let db: Db;
let order: ProfitFixture["order"];

beforeEach(async () => {
	({ db, order } = await profitFixture());
});

const now = new Date("2026-10-20T12:00:00Z");
const at = (day: string) => ({ placedAt: new Date(`${day}T15:00:00Z`) });

test("a sale's order, its charges, and the product's other sales", async () => {
	const hammer = await createProduct(db, "HAMMER", "simple");
	const sale = await order(
		"#a",
		[
			{ unitPrice: 30, quantity: 1, unitCost: 10 },
			{ unitPrice: 10, quantity: 1, unitCost: 4, productId: hammer },
		],
		at("2026-10-15"),
	);
	await saveCostReport(db, {
		orderId: sale.id,
		billedBy: "shopify",
		settled: false,
		noLabel: true,
		charges: [{ kind: "fee", description: "Processing fee", amount: 4 }],
	});
	const earlier = await order(
		"#b",
		[{ unitPrice: 30, quantity: 2, unitCost: 10 }],
		at("2026-09-30"),
	);
	// Too long ago to say how it sells now.
	await order(
		"#old",
		[{ unitPrice: 30, quantity: 1, unitCost: 10 }],
		at("2026-05-01"),
	);
	// Not shipped, so it has made nothing yet.
	await order("#open", [{ unitPrice: 30, quantity: 1, unitCost: 10 }], {
		...at("2026-10-18"),
		fulfillmentStatus: "UNFULFILLED",
	});

	const detail = await profitLineDetail(db, sale.lineIds[0], now);
	expect(detail?.order).toMatchObject({ revenue: 40, fees: 4, profit: 22 });
	// The fee is shared by what each item sold for.
	expect(detail?.lines).toMatchObject([
		{ lineId: sale.lineIds[0], sku: "WRENCH", revenue: 30, profit: 17 },
		{ lineId: sale.lineIds[1], sku: "HAMMER", revenue: 10, profit: 5 },
	]);
	expect(detail?.charges).toEqual([
		{
			billedBy: "shopify",
			kind: "fee",
			description: "Processing fee",
			amount: 4,
		},
	]);
	// The wrench's shipped sales, oldest first, and never the hammer's.
	expect(detail?.history).toMatchObject([
		{ lineId: earlier.lineIds[0], orderName: "#b", quantity: 2, revenue: 60 },
		{ lineId: sale.lineIds[0], orderName: "#a", quantity: 1, profit: 17 },
	]);
	expect(detail?.historyCut).toBe(false);
});

test("a line that isn't there has nothing behind it", async () => {
	expect(await profitLineDetail(db, 999, now)).toBeNull();
});
