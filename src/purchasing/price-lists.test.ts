import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import { auditEvents } from "#/db/identity-schema";
import * as schema from "#/db/schema";
import { createProduct } from "#/test/db";
import { setBulkPrices } from "./bulk-prices";
import {
	applyPriceList,
	previewPriceList,
	priceListImportsOf,
	priceSources,
	setPriceListUndone,
	undoPriceListImport,
} from "./price-lists";
import { carry, createPurchasingDb } from "./purchasing.fixtures";
import { setSupplierTerms } from "./suppliers";

let db: Db;
let warehouse: number;
let canam: number;

beforeEach(async () => {
	({ db, warehouse, canam } = await createPurchasingDb());
});

// A product CanAm sells, at its part number and price.
async function sells(sku: string, supplierSku: string | null, cost: number) {
	const id = await createProduct(db, sku, "simple");
	await carry(db, id, canam);
	await db.insert(schema.productSuppliers).values({
		productId: id,
		supplierId: canam,
		supplierCount: 1,
		supplierSku,
		cost,
	});
	return id;
}

const terms = async (productId: number) => {
	const [t] = await db
		.select({
			supplierSku: schema.productSuppliers.supplierSku,
			cost: schema.productSuppliers.cost,
		})
		.from(schema.productSuppliers)
		.where(
			and(
				eq(schema.productSuppliers.productId, productId),
				eq(schema.productSuppliers.supplierId, canam),
			),
		);
	return t;
};

async function draftLine(
	productId: number,
	quantity: number,
	unitCost: number,
) {
	const [po] = await db
		.insert(schema.purchaseOrders)
		.values({ supplierId: canam, locationId: warehouse, status: "draft" })
		.onConflictDoNothing()
		.returning();
	const id =
		po?.id ??
		(
			await db
				.select({ id: schema.purchaseOrders.id })
				.from(schema.purchaseOrders)
				.where(eq(schema.purchaseOrders.status, "draft"))
		)[0].id;
	const [line] = await db
		.insert(schema.purchaseOrderLines)
		.values({
			purchaseOrderId: id,
			productId,
			quantity,
			unitCost,
			supplierCount: 1,
		})
		.returning();
	return line.id;
}

const lineCost = async (id: number) =>
	(
		await db
			.select({ c: schema.purchaseOrderLines.unitCost })
			.from(schema.purchaseOrderLines)
			.where(eq(schema.purchaseOrderLines.id, id))
	)[0].c;

