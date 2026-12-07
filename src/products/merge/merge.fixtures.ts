import { and, eq } from "drizzle-orm";
import type { Db } from "#/db/client";
import * as schema from "#/db/schema";
import { quantityWorld } from "#/inventory/commitments.fixtures";
import { postMovements } from "#/inventory/ledger";

// The real cases: CA-D200 was a duplicate of CAN-D200. Two products, two of
// our shelves (Warehouse, Retail), one Shopify store, and helpers to give
// them history.
export async function mergeWorld(db: Db) {
	const world = await quantityWorld(db);
	const [store] = await db.select().from(schema.stores);
	const product = async (
		sku: string,
		extra: Partial<typeof schema.products.$inferInsert> = {},
	) => {
		const [row] = await db
			.insert(schema.products)
			.values({ sku, name: sku, kind: "simple", ...extra })
			.returning();
		return row;
	};
	const target = await product("CAN-D200");
	const source = await product("CA-D200");
	return {
		...world,
		store: store.id,
		target,
		source,
		product,
		// Received at `cost` each, so the shelf has an average.
		receive: (
			productId: number,
			locationId: number,
			units: number,
			cost: number,
		) =>
			postMovements(db, {
				lines: [{ productId, locationId, delta: units, reason: "receipt" }],
				costs: [{ productId, kind: "receipt", units, value: units * cost }],
			}),
		listing: async (productId: number | null, externalSku: string) => {
			const [row] = await db
				.insert(schema.listings)
				.values({
					storeId: store.id,
					externalId: `variant-${externalSku}-${Math.random()}`,
					externalSku,
					title: externalSku,
					productId,
				})
				.returning();
			return row;
		},
		supplier: async (code: string) => {
			const [row] = await db
				.insert(schema.suppliers)
				.values({ code, name: code })
				.returning();
			return row.id;
		},
		po: async (
			supplierId: number,
			status: (typeof schema.purchaseOrders.$inferInsert)["status"],
			lines: { productId: number; quantity: number; packSize?: number }[],
		) => {
			const [po] = await db
				.insert(schema.purchaseOrders)
				.values({ supplierId, status, locationId: world.warehouse })
				.returning();
			for (const l of lines)
				await db.insert(schema.purchaseOrderLines).values({
					purchaseOrderId: po.id,
					productId: l.productId,
					quantity: l.quantity,
					packSize: l.packSize ?? 1,
					unit: (l.packSize ?? 1) > 1 ? "CASE" : "EACH",
					supplierCount: l.packSize ?? 1,
				});
			return po.id;
		},
		poLines: (purchaseOrderId: number) =>
			db
				.select({
					productId: schema.purchaseOrderLines.productId,
					quantity: schema.purchaseOrderLines.quantity,
				})
				.from(schema.purchaseOrderLines)
				.where(eq(schema.purchaseOrderLines.purchaseOrderId, purchaseOrderId))
				.orderBy(schema.purchaseOrderLines.productId),
		productOf: async (id: number) => {
			const [row] = await db
				.select()
				.from(schema.products)
				.where(eq(schema.products.id, id));
			return row;
		},
		part: async (parentId: number, componentId: number) => {
			const [row] = await db
				.select({ quantity: schema.productComponents.quantity })
				.from(schema.productComponents)
				.where(
					and(
						eq(schema.productComponents.parentProductId, parentId),
						eq(schema.productComponents.componentProductId, componentId),
					),
				);
			return row?.quantity ?? null;
		},
	};
}
