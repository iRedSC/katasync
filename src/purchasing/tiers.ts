import { and, asc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	purchaseOrderCharges,
	purchaseOrderDiscounts,
	purchaseOrderLines,
	purchaseOrderReceipts,
	purchaseOrders,
	supplierSpendTiers,
	suppliers,
} from "#/db/schema";
import { discountOf } from "./discount";
import { PurchaseOrderError } from "./orders";
import {
	type SpendLine,
	type Tier,
	type TierPeriod,
	tierSpend,
} from "./tier-spend";

// Suppliers' spend tiers in the database: setting them, and reading spend
// toward them (the sums are in ./tier-spend.ts).

export const MAX_TIERS = 10;

function periodOf(s: {
	tierPeriod: "year" | "rolling";
	tierYearStartMonth: number | null;
}): TierPeriod {
	return s.tierPeriod === "rolling"
		? { kind: "rolling" }
		: { kind: "year", startMonth: s.tierYearStartMonth ?? 1 };
}

export async function tiersOf(db: Db, supplierId: number) {
	const [supplier] = await db
		.select({
			tierPeriod: suppliers.tierPeriod,
			tierYearStartMonth: suppliers.tierYearStartMonth,
		})
		.from(suppliers)
		.where(eq(suppliers.id, supplierId));
	if (!supplier) throw new PurchaseOrderError("No such supplier");
	const tiers = await db
		.select({
			name: supplierSpendTiers.name,
			amount: supplierSpendTiers.amount,
		})
		.from(supplierSpendTiers)
		.where(eq(supplierSpendTiers.supplierId, supplierId))
		.orderBy(asc(supplierSpendTiers.amount));
	return { period: periodOf(supplier), tiers };
}

// Replaces a supplier's tiers and the period they're counted in. Returns
// what it had, so it can be put back the same way.
export async function setTiers(
	db: Db,
	supplierId: number,
	input: { period: TierPeriod; tiers: Tier[] },
) {
	const tiers = input.tiers.map((t) => ({
		name: t.name.trim().replace(/\s+/g, " "),
		amount: Math.round(t.amount * 100) / 100,
	}));
	if (tiers.length > MAX_TIERS)
		throw new PurchaseOrderError(`${MAX_TIERS} tiers at most`);
	for (const t of tiers) {
		if (t.name === "") throw new PurchaseOrderError("A tier needs a name");
		if (!(Number.isFinite(t.amount) && t.amount > 0))
			throw new PurchaseOrderError(`${t.name} needs an amount over $0`);
	}
	const names = new Set(tiers.map((t) => t.name.toLowerCase()));
	if (names.size < tiers.length)
		throw new PurchaseOrderError("Two tiers have the same name");
	if (new Set(tiers.map((t) => t.amount)).size < tiers.length)
		throw new PurchaseOrderError("Two tiers have the same amount");
	const { period } = input;
	if (
		period.kind === "year" &&
		!(
			Number.isInteger(period.startMonth) &&
			period.startMonth >= 1 &&
			period.startMonth <= 12
		)
	)
		throw new PurchaseOrderError(
			`A year starts in month 1 to 12, got ${period.startMonth}`,
		);
	return db.transaction(async (tx) => {
		const [had] = await tx
			.select({
				tierPeriod: suppliers.tierPeriod,
				tierYearStartMonth: suppliers.tierYearStartMonth,
			})
			.from(suppliers)
			.where(eq(suppliers.id, supplierId))
			.for("update");
		if (!had) throw new PurchaseOrderError("No such supplier");
		const was = await tx
			.delete(supplierSpendTiers)
			.where(eq(supplierSpendTiers.supplierId, supplierId))
			.returning({
				name: supplierSpendTiers.name,
				amount: supplierSpendTiers.amount,
			});
		if (tiers.length > 0)
			await tx
				.insert(supplierSpendTiers)
				.values(tiers.map((t) => ({ ...t, supplierId })));
		await tx
			.update(suppliers)
			.set({
				tierPeriod: period.kind,
				tierYearStartMonth: period.kind === "year" ? period.startMonth : null,
			})
			.where(eq(suppliers.id, supplierId));
		return {
			period: periodOf(had),
			tiers: was.sort((a, b) => a.amount - b.amount),
		};
	});
}

