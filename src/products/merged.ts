import { and, desc, eq, isNull } from "drizzle-orm";
import type { Db } from "#/db/client";
import { productMerges, products } from "#/db/schema";

// A merged product stays only as a record: archived, its SKU freed, pointing
// at the product it became (products.mergedIntoId). Stock posted to it lands
// there (src/inventory/ledger/post.ts), and unmerging puts back what the
// merge changed, so an edit made to it in between would either reach the
// wrong product or be lost. Writes that mean one product refuse a merged
// one, naming the product to use instead.

export type MergedAway = {
	// "CAN-H9200 was merged into CAN-H9100", by the SKU it had then.
	said: string;
	// The product it is now, past any merged on since.
	into: string;
};

export async function mergedAway(
	db: Db,
	product: { id: number; sku: string; mergedIntoId: number | null },
): Promise<MergedAway | null> {
	if (product.mergedIntoId === null) return null;
	const [merge] = await db
		.select({ sourceSku: productMerges.sourceSku })
		.from(productMerges)
		.where(
			and(
				eq(productMerges.sourceId, product.id),
				isNull(productMerges.undoneAt),
			),
		)
		.orderBy(desc(productMerges.id))
		.limit(1);
	let into = { sku: "", mergedIntoId: product.mergedIntoId as number | null };
	// A target merged on since is merged too; what it means is at the end.
	for (let hops = 0; into.mergedIntoId !== null && hops < 50; hops++) {
		const [next] = await db
			.select({ sku: products.sku, mergedIntoId: products.mergedIntoId })
			.from(products)
			.where(eq(products.id, into.mergedIntoId));
		if (!next) break;
		into = next;
	}
	return {
		said: `${merge?.sourceSku ?? product.sku} was merged into ${into.sku}`,
		into: into.sku,
	};
}
