import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { createProduct } from "#/test/db";
import { receive } from "./orders";
import { createPurchasingDb, daysAgo, now } from "./purchasing.fixtures";
import { setTiers, tierSpendOf, tiersOf } from "./tiers";

let db: Db;
let warehouse: number;
let canam: number;

beforeEach(async () => {
	({ db, warehouse, canam } = await createPurchasingDb());
});

async function po(
	status: "draft" | "sent" | "closed" | "cancelled",
	lines: { productId: number; quantity: number; unitCost: number }[],
	sentAt: Date | null = daysAgo(30),
) {
	const [order] = await db
		.insert(schema.purchaseOrders)
		.values({
			supplierId: canam,
			locationId: warehouse,
			status,
			sentAt: status === "draft" ? null : sentAt,
		})
		.returning();
	const made = await db
		.insert(schema.purchaseOrderLines)
		.values(
			lines.map((l) => ({ ...l, purchaseOrderId: order.id, supplierCount: 1 })),
		)
		.returning({ id: schema.purchaseOrderLines.id });
	return { id: order.id, lineIds: made.map((m) => m.id) };
}

describe("tiers", () => {
	test("replaces tiers and the period, returning what it had", async () => {
		await setTiers(db, canam, {
			period: { kind: "year", startMonth: 1 },
			tiers: [{ name: "Gold", amount: 80_000 }],
		});
		const was = await setTiers(db, canam, {
			period: { kind: "rolling" },
			tiers: [
				{ name: " Platinum ", amount: 150_000 },
				{ name: "Gold", amount: 80_000 },
			],
		});
		expect(was).toEqual({
			period: { kind: "year", startMonth: 1 },
			tiers: [{ name: "Gold", amount: 80_000 }],
		});
		expect(await tiersOf(db, canam)).toEqual({
			period: { kind: "rolling" },
			tiers: [
				{ name: "Gold", amount: 80_000 },
				{ name: "Platinum", amount: 150_000 },
			],
		});
		await expect(
			setTiers(db, canam, {
				period: { kind: "rolling" },
				tiers: [
					{ name: "Gold", amount: 1 },
					{ name: "gold", amount: 2 },
				],
			}),
		).rejects.toThrow("same name");
		await expect(
			setTiers(db, canam, {
				period: { kind: "year", startMonth: 13 },
				tiers: [],
			}),
		).rejects.toThrow("month 1 to 12");
	});

	test("counts real POs once each: deliveries, back orders, cancelled, drafts, discounts, freight", async () => {
		const adapter = await createProduct(db, "CAN-H9100", "simple");
		const cable = await createProduct(db, "CAN-H9200", "simple");
		await setTiers(db, canam, {
			period: { kind: "year", startMonth: 1 },
			tiers: [{ name: "Gold", amount: 80_000 }],
		});
		// $20,000 on one line, delivered in two boxes.
		const big = await po("sent", [
			{ productId: adapter, quantity: 100, unitCost: 200 },
		]);
		for (const quantity of [60, 40])
			await receive(db, {
				key: crypto.randomUUID(),
				lineId: big.lineIds[0],
				quantity,
			});
		// $5,000 with 10% off, half here and the rest back-ordered.
		const part = await po("sent", [
			{ productId: cable, quantity: 50, unitCost: 100 },
		]);
		await db.insert(schema.purchaseOrderDiscounts).values({
			lineId: part.lineIds[0],
			percent: 10,
		});
		await receive(db, {
			key: crypto.randomUUID(),
			lineId: part.lineIds[0],
			quantity: 25,
		});
		await db.insert(schema.purchaseOrderCharges).values([
			{ purchaseOrderId: part.id, kind: "freight", amount: 300 },
			{ purchaseOrderId: part.id, kind: "credit", amount: -100 },
		]);
		await po("cancelled", [
			{ productId: adapter, quantity: 10, unitCost: 200 },
		]);
		await po("draft", [{ productId: cable, quantity: 10, unitCost: 100 }]);
		// Last year's doesn't count toward this one.
		await po(
			"closed",
			[{ productId: adapter, quantity: 10, unitCost: 200 }],
			new Date("2025-11-01T15:00:00Z"),
		);

		const [s] = await tierSpendOf(db, "with_tiers", now);
		expect(s.supplier.code).toBe("CANAM");
		expect(s.cents).toEqual({
			received: 2_000_000 + 225_000 - 10_000,
			onOrder: 225_000,
			spent: 2_440_000,
			drafts: 100_000,
			notCounted: 30_000,
		});
		expect(s.pos).toBe(2);
		expect(s.tiers).toMatchObject([
			{ name: "Gold", reached: false, toGo: 5_560_000 },
		]);
		expect(await tierSpendOf(db, [], now)).toEqual([]);
	});
});