describe("price lists", () => {
	test("preview writes nothing", async () => {
		const a = await sells("CAN-H9100", "H9100", 10);
		const plan = await previewPriceList(db, {
			supplierId: canam,
			rows: [{ supplierSku: "H9100", cost: 11 }],
		});
		expect(plan.rows[0]).toMatchObject({ kind: "change", percent: 10 });
		expect(await terms(a)).toEqual({ supplierSku: "H9100", cost: 10 });
	});

	test("applies a list as one batch, moves drafts at the old price, and undoes it all", async () => {
		const a = await sells("CAN-H9100", "H9100", 10);
		const b = await sells("CAN-H9200", null, 20);
		const c = await sells("CAN-H9300", "H9300", 30);
		const atPrice = await draftLine(a, 2, 10);
		const byHand = await draftLine(b, 1, 18);
		const result = await applyPriceList(db, {
			supplierId: canam,
			tier: " Gold ",
			source: "canam-2027.pdf",
			rows: [
				{ supplierSku: "H9100", cost: 12 },
				{ supplierSku: "CAN-H9200", cost: 22 },
				{ supplierSku: "H9300", cost: 35 },
			],
			skip: ["H9300"],
		});
		expect(result).toMatchObject({ changed: 2, draftLines: 1 });
		expect(await terms(a)).toEqual({ supplierSku: "H9100", cost: 12 });
		expect(await terms(b)).toEqual({ supplierSku: "CAN-H9200", cost: 22 });
		expect(await terms(c)).toEqual({ supplierSku: "H9300", cost: 30 });
		expect(await lineCost(atPrice)).toBe(12);
		expect(await lineCost(byHand)).toBe(18);
		expect(await priceListImportsOf(db, canam)).toMatchObject([
			{ tier: "Gold", source: "canam-2027.pdf", changed: 2, undoneAt: null },
		]);
		expect(
			(await priceSources(db, canam)).map((s) => [s.productId, s.tier]),
		).toEqual([
			[a, "Gold"],
			[b, "Gold"],
		]);
		// Who did it is in the audit trail.
		expect(
			await db
				.select({ op: auditEvents.op })
				.from(auditEvents)
				.where(eq(auditEvents.tableName, "price_list_changes")),
		).toHaveLength(2);

		// A price changed by hand since stays; the rest goes back.
		await setSupplierTerms(db, { productId: b, supplierId: canam, cost: 25 });
		const undone = await undoPriceListImport(db, result.importId as number);
		expect(undone).toMatchObject({
			restored: 2,
			kept: [{ sku: "CAN-H9200", field: "cost" }],
			draftLines: 1,
		});
		expect(await terms(a)).toEqual({ supplierSku: "H9100", cost: 10 });
		expect(await terms(b)).toEqual({ supplierSku: null, cost: 25 });
		expect(await lineCost(atPrice)).toBe(10);
		await expect(
			undoPriceListImport(db, result.importId as number),
		).rejects.toThrow("already undone");
		expect(await priceSources(db, canam)).toEqual([]);

		// Undoing the undo sets them again, still keeping the hand-set price.
		expect(
			await setPriceListUndone(db, result.importId as number, false),
		).toMatchObject({
			restored: 2,
			kept: [{ sku: "CAN-H9200", field: "cost" }],
		});
		expect(await terms(a)).toEqual({ supplierSku: "H9100", cost: 12 });
		expect(await terms(b)).toEqual({ supplierSku: "CAN-H9200", cost: 25 });
		expect(await lineCost(atPrice)).toBe(12);
	});

	test("applies nothing it reports: mismatches, units, other suppliers' products", async () => {
		const b700 = await sells("CAN-B700", null, 5);
		const other = await createProduct(db, "FCI-1", "simple");
		const result = await applyPriceList(db, {
			supplierId: canam,
			rows: [
				{ supplierSku: "B700-V1", cost: 6 },
				{ supplierSku: "FCI-1", cost: 1 },
			],
		});
		expect(result.importId).toBeNull();
		expect(result.plan.rows.map((r) => r.kind)).toEqual([
			"mismatch",
			"not_sold",
		]);
		expect(result.plan.patterns).toEqual([
			{ pattern: "CAN-* ↔ *-V1", rows: 1 },
		]);
		expect(await terms(b700)).toEqual({ supplierSku: null, cost: 5 });
		expect(other).toBeGreaterThan(0);
		// Confirmed, it applies, part number and all.
		await applyPriceList(db, {
			supplierId: canam,
			rows: [{ supplierSku: "B700-V1", cost: 6, sku: "CAN-B700" }],
		});
		expect(await terms(b700)).toEqual({ supplierSku: "B700-V1", cost: 6 });
	});

	test("reports what the list leaves out as likely discontinued", async () => {
		await sells("CAN-H9100", "H9100", 10);
		await sells("CAN-OLD", "OLD1", 10);
		const plan = await previewPriceList(db, {
			supplierId: canam,
			rows: [{ supplierSku: "H9100", cost: 10 }],
		});
		expect(plan.rows[0].kind).toBe("same");
		expect(plan.missing.map((m) => m.sku)).toEqual(["CAN-OLD"]);
	});

	test("warns of bulk prices the new price passes, and keeps them", async () => {
		const a = await sells("CAN-H9100", "H9100", 10);
		await setBulkPrices(db, {
			productId: a,
			supplierId: canam,
			breaks: [{ minQuantity: 10, cost: 9 }],
		});
		const result = await applyPriceList(db, {
			supplierId: canam,
			rows: [{ supplierSku: "H9100", cost: 8.5 }],
		});
		expect(result.plan.rows[0]).toMatchObject({
			kind: "change",
			warnings: ["Bulk price from 10 (9) is no longer under 8.5"],
		});
		expect(await terms(a)).toMatchObject({ cost: 8.5 });
	});
});
