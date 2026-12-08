import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import {
	orderCharges,
	orderLineProfit,
	orderLines,
	orderProfit,
	orders,
	products,
} from "#/db/schema";
import { labelRebills } from "./postage-adjustments";

// What stands behind one item sold on the Profit tab: its order's own totals
// and the items it shares them with, each charge as the marketplace worded
// it, why a carrier re-billed it, and how the same product has sold lately,
// so a bad sale reads as a one-off or as the pattern.

// How far back a product's other sales are read, and how many at most.
export const HISTORY_DAYS = 90;
const HISTORY_LIMIT = 200;

const lp = orderLineProfit;

// A line's profit, named as the list names it. Read by order id: the view
// shares charges along each order's lines, so only a filter on the order
// reaches inside it.
const sale = {
	lineId: lp.lineId,
	orderId: lp.orderId,
	orderName: orders.name,
	soldOn: lp.soldOn,
	placedAt: lp.placedAt,
	productId: lp.productId,
	sku: sql<string | null>`coalesce(${products.sku}, ${orderLines.sku})`,
	name: sql<string>`coalesce(${products.name}, ${orderLines.title})`,
	quantity: lp.quantity,
	revenue: lp.revenue,
	profit: lp.profit,
	costKnown: lp.costKnown,
};
const sales = (db: Db) =>
	db
		.select(sale)
		.from(lp)
		.innerJoin(orders, eq(orders.id, lp.orderId))
		.innerJoin(orderLines, eq(orderLines.id, lp.lineId))
		.leftJoin(products, eq(products.id, lp.productId));

export type LineSale = Awaited<ReturnType<typeof sales>>[number];

export async function profitLineDetail(
	db: Db,
	lineId: number,
	now = new Date(),
) {
	const [line] = await db
		.select({ orderId: orderLines.orderId, productId: orderLines.productId })
		.from(orderLines)
		.where(eq(orderLines.id, lineId));
	if (!line) return null;
	const { orderId, productId } = line;
	const since = new Date(now.getTime() - HISTORY_DAYS * 86_400_000);
	// The product's orders, newest first, found on the tables so the
	// view is only asked for those.
	const sold =
		productId === null
			? []
			: await db
					.selectDistinct({ id: orders.id, placedAt: orders.placedAt })
					.from(orderLines)
					.innerJoin(orders, eq(orders.id, orderLines.orderId))
					.where(
						and(
							eq(orderLines.productId, productId),
							gte(orders.placedAt, since),
						),
					)
					.orderBy(desc(orders.placedAt))
					.limit(HISTORY_LIMIT);
	const [[order], lines, charges, rebills, history] = await Promise.all([
		db.select().from(orderProfit).where(eq(orderProfit.orderId, orderId)),
		sales(db).where(eq(lp.orderId, orderId)).orderBy(lp.lineId),
		db
			.select({
				billedBy: orderCharges.billedBy,
				kind: orderCharges.kind,
				description: orderCharges.description,
				amount: orderCharges.amount,
			})
			.from(orderCharges)
			.where(eq(orderCharges.orderId, orderId))
			.orderBy(orderCharges.id),
		labelRebills(db, [orderId]),
		productId === null || sold.length === 0
			? []
			: sales(db)
					.where(
						and(
							inArray(
								lp.orderId,
								sold.map((o) => o.id),
							),
							eq(lp.productId, productId),
							eq(lp.shipped, true),
						),
					)
					.orderBy(lp.placedAt, lp.lineId),
	]);
	if (!order) return null;
	return {
		order,
		// Every item on the order, this one included, in line order.
		lines,
		charges,
		rebills: rebills.get(orderId) ?? [],
		// The product's shipped sales in the last HISTORY_DAYS, oldest first;
		// this sale is among them when it's that recent.
		history,
		// More sold than were read, so the history is only the newest.
		historyCut: sold.length === HISTORY_LIMIT,
	};
}

export type ProfitLineDetail = NonNullable<
	Awaited<ReturnType<typeof profitLineDetail>>
>;
