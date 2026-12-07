import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { repairParts, repairs, repairTools } from "#/db/repair-schema";
import {
	listingSkuPushes,
	listings,
	orderLines,
	orderReturns,
	poFlags,
	productAliases,
	productBulkPrices,
	productComponents,
	productSuppliers,
	products,
	purchaseOrderAmendments,
	purchaseOrderLines,
	purchaseOrderSentSets,
	purchaseOrderSkippedParts,
	shelfTargets,
	supplierUnavailable,
	transferLines,
} from "#/db/schema";

// Every column that names a product, and what merging does with it. A
// column that moves has a ref: its table, the column, and the columns that
// find one of its rows once the column says the target, which the journal
// keeps so undoing moves exactly those rows back. One that stays says why.
// merge-coverage.test.ts fails when a column naming a product is added
// without saying here what a merge does with it.

// `amount` is the quantity a row adds to the target's when both have one.
type Ref = {
	table: PgTable;
	column: PgColumn;
	key: PgColumn[];
	amount?: PgColumn;
};

const ref = (
	table: PgTable,
	column: PgColumn,
	key: PgColumn[],
	amount?: PgColumn,
): Ref => ({ table, column, key, amount });

export const refs = {
	"listings.product_id": ref(listings, listings.productId, [listings.id]),
	"order_lines.product_id": ref(orderLines, orderLines.productId, [
		orderLines.id,
	]),
	"order_returns.refurb_product_id": ref(
		orderReturns,
		orderReturns.refurbProductId,
		[orderReturns.id],
	),
	"repairs.product_id": ref(repairs, repairs.productId, [repairs.id]),
	"repairs.refurb_product_id": ref(repairs, repairs.refurbProductId, [
		repairs.id,
	]),
	"repair_tools.product_id": ref(repairTools, repairTools.productId, [
		repairTools.id,
	]),
	"repair_parts.product_id": ref(
		repairParts,
		repairParts.productId,
		[repairParts.id],
		repairParts.quantity,
	),
	"products.refurbished_from_id": ref(products, products.refurbishedFromId, [
		products.id,
	]),
	"products.whole_set_of_id": ref(products, products.wholeSetOfId, [
		products.id,
	]),
	"products.merged_into_id": ref(products, products.mergedIntoId, [
		products.id,
	]),
	"product_aliases.product_id": ref(productAliases, productAliases.productId, [
		productAliases.alias,
	]),
	"product_components.component_product_id": ref(
		productComponents,
		productComponents.componentProductId,
		[productComponents.parentProductId],
		productComponents.quantity,
	),
	"transfer_lines.product_id": ref(
		transferLines,
		transferLines.productId,
		[transferLines.id],
		transferLines.quantity,
	),
	"shelf_targets.product_id": ref(shelfTargets, shelfTargets.productId, [
		shelfTargets.locationId,
	]),
	"product_suppliers.product_id": ref(
		productSuppliers,
		productSuppliers.productId,
		[productSuppliers.supplierId],
	),
	"product_bulk_prices.product_id": ref(
		productBulkPrices,
		productBulkPrices.productId,
		[productBulkPrices.supplierId, productBulkPrices.minQuantity],
	),
	"supplier_unavailable.product_id": ref(
		supplierUnavailable,
		supplierUnavailable.productId,
		[supplierUnavailable.supplierId],
	),
	"purchase_order_lines.product_id": ref(
		purchaseOrderLines,
		purchaseOrderLines.productId,
		[purchaseOrderLines.id],
		purchaseOrderLines.quantity,
	),
	"purchase_order_amendments.product_id": ref(
		purchaseOrderAmendments,
		purchaseOrderAmendments.productId,
		[purchaseOrderAmendments.id],
	),
	"purchase_order_sent_sets.set_product_id": ref(
		purchaseOrderSentSets,
		purchaseOrderSentSets.setProductId,
		[purchaseOrderSentSets.purchaseOrderId],
		purchaseOrderSentSets.sets,
	),
	"purchase_order_moved_parts.set_product_id": ref(
		purchaseOrderSkippedParts,
		purchaseOrderSkippedParts.setProductId,
		[
			purchaseOrderSkippedParts.purchaseOrderId,
			purchaseOrderSkippedParts.partProductId,
		],
	),
	"purchase_order_moved_parts.part_product_id": ref(
		purchaseOrderSkippedParts,
		purchaseOrderSkippedParts.partProductId,
		[
			purchaseOrderSkippedParts.purchaseOrderId,
			purchaseOrderSkippedParts.setProductId,
		],
	),
	"po_flags.product_id": ref(poFlags, poFlags.productId, [poFlags.id]),
	// A push remembers the product its listing sold, so a sync can tell the
	// SKU it pushed from a person's; the listing now sells the target.
	"listing_sku_pushes.product_id": ref(
		listingSkuPushes,
		listingSkuPushes.productId,
		[listingSkuPushes.id],
	),
} as const;

export type RefName = keyof typeof refs;

export const refOf = (name: RefName): Ref => refs[name];

// Columns that keep naming the source, and why. Append-only history can't
// be rewritten, so its balance moves instead: the merge's own ledger batch
// empties the source's shelves and value onto the target, and anything
// posted to the source later lands on the target (postMovements).
const ledger =
	"append-only ledger; the merge's batch moves its balance, and later postings land on the target";
const promised =
	"append-only promise to an order; merging waits while any is open";

export const stays: Record<string, string> = {
	"movements.product_id": ledger,
	"cost_entries.product_id": ledger,
	"stock_levels.product_id":
		"the merge's batch empties its shelves onto the target's",
	"stock_counts.product_id": "counts of its own shelf, undone on it",
	"count_log.product_id": "counts of its own shelf",
	"dispatch_lines.product_id":
		"what a dispatch held when packed, never changed",
	"stock_commitments.product_id": promised,
	"stock_commitment_parts.product_id": promised,
	"committed_stock.product_id": promised,
	"transfer_dispatch_lines.product_id":
		"append-only; merging waits while any is in transit",
	"transfer_receipt_lines.product_id":
		"append-only; merging waits while any is in transit",
	"product_components.parent_product_id":
		"its own parts list; kits and tool sets merge only with the same parts",
	"product_merges.source_id": "the merge log itself",
	"product_merges.target_id": "the merge log itself",
	"price_list_changes.product_id":
		"what a price list import set on that product, kept as the record of that import",
	"listing_check_reviews.product_id":
		"a listing marked right while it sold that product; selling the target flags it again for a look",
	"product_photo_uploads.product_id":
		"a 30-minute link to upload that product's photo",
};