// Spend toward each supplier's tiers, for those given or all with tiers.
export async function tierSpendOf(
	db: Db,
	supplierIds: number[] | "with_tiers",
	now = new Date(),
) {
	const ids =
		supplierIds === "with_tiers"
			? (
					await db
						.selectDistinct({ id: supplierSpendTiers.supplierId })
						.from(supplierSpendTiers)
				).map((r) => r.id)
			: supplierIds;
	if (ids.length === 0) return [];
	const [found, tiers, lines, discounts, charges] = await Promise.all([
		db
			.select({
				id: suppliers.id,
				name: suppliers.name,
				code: suppliers.code,
				tierPeriod: suppliers.tierPeriod,
				tierYearStartMonth: suppliers.tierYearStartMonth,
			})
			.from(suppliers)
			.where(inArray(suppliers.id, ids)),
		db
			.select({
				supplierId: supplierSpendTiers.supplierId,
				name: supplierSpendTiers.name,
				amount: supplierSpendTiers.amount,
			})
			.from(supplierSpendTiers)
			.where(inArray(supplierSpendTiers.supplierId, ids)),
		// One row per line: receipts are summed apart, so a line delivered
		// in several boxes is still one line.
		db
			.select({
				lineId: purchaseOrderLines.id,
				supplierId: purchaseOrders.supplierId,
				purchaseOrderId: purchaseOrders.id,
				status: purchaseOrders.status,
				sentAt: purchaseOrders.sentAt,
				quantity: purchaseOrderLines.quantity,
				unitCost: purchaseOrderLines.unitCost,
				received: sql<number>`coalesce((select sum(${purchaseOrderReceipts.quantity}) from ${purchaseOrderReceipts} where ${purchaseOrderReceipts.lineId} = ${purchaseOrderLines.id}), 0)::int`,
			})
			.from(purchaseOrderLines)
			.innerJoin(
				purchaseOrders,
				eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId),
			)
			.where(spending(ids, now)),
		db
			.select({
				lineId: purchaseOrderDiscounts.lineId,
				units: purchaseOrderDiscounts.units,
				percent: purchaseOrderDiscounts.percent,
				amount: purchaseOrderDiscounts.amount,
			})
			.from(purchaseOrderDiscounts)
			.innerJoin(
				purchaseOrderLines,
				eq(purchaseOrderLines.id, purchaseOrderDiscounts.lineId),
			)
			.innerJoin(
				purchaseOrders,
				eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId),
			)
			.where(and(spending(ids, now), isNull(purchaseOrderDiscounts.removedAt)))
			.orderBy(purchaseOrderDiscounts.id),
		db
			.select({
				supplierId: purchaseOrders.supplierId,
				purchaseOrderId: purchaseOrderCharges.purchaseOrderId,
				kind: purchaseOrderCharges.kind,
				amount: purchaseOrderCharges.amount,
			})
			.from(purchaseOrderCharges)
			.innerJoin(
				purchaseOrders,
				eq(purchaseOrders.id, purchaseOrderCharges.purchaseOrderId),
			)
			.where(spending(ids, now)),
	]);
	const byLine = new Map<number, SpendLine["discounts"]>();
	for (const { lineId, ...d } of discounts.map(discountOf))
		byLine.set(lineId, [...(byLine.get(lineId) ?? []), d]);
	return found
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((s) => ({
			supplier: { id: s.id, name: s.name, code: s.code },
			...tierSpend({
				period: periodOf(s),
				tiers: tiers.filter((t) => t.supplierId === s.id),
				lines: lines
					.filter((l) => l.supplierId === s.id)
					.map(({ lineId, supplierId: _, ...l }) => ({
						...l,
						discounts: byLine.get(lineId) ?? [],
					})),
				charges: charges.filter((c) => c.supplierId === s.id),
				now,
			}),
		}));
}

// POs that can count: not cancelled, not still a suggestion, and sent
// recently enough to fall in a period (none is longer than a year).
const spending = (ids: number[], now: Date) =>
	and(
		inArray(purchaseOrders.supplierId, ids),
		ne(purchaseOrders.status, "cancelled"),
		ne(purchaseOrders.status, "suggested"),
		or(
			isNull(purchaseOrders.sentAt),
			gte(purchaseOrders.sentAt, new Date(now.getTime() - 400 * 86_400_000)),
		),
	);
