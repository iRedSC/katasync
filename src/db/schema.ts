import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	bigint,
	boolean,
	check,
	customType,
	date,
	foreignKey,
	index,
	integer,
	jsonb,
	numeric,
	pgEnum,
	pgTable,
	pgView,
	primaryKey,
	smallint,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { Condition } from "#/inbox/rules";
import type { VoicemailState } from "#/inbox/voicemail-model";
import type { Standing } from "#/markets/standing";
import type { ReturnLabel, SafetClaim } from "#/orders/return-evidence";
import type { MergeJournal, MergeSummary } from "#/products/merge/types";
import type { Applied, Proposal } from "#/purchasing/inbox/ai-filing-shapes";
import type { Statement } from "#/reports/statements/types";

// Raw bytes, for files kept in the database (label PDFs).
const bytea = customType<{ data: Buffer; driverData: Uint8Array }>({
	dataType: () => "bytea",
	// node-postgres returns a Buffer, PGlite (tests) a plain Uint8Array.
	fromDriver: (value) => Buffer.from(value),
});

// `owned` is the warehouse: orders ship from it. `retail` is our store: POS
// sales take its stock, and shipped orders take from it what the warehouse is
// out of (someone fetches it), so the channels sell both. `fba` stock is
// Amazon's: we only mirror what Amazon reports and never route orders to it.
export const locationKind = pgEnum("location_kind", [
	"owned",
	"fba",
	"retail",
	"transit",
]);

export const locations = pgTable(
	"locations",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		name: text().notNull().unique(),
		kind: locationKind().notNull(),
		// The shelf Shopify POS sales take stock from (recordSale via
		// saleLocation). At most one, and only one of ours: never Amazon's FBA.
		posPrimary: boolean().notNull().default(false),
		// Ship-from address for labels, filled from the store's own location
		// record rather than typed in.
		shipFromName: text(),
		address1: text(),
		address2: text(),
		city: text(),
		region: text(),
		postalCode: text(),
		country: text(),
		phone: text(),
		// Carriers want an email on the sender; the store's contact email.
		email: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("locations_one_pos_primary")
			.on(t.posPrimary)
			.where(sql`${t.posPrimary}`),
		// POS sales find their shelf as the one retail store.
		uniqueIndex("locations_one_retail")
			.on(t.kind)
			.where(sql`${t.kind} = 'retail'`),
		check(
			"locations_pos_primary_ours",
			sql`not ${t.posPrimary} or ${t.kind} in ('owned', 'retail')`,
		),
	],
);

// simple: a stocked item.
// kit: pre-assembled from simple components; has its own stock.
// bundle: virtual; no stock of its own, availability comes from components.
export const productKind = pgEnum("product_kind", ["simple", "kit", "bundle"]);

// A family of variants, e.g. one flat box in several sizes. Display only:
// stock, recipes, and listings all work on individual products. A group
// lives while it has a product; the last one leaving deletes it
// (src/products/groups.ts).
export const productGroups = pgTable(
	"product_groups",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		name: text().notNull().unique(),
		imageUrl: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	// One group per name in any capitals, as setVariantGroups finds them.
	(t) => [
		uniqueIndex("product_groups_name_idx").on(sql`lower(btrim(${t.name}))`),
	],
);

// The canonical record for one SKU. Listings on every channel map onto this.
export const products = pgTable(
	"products",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		sku: text().notNull().unique(),
		name: text().notNull(),
		kind: productKind().notNull(),
		groupId: integer().references(() => productGroups.id),
		// The line it's sold in, e.g. "Columbia". Every supplier carrying the
		// catalog sells it; none does while it has no catalog.
		catalogId: integer().references(() => catalogs.id, {
			onDelete: "set null",
		}),
		// What sets this apart within its group, e.g. "12 x 9 x 2".
		variantName: text(),
		// An http(s) address, or /products/photo/<id> for one uploaded here
		// (productPhotos).
		imageUrl: text(),
		// The photo (or its absence) is someone's choice: syncs never fill it
		// in. Refreshing from the listing, asked for, takes it back to the
		// listing's. Rules live in src/products/image.ts.
		imageByHand: boolean().notNull().default(false),
		// Free-form type for filtering and reports, e.g. "Flat Box".
		category: text(),
		// UPC/EAN. Unique so a scan finds exactly one product.
		barcode: text().unique(),
		// USD: the moving average cost of one item of its stock, across every
		// shelf. Only src/inventory/valuation.ts writes it, with a cost entry
		// for each change; a trigger records any other write.
		unitCost: numeric({ precision: 12, scale: 4, mode: "number" }),
		// When the cost was last set, to tell when it may have gone stale. A
		// trigger (drizzle/0077) sets it whenever the cost changes and clears it
		// with the cost; receiving a PO and editing the cost set it even when the
		// number stays the same. Null on a cost from before it was tracked.
		unitCostUpdatedAt: timestamp({ withTimezone: true }),
		// Shipped weight and box size, for buying labels.
		weightGrams: integer(),
		// Always offer insurance when this ships, whatever the order's value.
		insureWhenShipped: boolean().notNull().default(false),
		// An aerosol: quick ship starts its boxes as hazmat (see
		// shipping/hazmat.ts).
		aerosol: boolean().notNull().default(false),
		lengthMm: integer(),
		widthMm: integer(),
		heightMm: integer(),
		// How much we like to keep on our own shelves. Both or neither; neither
		// means the defaults in settings. Shown as the on hand ring on POs.
		minStock: integer(),
		maxStock: integer(),
		// Set while nobody has counted it yet and it sells without limit: stock
		// push sends every channel a large number (src/inventory/not-counted.ts)
		// and reordering, stock value, and stockout risk leave it out. Sales
		// still post to the ledger. Only a shelf count clears it, and nothing
		// sets it back.
		notCountedSince: timestamp({ withTimezone: true }),
		// Stock push shows 0 on every channel once this few or fewer can be
		// sold, so the last units aren't sold out from under a miscount.
		closeAt: integer(),
		// Set when it's no longer carried: left out of lists, pickers,
		// reordering, counting, and listing matching, its history kept. Only an
		// inert product is archived (src/products/archive.ts).
		archivedAt: timestamp({ withTimezone: true }),
		// A refurbished one-off made from a returned unit of refurbishedFromId
		// (src/orders/refurbish.ts), in condition: the handle of a Shopify
		// "condition" metaobject, which the theme styles. It's archived, here
		// and in Shopify, once its last unit sells.
		refurbishedFromId: integer().references((): AnyPgColumn => products.id),
		condition: text(),
		// About this one unit, for a refurb: on its Shopify page (metafield
		// custom.details) and its box label.
		notes: text(),
		// On a kit: the tool set this is, still boxed as it came in. Orders
		// for the set take these before its loose parts, and it stays closed
		// until someone takes it apart (src/inventory/whole-sets.ts). A set
		// has at most one.
		wholeSetOfId: integer().references((): AnyPgColumn => products.id, {
			onDelete: "set null",
		}),
		// Set once it was merged into another product (src/products/merge):
		// it's archived, its SKU is that product's alias, and stock posted to
		// it lands there. Always the end of the chain, never a product that
		// was merged itself.
		mergedIntoId: integer().references((): AnyPgColumn => products.id),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("products_group_idx").on(t.groupId),
		// Two variants of one group can't go by the same label, in any capitals.
		uniqueIndex("products_group_variant_idx")
			.on(t.groupId, sql`lower(${t.variantName})`)
			.where(sql`${t.variantName} is not null`),
		uniqueIndex("products_whole_set_of_idx").on(t.wholeSetOfId),
		check(
			"products_whole_set_is_kit",
			sql`${t.wholeSetOfId} is null or ${t.kind} = 'kit'`,
		),
		// Boxes are counted as they're put away, so they never sell without
		// limit.
		check(
			"products_whole_set_is_counted",
			sql`${t.wholeSetOfId} is null or ${t.notCountedSince} is null`,
		),
		index("products_catalog_idx").on(t.catalogId),
		check(
			"products_refurb_has_condition",
			sql`(${t.refurbishedFromId} is null) = (${t.condition} is null)`,
		),
		check(
			"products_refurb_is_simple",
			sql`${t.refurbishedFromId} is null or ${t.kind} = 'simple'`,
		),
		// Order lines match a SKU in other capitals (resolveProduct), on every
		// sync pass for each line still without a product.
		index("products_sku_lower_idx").on(sql`lower(${t.sku})`),
		check("products_close_at_positive", sql`${t.closeAt} > 0`),
		// A tool set has no shelf to count; its parts carry the state.
		check(
			"products_bundle_never_uncounted",
			sql`${t.kind} <> 'bundle' or ${t.notCountedSince} is null`,
		),
		check(
			"products_variant_needs_group",
			sql`${t.variantName} is null or ${t.groupId} is not null`,
		),
		check(
			"products_cost_date_needs_cost",
			sql`${t.unitCostUpdatedAt} is null or ${t.unitCost} is not null`,
		),
		check(
			"products_merged_is_archived",
			sql`${t.mergedIntoId} is null or (${t.archivedAt} is not null and ${t.mergedIntoId} <> ${t.id})`,
		),
		index("products_merged_into_idx").on(t.mergedIntoId),
		check(
			"products_stock_range",
			sql`(${t.minStock} is null and ${t.maxStock} is null) or (${t.minStock} is not null and ${t.maxStock} is not null and ${t.minStock} >= 0 and ${t.maxStock} > ${t.minStock})`,
		),
	],
);

// Other seller SKUs that mean this product, e.g. an FBA listing's
// "ECDT-12KIT-AMZ" for "ECDT-12KIT", or its SKU before a rename. Matched in
// any capitals. A SKU, in any capitals, names one product as its SKU or as
// an alias: product_aliases_alias_key keeps aliases apart, and the
// sku_namespace triggers (migration 0193) keep aliases and SKUs apart.
export const productAliases = pgTable(
	"product_aliases",
	{
		alias: text().primaryKey(),
		productId: integer()
			.notNull()
			.references(() => products.id),
	},
	(t) => [
		uniqueIndex("product_aliases_alias_key").on(sql`lower(btrim(${t.alias}))`),
	],
);

// Recipe for kits and bundles. Which kinds may contain which is enforced in
// src/inventory/recipes.ts.
export const productComponents = pgTable(
	"product_components",
	{
		parentProductId: integer()
			.notNull()
			.references(() => products.id),
		componentProductId: integer()
			.notNull()
			.references(() => products.id),
		quantity: integer().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.parentProductId, t.componentProductId] }),
		// The key leads with the parent; this finds every set a part is in.
		index("product_components_component_parent_idx").on(
			t.componentProductId,
			t.parentProductId,
		),
		check("product_components_quantity_positive", sql`${t.quantity} > 0`),
		check(
			"product_components_not_self",
			sql`${t.parentProductId} <> ${t.componentProductId}`,
		),
	],
);

// One product merged into another (src/products/merge): what the source
// had moved to the target, and the source archived, pointing at it.
// `journal` is every change in the order made, so undoing replays it
// backwards; `summary` is what the merge reported. `batchId` is the ledger
// batch that moved the source's stock, if it had any.
export const productMerges = pgTable(
	"product_merges",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		sourceId: integer()
			.notNull()
			.references(() => products.id),
		targetId: integer()
			.notNull()
			.references(() => products.id),
		// The source's SKU before the merge freed it to be the target's alias.
		sourceSku: text().notNull(),
		summary: jsonb().$type<MergeSummary>().notNull(),
		journal: jsonb().$type<MergeJournal>().notNull(),
		batchId: uuid(),
		mergedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		undoneAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		check("product_merges_two", sql`${t.sourceId} <> ${t.targetId}`),
		uniqueIndex("product_merges_one_live")
			.on(t.sourceId)
			.where(sql`${t.undoneAt} is null`),
		index("product_merges_target_idx").on(t.targetId),
	],
);

export const movementReason = pgEnum("movement_reason", [
	"receipt",
	"sale",
	"return",
	"adjustment",
	"transfer_out",
	"transfer_in",
	"assembly_consume",
	"assembly_produce",
	// Starting stock carried over from another system.
	"opening_balance",
	// Oversold stock written off as a receipt lands, so the shelf restarts
	// from 0. Always in the receipt's batch.
	"oversold_reset",
	// Units booked under the wrong product, moved to the right one on the
	// same shelf: one of each, in one batch (src/inventory/product-moves.ts).
	// Not a count, so never a count variance.
	"product_move_out",
	"product_move_in",
	// A merged product's stock moving onto the product it was merged into
	// (src/products/merge): neither sold nor lost.
	"merge",
]);

// Append-only. A trigger in the migrations rejects UPDATE and DELETE; fix
// mistakes with a compensating movement. Only src/inventory/ledger.ts writes here.
export const movements = pgTable(
	"movements",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		// Groups the lines of one operation, e.g. every line of an assembly.
		batchId: uuid().notNull(),
		productId: integer()
			.notNull()
			.references(() => products.id),
		locationId: integer()
			.notNull()
			.references(() => locations.id),
		delta: integer().notNull(),
		reason: movementReason().notNull(),
		// Order, PO, or transfer this came from.
		reference: text(),
		note: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// Every movement moves stock, except an opening balance of 0: that
		// records that the shelf was known to be empty, so a stock pull
		// (src/stock-push/pull.ts) doesn't take a channel's number over it.
		check(
			"movements_delta_nonzero",
			sql`${t.delta} <> 0 or ${t.reason} = 'opening_balance'`,
		),
		index("movements_product_location_idx").on(t.productId, t.locationId),
		index("movements_created_at_idx").on(t.createdAt),
		index("movements_batch_idx").on(t.batchId),
		index("movements_reference_idx").on(t.reference),
	],
);

// Running balance of movements per SKU and location, kept in step by
// src/inventory/ledger.ts in the same transaction. onHand may go negative:
// channels can sell stock we don't have, and the sale still has to be recorded.
export const stockLevels = pgTable(
	"stock_levels",
	{
		productId: integer()
			.notNull()
			.references(() => products.id),
		locationId: integer()
			.notNull()
			.references(() => locations.id),
		onHand: integer().notNull().default(0),
		// When someone last counted this shelf, even if the count matched and
		// nothing moved. Null means never.
		lastCountedAt: timestamp({ withTimezone: true }),
		// When someone asked for this shelf to be counted. It's on the cycle
		// count list until a count lands after it, so counting clears it and
		// undoing that count brings it back.
		countRequestedAt: timestamp({ withTimezone: true }),
	},
	(t) => [primaryKey({ columns: [t.productId, t.locationId] })],
);

// One row per count that changed stock, keyed by its movement batch. Undoing
// the batch puts previousCountedAt back on the shelf. A count that matched
// posts no movements, so there is nothing to undo and no row.
export const stockCounts = pgTable("stock_counts", {
	batchId: uuid().primaryKey(),
	productId: integer()
		.notNull()
		.references(() => products.id),
	locationId: integer()
		.notNull()
		.references(() => locations.id),
	// The same transaction time recordCount wrote to stock_levels.lastCountedAt.
	countedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	previousCountedAt: timestamp({ withTimezone: true }),
});

// Why a product's average cost or stock value changed. `set` is a cost
// entered by hand, or written straight to products.unit_cost (a trigger
// records those). `undo` reverses the entries of an undone ledger batch.
export const costEntryKind = pgEnum("cost_entry_kind", [
	"opening",
	"set",
	"receipt",
	"po_correction",
	"return",
	"kit_build",
	"kit_break",
	"undo",
	"merge",
]);

// Append-only history of every product's average cost (src/inventory/
// valuation.ts), so the cost behind any number can be traced. Every dollar of
// `value` lands on the shelf or, as soldValue, on goods already sold: value =
// change in shelf value + soldValue. products.unit_cost is avgAfter of the
// newest entry; a trigger adds a `set` entry for any write that skips this.
export const costEntries = pgTable(
	"cost_entries",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		// Deleting a product that never did anything takes its costs with it
		// (src/products/archive.ts); nothing else can delete an entry.
		productId: integer()
			.notNull()
			.references(() => products.id, { onDelete: "cascade" }),
		kind: costEntryKind().notNull(),
		// Single items in (+) or out (-) at this value; 0 for value alone.
		units: integer().notNull().default(0),
		// USD in (+) or out (-). Null when nobody knows it: the units came in
		// at the average, which was unknown too.
		value: numeric({ precision: 14, scale: 4, mode: "number" }),
		// Items on every shelf, Amazon's included, before this.
		heldBefore: integer().notNull(),
		avgBefore: numeric({ precision: 12, scale: 4, mode: "number" }),
		avgAfter: numeric({ precision: 12, scale: 4, mode: "number" }),
		// The part of value that belongs to units already sold, e.g. late
		// freight on a delivery half gone. Profit counts it when it's posted.
		soldValue: numeric({ precision: 14, scale: 4, mode: "number" })
			.notNull()
			.default(0),
		// The ledger batch it moved with, so undoing the batch reverses it.
		batchId: uuid(),
		purchaseOrderLineId: integer().references(() => purchaseOrderLines.id),
		note: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("cost_entries_product_idx").on(t.productId, t.id),
		index("cost_entries_batch_idx").on(t.batchId),
		index("cost_entries_po_line_idx").on(t.purchaseOrderLineId),
		index("cost_entries_created_idx").on(t.createdAt),
	],
);

// A list of stock to move from one of our locations to another, e.g. a
// refill of the retail store. A draft can change freely; sending it moves
// every line at once, as one ledger batch (batchId), so undoing it moves it
// all back and returns it to a draft. Rules live in
// src/inventory/transfers.ts.
export const transferStatus = pgEnum("transfer_status", ["draft", "sent"]);

export const transfers = pgTable(
	"transfers",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		fromLocationId: integer()
			.notNull()
			.references(() => locations.id),
		toLocationId: integer()
			.notNull()
			.references(() => locations.id),
		status: transferStatus().notNull().default("draft"),
		note: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		sentAt: timestamp({ withTimezone: true }),
		batchId: uuid().unique(),
	},
	(t) => [
		check(
			"transfers_two_places",
			sql`${t.fromLocationId} <> ${t.toLocationId}`,
		),
		// Sent means it moved stock, and only then.
		check(
			"transfers_sent_moved",
			sql`(${t.status} = 'sent') = (${t.batchId} is not null and ${t.sentAt} is not null)`,
		),
		index("transfers_status_idx").on(t.status, t.createdAt),
	],
);

export const transferLines = pgTable(
	"transfer_lines",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		transferId: integer()
			.notNull()
			.references(() => transfers.id, { onDelete: "cascade" }),
		productId: integer()
			.notNull()
			.references(() => products.id),
		quantity: integer().notNull(),
	},
	(t) => [
		unique("transfer_lines_one_per_product").on(t.transferId, t.productId),
		check("transfer_lines_quantity", sql`${t.quantity} > 0`),
	],
);

// How many of a product a location should hold, for refills: a transfer's
// suggestions top the location back up to this from the warehouse.
export const shelfTargets = pgTable(
	"shelf_targets",
	{
		productId: integer()
			.notNull()
			.references(() => products.id),
		locationId: integer()
			.notNull()
			.references(() => locations.id),
		target: integer().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.productId, t.locationId] }),
		check("shelf_targets_positive", sql`${t.target} > 0`),
	],
);

// Every shelf count, matched or not: what the system expected and what was
// on the shelf. stock_counts only holds counts that moved stock (to undo
// them); this keeps the clean ones too, so drift can be told from noise
// ("off 3 of the last 4 counts" rather than "off once"). batchId is the
// correcting movement batch, null when the count matched. Written only by
// recordCount in src/inventory/ledger.ts. Read through the count_history view,
// which also marks counts that were undone.
export const countLog = pgTable(
	"count_log",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		productId: integer()
			.notNull()
			.references(() => products.id),
		locationId: integer()
			.notNull()
			.references(() => locations.id),
		countedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		expected: integer().notNull(),
		counted: integer().notNull(),
		batchId: uuid().unique(),
	},
	(t) => [
		index("count_log_product_idx").on(t.productId, t.countedAt),
		// A batch is posted exactly when the count was off.
		check(
			"count_log_batch_when_off",
			sql`(${t.batchId} is null) = (${t.expected} = ${t.counted})`,
		),
	],
);

export const channel = pgEnum("channel", [
	"shopify",
	"amazon",
	"ebay",
	"tiktok",
]);

// One connected seller account on a channel. A second Shopify store or another
// Amazon marketplace is another row.
export const stores = pgTable(
	"stores",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		channel: channel().notNull(),
		// The channel's own ID for the account, which survives a rename:
		// Shopify's shop GID, or a fixed key where katasync connects only one
		// account. Null on rows from before it was kept, until a sync claims
		// them by name (ensureStore).
		accountId: text(),
		// What the channel calls it, kept current by every sync.
		name: text().notNull().unique(),
		// The store whose listings become products when no product has their
		// SKU yet. Other stores' listings only match. At most one.
		primary: boolean().notNull().default(false),
		// Orders placed at or after this time take stock from the ledger. Earlier
		// orders are kept for history only, because the opening balances already
		// reflect them. Null means this store's orders never move stock.
		stockFrom: timestamp({ withTimezone: true }),
		// Sync resumes from the newest order update seen so far.
		ordersSyncedThrough: timestamp({ withTimezone: true }),
		// Whether katasync sets this store's listing quantities
		// (src/stock-push). Off until the store is moved over from Sumtracker,
		// so the two never fight over the same listings.
		pushStock: boolean().notNull().default(false),
		// When the channel's own quantities were last read back.
		stockReadAt: timestamp({ withTimezone: true }),
		// The last push pass that reached the channel, and why the latest one
		// didn't, if it didn't.
		stockPushedAt: timestamp({ withTimezone: true }),
		stockPushError: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("stores_one_primary").on(t.primary).where(sql`${t.primary}`),
		uniqueIndex("stores_channel_account").on(t.channel, t.accountId),
	],
);

// TikTok orders a sync asked for by ID that TikTok's answer left out. Each
// pass asks for them again, whatever their update time, until TikTok answers
// or MISSING_HOLD_DAYS pass since the first miss (src/channels/tiktok-missing.ts).
export const tiktokMissingOrders = pgTable(
	"tiktok_missing_orders",
	{
		storeId: integer()
			.notNull()
			.references(() => stores.id),
		orderId: text().notNull(),
		firstMissedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.storeId, t.orderId] })],
);

// What stock push knows about one listing, from the channel's last read:
//   ready:      where to write its quantity, what the channel shows (null
//               when unknown), and the last write's error, if it failed.
//   unpushable: the channel lists it but katasync can't set it, and why.
//     byDesign: a standing fact about the listing, not something gone wrong
//     (src/stock-push/findings.ts).
//   unreported: the last read didn't list it at all.
// Null until a stock read has looked for it, so a new listing gets read
// right away instead of waiting out the read interval. `target` is the
// channel's own shape, checked by its adapter (src/stock-push/channels).
export type ListingStockPush =
	| {
			state: "ready";
			target: unknown;
			shows: number | null;
			error: string | null;
	  }
	| { state: "unpushable"; reason: string; byDesign?: true }
	| { state: "unreported" };

// `fba` listings are stocked and shipped by Amazon; we never push their quantity.
export const listingFulfillment = pgEnum("listing_fulfillment", [
	"merchant",
	"fba",
]);

// A sellable thing on a channel, mapped to the one product it sells. Many
// listings may sell the same product. A multi-pack is a bundle product, not a
// quantity here.
// Mapping rules live in src/channels/listings.ts.
export const listings = pgTable(
	"listings",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		storeId: integer()
			.notNull()
			.references(() => stores.id),
		// The ID stock and orders use on the channel:
		//   shopify: variant ID
		//   amazon:  seller SKU
		//   ebay:    inventory SKU
		//   tiktok:  SKU ID
		externalId: text().notNull(),
		// The seller SKU shown on the channel, used to suggest mappings.
		externalSku: text(),
		title: text().notNull(),
		fulfillment: listingFulfillment().notNull().default("merchant"),
		// What the channel files the listing under, for filtering products.
		// Shopify sets these per product, so every variant repeats them; other
		// channels leave them empty. Status is Shopify's ACTIVE, DRAFT, or
		// ARCHIVED.
		tags: text().array().notNull().default(sql`'{}'::text[]`),
		productType: text(),
		vendor: text(),
		status: text(),
		// What the channel shows for it, which refreshing a product from its
		// listing takes (src/products/refresh.ts): its photo, barcode, and
		// variant (e.g. "12 x 9 x 2"; null for a product without variants).
		// Kept only while detailsReported: channels that don't report them
		// (all but Shopify) leave these null and it false, which is not the
		// same as a listing with none.
		imageUrl: text(),
		barcode: text(),
		variantTitle: text(),
		detailsReported: boolean().notNull().default(false),
		// Null until someone maps it.
		productId: integer().references(() => products.id),
		stockPush: jsonb().$type<ListingStockPush>(),
		// When a full pass of the channel's listings first left it out: it's
		// gone from the channel. Cleared if it comes back. Set only by
		// markGoneListings in src/channels/listings.ts.
		goneAt: timestamp({ withTimezone: true }),
		// Set while the channel reports a SKU for this matched listing that
		// doesn't name its product: when that was seen, and the SKU it had
		// before (null when it had none). It keeps its product meanwhile and
		// nothing remaps it until someone decides (src/channels/sku-changes.ts).
		skuChangedAt: timestamp({ withTimezone: true }),
		skuChangedFrom: text(),
		updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("listings_store_external_id").on(t.storeId, t.externalId),
		index("listings_product_idx").on(t.productId),
		check(
			"listings_details_reported",
			sql`${t.detailsReported} or (${t.imageUrl} is null and ${t.barcode} is null and ${t.variantTitle} is null)`,
		),
		// Only a matched listing can drift from its product.
		check(
			"listings_sku_change_matched",
			sql`${t.skuChangedAt} is null or ${t.productId} is not null`,
		),
		check(
			"listings_sku_change_from_needs_at",
			sql`${t.skuChangedFrom} is null or ${t.skuChangedAt} is not null`,
		),
		// A SKU back to what it was is no change.
		check(
			"listings_sku_change_differs",
			sql`${t.skuChangedAt} is null or lower(nullif(btrim(${t.externalSku}), '')) is distinct from lower(nullif(btrim(${t.skuChangedFrom}), ''))`,
		),
		index("listings_sku_changed_idx")
			.on(t.skuChangedAt)
			.where(sql`${t.skuChangedAt} is not null`),
	],
);

// What src/channels/listing-checks.ts compares a matched listing on: its
// SKU against its product's, and its title against its product's name.
export const listingCheck = pgEnum("listing_check", ["sku", "title"]);

// Someone looked at a listing's flag and said it's right. Holds what the
// listing was then, so the flag comes back once its SKU, title or product
// changes. Gone with the listing. Who said so is in audit_events.
export const listingCheckReviews = pgTable(
	"listing_check_reviews",
	{
		listingId: integer()
			.notNull()
			.references(() => listings.id, { onDelete: "cascade" }),
		check: listingCheck().notNull(),
		productId: integer()
			.notNull()
			.references(() => products.id, { onDelete: "cascade" }),
		externalSku: text(),
		title: text().notNull(),
		reviewedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.listingId, t.check] })],
);

// sent: asked of the channel, no answer yet. One left sent means the answer
// was lost, so the channel may or may not have the new SKU.
export const listingSkuPushState = pgEnum("listing_sku_push_state", [
	"sent",
	"confirmed",
	"refused",
]);

// Every SKU change katasync made to a listing on its channel
// (src/channels/listing-sku-push.ts): the record of what was changed there, and
// how a sync seeing the new SKU knows katasync made it. Who asked is in
// audit_events. Kept by store and external ID, so it outlives the listing
// row.
export const listingSkuPushes = pgTable(
	"listing_sku_pushes",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		storeId: integer()
			.notNull()
			.references(() => stores.id),
		listingId: integer().references(() => listings.id, {
			onDelete: "set null",
		}),
		externalId: text().notNull(),
		fromSku: text(),
		toSku: text().notNull(),
		// The listing's external ID once the channel took it: the same, except
		// on eBay, where a listing is keyed by its SKU.
		toExternalId: text(),
		// eBay's item ID, which a new SKU doesn't change, written before eBay
		// is asked: eBay keys a listing by its SKU, so a change whose answer
		// was lost is found again by its item. Null on other channels.
		itemId: text(),
		// The product the listing sold when the change was asked: a sync sees
		// the new SKU as katasync's only while the listing still sells it.
		productId: integer().references(() => products.id, {
			onDelete: "set null",
		}),
		state: listingSkuPushState().notNull().default("sent"),
		// The channel's refusal.
		error: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		settledAt: timestamp({ withTimezone: true }),
		// When a sync first read the listing after the change. From then on
		// what the channel shows is the channel's own, so the change can't
		// pass for a later edit made there to the same SKU. A sent change is
		// settled by that read.
		observedAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		index("listing_sku_pushes_external_idx").on(t.storeId, t.externalId),
		check(
			"listing_sku_pushes_observed",
			sql`${t.observedAt} is null or ${t.state} <> 'sent'`,
		),
		check(
			"listing_sku_pushes_settled",
			sql`(${t.state} = 'sent') = (${t.settledAt} is null)`,
		),
		check(
			"listing_sku_pushes_refused",
			sql`(${t.state} = 'refused') = (${t.error} is not null)`,
		),
		check(
			"listing_sku_pushes_confirmed",
			sql`(${t.state} = 'confirmed') = (${t.toExternalId} is not null)`,
		),
	],
);

// Marketplaces (Amazon, eBay, TikTok, and TikTok orders Shopify relays)
// collect sales tax and pay it to the state themselves; on our own Shopify
// sales, online and in the store, we do.
export const taxRemitter = pgEnum("tax_remitter", ["marketplace", "seller"]);

// An order as the channel reports it. Money is in the store's currency.
export const orders = pgTable(
	"orders",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		storeId: integer()
			.notNull()
			.references(() => stores.id),
		externalId: text().notNull(),
		// What the channel shows people, e.g. "#5536".
		name: text().notNull(),
		// Where the sale happened when a store relays other channels, e.g. a
		// Shopify order placed on TikTok Shop or at the Point of Sale.
		salesChannel: text(),
		// The order's ID on the marketplace it was really placed on, when a store
		// relays it (TikTok's order ID on a Shopify order). Unique, so one sale
		// can't be saved twice from two sources; marketplace fees match on it.
		marketplaceOrderId: text().unique(),
		placedAt: timestamp({ withTimezone: true }).notNull(),
		cancelledAt: timestamp({ withTimezone: true }),
		// The channel's own wording, e.g. UNFULFILLED, PARTIALLY_FULFILLED.
		fulfillmentStatus: text().notNull(),
		// The marketplace ships it from its own stock (Amazon FBA); it never
		// takes ours.
		fulfilledByChannel: boolean().notNull().default(false),
		// A supplier ships it straight to the buyer (src/shipping/drop-ship.ts):
		// it never takes our stock, never gets a pin or a label, and waits on
		// To ship for the supplier's tracking. dropShipSentAt is when the
		// marketplace was told it shipped, with dropShipTracking (null when it
		// went without any). Only katasync sets these; a sync never does.
		dropShipAt: timestamp({ withTimezone: true }),
		dropShipSentAt: timestamp({ withTimezone: true }),
		dropShipCarrier: text(),
		dropShipTracking: text(),
		// Rung up at our retail store (Shopify POS): its stock comes off the
		// store's shelf rather than the warehouse's.
		soldInStore: boolean().notNull().default(false),
		// The buyer collects it at our store (Shopify local pickup): every
		// fulfillment order's delivery method is PICK_UP. It's never packed,
		// labeled or given a pin; it waits on To ship to be marked ready
		// (Shopify emails the buyer) and then picked up. From the channel on
		// every sync.
		pickup: boolean().notNull().default(false),
		// When katasync told Shopify it's ready for pickup. Only katasync sets
		// it; a sync clears it if the order stops being a pickup.
		readyForPickupAt: timestamp({ withTimezone: true }),
		// The Shopify fulfillment katasync made when it was picked up: what
		// Undo cancels, and the key its stock was taken under.
		pickupFulfillmentId: text(),
		financialStatus: text(),
		customerName: text(),
		// The buyer's account on the marketplace (TikTok's user_id). TikTok hides
		// the address from us, so it's how two orders are known to be one buyer's.
		buyerId: text(),
		shipAddress1: text(),
		shipAddress2: text(),
		shipCity: text(),
		shipRegion: text(),
		shipPostalCode: text(),
		shipCountry: text(),
		shipPhone: text(),
		// Someone said nothing is coming back (the buyer kept it, or it was
		// lost), so a refund's items are a cost at once and the order leaves
		// Returns. A return request opened after it still counts.
		noReturnAt: timestamp({ withTimezone: true }),
		// A short number (1 to 999) to find the order while packing. Only orders
		// still to ship have one, so pins are reused once an order ships.
		pin: smallint(),
		// When a sync last asked the marketplace again for what shipped,
		// because a line's count was unknown (src/channels/unknown-shipped.ts).
		// Set on every attempt, read or not, so orders that keep failing take
		// their turn behind the rest instead of holding the queue.
		shippedCheckedAt: timestamp({ withTimezone: true }),
		// The last time its invoice went to the printer. Print all skips
		// plain orders that have one (src/orders/to-ship.ts's printed);
		// ticking an order prints it again.
		invoicePrintedAt: timestamp({ withTimezone: true }),
		// Goes up whenever a sync changes what its invoice prints: its lines
		// or its buyer, address and totals; triggers keep it (drizzle/0183). A print is only recorded at the version the printed
		// invoice showed.
		pickingVersion: integer().notNull().default(0),
		total: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		shippingCharged: numeric({ precision: 12, scale: 2, mode: "number" })
			.notNull()
			.default(0),
		// Who pays the order's sales tax to the state; its amounts are in
		// order_taxes. Null until a sync has read the order's tax, which is not
		// the same as no tax: orders synced before tax was read have none yet
		// (scripts/backfill-tax.ts fills them in).
		taxRemittedBy: taxRemitter(),
		sourceUpdatedAt: timestamp({ withTimezone: true }).notNull(),
		syncedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("orders_store_external_id").on(t.storeId, t.externalId),
		index("orders_placed_at_idx").on(t.placedAt),
		index("orders_buyer_id_idx")
			.on(t.storeId, t.buyerId)
			.where(sql`${t.buyerId} is not null`),
		uniqueIndex("orders_pin_unique").on(t.pin).where(sql`${t.pin} is not null`),
		check("orders_pin_range", sql`${t.pin} between 1 and 999`),
		check(
			"orders_drop_ship_sent",
			sql`${t.dropShipSentAt} is null or ${t.dropShipAt} is not null`,
		),
		check(
			"orders_drop_ship_tracking",
			sql`(${t.dropShipTracking} is null or ${t.dropShipSentAt} is not null) and (${t.dropShipTracking} is null) = (${t.dropShipCarrier} is null)`,
		),
		check(
			"orders_drop_ship_no_pin",
			sql`${t.dropShipAt} is null or ${t.pin} is null`,
		),
		check(
			"orders_ready_is_pickup",
			sql`${t.readyForPickupAt} is null or ${t.pickup}`,
		),
		check(
			"orders_picked_up_is_pickup",
			sql`${t.pickupFulfillmentId} is null or ${t.pickup}`,
		),
	],
);

// Where to email an order's buyer from katasync (src/buyers/shopify-mail.ts).
// Shopify's own orders only: a relayed order's buyer is the marketplace's
// to talk to, so it never has one. Apart from orders so the query tool
// (katasync_mcp) can read orders but never buyers' addresses.
export const orderBuyerContacts = pgTable("order_buyer_contacts", {
	orderId: integer()
		.primaryKey()
		.references(() => orders.id),
	email: text().notNull(),
	updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// The packages the channel says an order went out in, labels bought there
// included (TikTok Shipping, Shopify's admin), read whole as the order is
// looked at (src/orders/channel-tracking.ts). readFor is the order's
// sourceUpdatedAt when read: the order changing since means reading again.
export type ChannelPackage = { carrier: string; number: string };

export const orderChannelTracking = pgTable("order_channel_tracking", {
	orderId: integer()
		.primaryKey()
		.references(() => orders.id),
	packages: jsonb().$type<ChannelPackage[]>().notNull(),
	readFor: timestamp({ withTimezone: true }).notNull(),
});

export const orderLines = pgTable(
	"order_lines",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer()
			.notNull()
			.references(() => orders.id),
		externalId: text().notNull(),
		// The listing's ID on the channel (Shopify: variant ID).
		listingExternalId: text(),
		// Null until the listing is mapped to a product.
		productId: integer().references(() => products.id),
		sku: text(),
		title: text().notNull(),
		quantity: integer().notNull(),
		// Units the marketplace says already went out, from its own admin
		// (Shopify, Seller Central, Seller Hub) or a katasync handoff. Null is
		// unknown, never none: a partly shipped order whose channel hasn't
		// said can't be packed. It can exceed quantity on a channel's quirk, so
		// readers clamp it (src/orders/remaining.ts) rather than a check
		// breaking the sync. Shown, and counted on To ship; what can be packed
		// comes from the marketplace live (src/shipping/live-open.ts).
		shippedQuantity: integer(),
		// Price per unit after every discount.
		unitPrice: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		// Cost per unit when the line first came in, so later cost changes don't
		// rewrite past profit. Null while any part has no cost: it takes the
		// first cost the product gets (src/inventory/valuation.ts), and is
		// unknown until then.
		unitCost: numeric({ precision: 12, scale: 4, mode: "number" }),
		// The stock movement this line made, if any. Set once, so re-syncing never
		// takes stock twice; a cancellation reverses exactly this batch.
		saleBatchId: uuid(),
	},
	(t) => [
		unique("order_lines_order_external_id").on(t.orderId, t.externalId),
		index("order_lines_product_idx").on(t.productId),
		index("order_lines_sale_batch_idx").on(t.saleBatchId),
		index("order_lines_unsettled_idx")
			.on(t.id)
			.where(sql`${t.saleBatchId} is null and ${t.productId} is not null`),
		check(
			"order_lines_shipped_quantity_nonnegative",
			sql`${t.shippedQuantity} >= 0`,
		),
	],
);

// Sales tax the buyer paid on an order, one row per jurisdiction or kind as
// the channel names it ("CA State Tax", "Sales tax on shipping"). Net of tax
// refunded where the channel says so. Replaced whole on every sync; an order
// with taxRemittedBy set and no rows had no tax.
export const orderTaxes = pgTable(
	"order_taxes",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer()
			.notNull()
			.references(() => orders.id, { onDelete: "cascade" }),
		jurisdiction: text().notNull(),
		// As a fraction, 0.0725 for 7.25%, when the channel gives one.
		rate: numeric({ precision: 8, scale: 6, mode: "number" }),
		amount: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	},
	(t) => [
		index("order_taxes_order_idx").on(t.orderId),
		check("order_taxes_amount_not_zero", sql`${t.amount} <> 0`),
		check(
			"order_taxes_jurisdiction_given",
			sql`btrim(${t.jurisdiction}) <> ''`,
		),
	],
);

// Units a customer sent back, received against the line they were sold on,
// in one of four ways:
//   restocked:    back on the shelf as what they were sold as
//   refurbished:  on the shelf as refurbProductId, a refurbished one-off
//   written off:  damaged, moving nothing
//   preCutover:   came back before katasync counted stock, so the count
//                 at cutover already has them; costs nothing, moves nothing.
//                 Only assumed, until the box is opened: checking one in
//                 (or benching it) takes it off, and the check-in keeps
//                 cutoverQuantity and cutoverAt so undoing it puts it back
//                 (src/orders/cutover.ts)
// The first two moved stock through the movement in batchId. Undoing a
// return reverses its batch and deletes the row. Rules live in
// src/orders/returns.ts.
export const orderReturns = pgTable(
	"order_returns",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		orderLineId: integer()
			.notNull()
			.references(() => orderLines.id),
		quantity: integer().notNull(),
		restocked: boolean().notNull(),
		refurbProductId: integer().references(() => products.id),
		preCutover: boolean().notNull().default(false),
		batchId: uuid(),
		// What whoever checked it in saw, for whoever decides the refund.
		note: text(),
		cutoverQuantity: integer(),
		cutoverAt: timestamp({ withTimezone: true }),
		// The bench job listed as this refurb, when it came off the bench
		// (repairs.id; no foreign key, as repairs is defined after this).
		benchId: integer(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check("order_returns_quantity_positive", sql`${t.quantity} > 0`),
		check(
			"order_returns_cutover_replaced",
			sql`(${t.cutoverQuantity} is null) = (${t.cutoverAt} is null)
				and (${t.cutoverQuantity} is null or (not ${t.preCutover}
					and ${t.cutoverQuantity} between 1 and ${t.quantity}))`,
		),
		check(
			"order_returns_note_given",
			sql`${t.note} is null or btrim(${t.note}) <> ''`,
		),
		check(
			"order_returns_pre_cutover_alone",
			sql`not (${t.preCutover} and (${t.restocked} or ${t.refurbProductId} is not null))`,
		),
		check(
			"order_returns_restocked_has_batch",
			sql`(${t.restocked} or ${t.refurbProductId} is not null) = (${t.batchId} is not null)`,
		),
		check(
			"order_returns_one_shelf",
			sql`not (${t.restocked} and ${t.refurbProductId} is not null)`,
		),
		index("order_returns_line_idx").on(t.orderLineId),
	],
);

// What to do about the buyer's money once their return is checked in
// (src/orders/refund-step.ts): refund it all, refund part, refuse, or
// something else first. katasync records it and the refund itself is made
// on the marketplace; a refund decision is done once the marketplace's
// charges show more refunded than refundedBefore, or someone says it's
// refunded (settledAt). The newest decision for an order is the one that
// counts, and only for what was checked in before it.
export const refundDecision = pgEnum("refund_decision", [
	"full",
	"partial",
	"none",
	"other",
]);

export const returnRefunds = pgTable(
	"return_refunds",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer()
			.notNull()
			.references(() => orders.id),
		decision: refundDecision().notNull(),
		// What to refund, for a partial refund only.
		amount: numeric({ precision: 12, scale: 2, mode: "number" }),
		// Why: what else needs doing, for other; optional for the rest.
		note: text(),
		// What the order's marketplace had refunded when it was decided.
		refundedBefore: numeric({
			precision: 12,
			scale: 2,
			mode: "number",
		}).notNull(),
		decidedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		// Said by hand to be refunded, or for other, resolved.
		settledAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		index("return_refunds_order_idx").on(t.orderId, t.decidedAt),
		check(
			"return_refunds_amount_for_partial",
			sql`(${t.decision} = 'partial') = (${t.amount} is not null) and (${t.amount} is null or ${t.amount} > 0)`,
		),
		check(
			"return_refunds_other_says_what",
			sql`${t.decision} <> 'other' or btrim(coalesce(${t.note}, '')) <> ''`,
		),
		check(
			"return_refunds_refused_unsettled",
			sql`${t.decision} <> 'none' or ${t.settledAt} is null`,
		),
	],
);

// Where a return a buyer opened on a marketplace stands. Delivered means
// the carrier says it reached us; it's still due until it's received here.
export const returnRequestStatus = pgEnum("return_request_status", [
	"requested",
	"processing",
	"unknown",
	"shipped",
	"delivered",
	"closed",
	"cancelled",
]);

// What a buyer asked for: their money back for an item they're sending
// back, or a refund with nothing coming back (TikTok's "missing items", a
// package they say never came). A refund waits on our answer while it's
// requested, and never ships, so it's never shipped or delivered.
export const returnRequestKind = pgEnum("return_request_kind", [
	"return",
	"refund",
]);

export const caseWaitingOn = pgEnum("case_waiting_on", [
	"us",
	"buyer",
	"marketplace",
	"nobody",
]);
export const caseEscalation = pgEnum("case_escalation", [
	"in_progress",
	"buyer_won",
	"seller_won",
	"closed",
]);

// A return a buyer opened on the marketplace the order was billed by, as it
// last reported it. What's due back is worked out from these and refunds in
// the order_returns_due view (drizzle/0082_returns_due_unmatched.sql).
export const returnRequests = pgTable(
	"return_requests",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer()
			.notNull()
			.references(() => orders.id),
		billedBy: channel().notNull(),
		externalId: text().notNull(),
		kind: returnRequestKind().notNull().default("return"),
		status: returnRequestStatus().notNull(),
		waitingOn: caseWaitingOn().notNull(),
		respondBy: timestamp({ withTimezone: true }),
		nextAction: text(),
		amount: numeric(),
		currency: text(),
		escalation: caseEscalation(),
		caseRef: text(),
		// The marketplace's own wording.
		rawStatus: text().notNull(),
		// Why, as the marketplace names it (a code or its words).
		reason: text(),
		// What the buyer wrote about it, when they wrote anything.
		note: text(),
		trackingNumber: text(),
		carrier: text(),
		requestedAt: timestamp({ withTimezone: true }).notNull(),
		// When the marketplace last changed it, as its search goes by, when
		// it says; otherwise when katasync last saw it change.
		sourceUpdatedAt: timestamp({ withTimezone: true }).notNull(),
		// sourceUpdatedAt is the marketplace's own version of it. A read
		// without one never replaces a saved one that has it.
		sourceVersioned: boolean().notNull().default(false),
		// Its history (the buyer's note and evidence) couldn't be read whole
		// (TikTok asks one request per return, and its photos one each); every
		// returns pass reads it again until it is.
		recordsUnread: boolean().notNull().default(false),
		// recordsUnread as the code before records names it, written with it
		// until that code is gone. Drop once no deploy reads it.
		noteUnread: boolean().notNull().default(false),
		// When a pass last asked for its unread records, so a batch that keeps
		// failing doesn't hold back the rest. Null until asked.
		recordsAskedAt: timestamp({ withTimezone: true }),
		syncedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		// When staff stopped following its package; null while it's followed.
		// Never set by a sync, so the marketplace can't undo it.
		unfollowedAt: timestamp({ withTimezone: true }),
		// What the marketplace's report adds (#/orders/return-evidence). Null
		// where it doesn't say; only Amazon's report has these so far.
		aToZClaim: boolean(),
		safetClaim: jsonb().$type<SafetClaim>(),
		resolution: text(),
		inPolicy: boolean(),
		returnType: text(),
		label: jsonb().$type<ReturnLabel>(),
		// When the carrier delivered it back to us.
		deliveredAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		unique("return_requests_billed_by_external_id").on(
			t.billedBy,
			t.externalId,
		),
		index("return_requests_order_idx").on(t.orderId),
		check(
			"return_requests_refund_never_ships",
			sql`${t.kind} = 'return' or ${t.status}::text in ('requested', 'processing', 'unknown', 'closed', 'cancelled')`,
		),
		check(
			"return_requests_resolved_owner",
			sql`(${t.waitingOn} = 'nobody') = (${t.status} in ('closed', 'cancelled'))`,
		),
		check(
			"return_requests_deadline_owner",
			sql`${t.respondBy} is null or ${t.waitingOn} = 'us'`,
		),
		check(
			"return_requests_money_pair",
			sql`(${t.amount} is null) = (${t.currency} is null)`,
		),
		check(
			"return_requests_safet_claim_has_id",
			sql`${t.safetClaim} is null or jsonb_typeof(${t.safetClaim}->'id') = 'string'`,
		),
		check(
			"return_requests_label_object",
			sql`${t.label} is null or jsonb_typeof(${t.label}) = 'object'`,
		),
	],
);

export const marketplaceCaseKind = pgEnum("marketplace_case_kind", [
	"inquiry",
	"cancellation",
	"dispute",
	"claim",
	"escalation",
]);
export const marketplaceCaseStatus = pgEnum("marketplace_case_status", [
	"open",
	"processing",
	"closed",
	"cancelled",
	"unknown",
]);
export const marketplaceCases = pgTable(
	"marketplace_cases",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		billedBy: channel().notNull(),
		kind: marketplaceCaseKind().notNull(),
		externalId: text().notNull(),
		orderId: integer().references(() => orders.id),
		orderExternalId: text(),
		relatedReturnRequestId: integer().references(() => returnRequests.id),
		rawStatus: text().notNull(),
		status: marketplaceCaseStatus().notNull(),
		waitingOn: caseWaitingOn().notNull(),
		respondBy: timestamp({ withTimezone: true }),
		nextAction: text(),
		amount: numeric(),
		currency: text(),
		escalation: caseEscalation(),
		caseRef: text(),
		actionUrl: text(),
		requestedAt: timestamp({ withTimezone: true }).notNull(),
		syncedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("marketplace_cases_channel_kind_external").on(
			t.billedBy,
			t.kind,
			t.externalId,
		),
		index("marketplace_cases_order_idx").on(t.orderId),
		check(
			"marketplace_cases_resolved_owner",
			sql`(${t.waitingOn} = 'nobody') = (${t.status} in ('closed', 'cancelled'))`,
		),
		check(
			"marketplace_cases_deadline_owner",
			sql`${t.respondBy} is null or ${t.waitingOn} = 'us'`,
		),
		check(
			"marketplace_cases_money_pair",
			sql`(${t.amount} is null) = (${t.currency} is null)`,
		),
	],
);

export const openCases = pgView("open_cases", {
	source: text().$type<"return" | "marketplace">().notNull(),
	id: integer().notNull(),
	orderId: integer(),
	billedBy: channel().notNull(),
	externalId: text().notNull(),
	caseRef: text(),
	kind: text()
		.$type<
			| (typeof returnRequestKind.enumValues)[number]
			| (typeof marketplaceCaseKind.enumValues)[number]
		>()
		.notNull(),
	status: text()
		.$type<
			| (typeof returnRequestStatus.enumValues)[number]
			| (typeof marketplaceCaseStatus.enumValues)[number]
		>()
		.notNull(),
	waitingOn: caseWaitingOn().notNull(),
	respondBy: timestamp({ withTimezone: true }),
	nextAction: text(),
	amount: numeric(),
	currency: text(),
	escalation: caseEscalation(),
}).existing();

// What a return request says is coming back. orderLineId is null when the
// marketplace's line couldn't be matched to one of ours.
export const returnRequestLines = pgTable(
	"return_request_lines",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		requestId: integer()
			.notNull()
			.references(() => returnRequests.id, { onDelete: "cascade" }),
		orderLineId: integer().references(() => orderLines.id),
		sku: text(),
		quantity: integer().notNull(),
		// This item's own reason and status, when the marketplace gives each
		// item one (Amazon); otherwise the request's stand for it.
		reason: text(),
		rawStatus: text(),
	},
	(t) => [
		check("return_request_lines_quantity_positive", sql`${t.quantity} > 0`),
		index("return_request_lines_request_idx").on(t.requestId),
	],
);

// A return's history as the marketplace keeps it (TikTok's return records):
// who did what when, in their words, with the photos and videos attached.
// Saved over by position each time it's read, in the marketplace's order.
export const returnRequestRecords = pgTable(
	"return_request_records",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		requestId: integer()
			.notNull()
			.references(() => returnRequests.id, { onDelete: "cascade" }),
		position: integer().notNull(),
		// BUYER, SELLER, OPERATOR, SYSTEM, as the marketplace names them.
		role: text(),
		event: text(),
		description: text(),
		reasonText: text(),
		note: text(),
		// Null when the marketplace didn't say.
		createdAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		unique("return_request_records_position").on(t.requestId, t.position),
	],
);

export const recordMediaKind = pgEnum("record_media_kind", ["image", "video"]);

// Whether katasync has the picture: kept (data holds it), unfetched (its
// download failed; the next read of the record tries again with a fresh
// link), gone (404, or three fresh links refused), refused (its link isn't
// on TikTok's media hosts, so it's never fetched), or none (a video
// without a cover: nothing to keep).
export const recordMediaCopy = pgEnum("record_media_copy", [
	"kept",
	"unfetched",
	"gone",
	"refused",
	"none",
]);

// A photo or video on a return's records. The marketplace's links are
// signed and may expire, so the picture is kept here: a photo itself, or a
// video's cover. A video stays a link; it's too big to keep. It belongs to
// the return, once per picture, so a later read that leaves it out (or
// drops its record) never loses a copy: it stays, on no record.
export const returnRequestMedia = pgTable(
	"return_request_media",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		requestId: integer()
			.notNull()
			.references(() => returnRequests.id, { onDelete: "cascade" }),
		// The record the last read showed it on, and where; null when that
		// read didn't show it.
		recordId: integer().references(() => returnRequestRecords.id, {
			onDelete: "set null",
		}),
		position: integer(),
		kind: recordMediaKind().notNull(),
		// As the marketplace last gave it, the photo or the video; null when
		// it isn't on TikTok's media hosts, so it's never opened from here.
		url: text(),
		// A video's cover picture, when it has one.
		coverUrl: text(),
		// The kept picture's link without its signature, the same each time
		// it's read, so a picture kept once isn't downloaded again.
		sourceKey: text().notNull(),
		width: integer(),
		height: integer(),
		durationMs: integer(),
		copy: recordMediaCopy().notNull(),
		// Downloads that failed, on fresh links, since it was last kept.
		failedFetches: integer().notNull().default(0),
		contentType: text(),
		data: bytea(),
	},
	(t) => [
		unique("return_request_media_source").on(t.requestId, t.sourceKey),
		unique("return_request_media_position").on(t.recordId, t.position),
		check(
			"return_request_media_placed",
			sql`(${t.recordId} is null) = (${t.position} is null)`,
		),
		check(
			"return_request_media_kept_has_data",
			sql`(${t.copy} = 'kept') = (${t.data} is not null and ${t.contentType} is not null)`,
		),
		check(
			"return_request_media_video_fields",
			sql`${t.kind} = 'video' or (${t.durationMs} is null and ${t.coverUrl} is null and ${t.copy} <> 'none')`,
		),
	],
);

// return_request_media without its links and bytes, for the query tool
// (drizzle/0156_tiktok_case_records_data.sql): the media table itself is secret.
export const returnRequestEvidence = pgView("return_request_evidence", {
	id: integer().notNull(),
	requestId: integer().notNull(),
	recordId: integer(),
	position: integer(),
	kind: recordMediaKind().notNull(),
	copy: recordMediaCopy().notNull(),
	width: integer(),
	height: integer(),
	durationMs: integer(),
}).existing();

// Where a cost report's label figures came from: the marketplace's own label
// section (authoritative, even when it says $0), a stand-in until it reports
// (fallback), or not recorded, for reports saved before this was kept and
// whose figures can't tell (unknown).
export const labelAuthority = pgEnum("label_authority", [
	"unknown",
	"fallback",
	"authoritative",
]);

// What a marketplace charged on one order: its latest statement, from its
// finance reports. billedBy is the marketplace that sent the bill, which isn't
// always the order's store: a TikTok order relayed through Shopify is billed
// by TikTok, matched on marketplaceOrderId.
//
// A label's cost belongs to whoever billed it, so no label counts twice:
//   - bought in katasync through Shippo: Shippo bills us, the cost is on
//     shipments, and no marketplace reports it.
//   - bought on a marketplace, in katasync (TikTok) or on its own site
//     (Shopify Shipping, eBay, Amazon Buy Shipping): a label charge here.
//     A TikTok shipment's own cost is only a stand-in until TikTok reports.
//
// No row means the marketplace hasn't reported yet, which is not the same as
// charging nothing: a report with no charges says nothing was charged.
// Refreshing replaces the whole report. Rules live in src/orders/charges.ts.
export const orderCostReports = pgTable(
	"order_cost_reports",
	{
		orderId: integer()
			.notNull()
			.references(() => orders.id),
		billedBy: channel().notNull(),
		// The marketplace says these numbers are final (TikTok's settlement).
		// Others never say so; they're taken as final once the order is old
		// enough to stop being rechecked.
		settled: boolean().notNull(),
		// The marketplace says the order needs no label: picked up, or sold
		// in person. Otherwise a shipped order with no label cost is missing
		// one.
		noLabel: boolean().notNull().default(false),
		// Its label figures are a stand-in, or still to come, until it catches
		// up (Shopify's timeline before its labels report has the order;
		// TikTok's estimate before settlement, which has no labels).
		labelsPending: boolean().notNull().default(false),
		// A fallback never replaces authoritative label figures, a $0 one
		// included (src/orders/charges.ts).
		labelAuthority: labelAuthority().notNull().default("unknown"),
		fetchedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.orderId, t.billedBy] })],
);

// When katasync last asked a marketplace about an order's charges, whatever
// came back, so the refresh can back off (src/orders/cost-refresh.ts). error
// is why the last ask failed, for Diagnostics; null when it worked, even if
// the marketplace had nothing yet. answeredAt is the last ask that worked, so
// a failed ask never passes for a refresh.
export const orderCostChecks = pgTable(
	"order_cost_checks",
	{
		orderId: integer()
			.notNull()
			.references(() => orders.id),
		billedBy: channel().notNull(),
		checkedAt: timestamp({ withTimezone: true }).notNull(),
		error: text(),
		answeredAt: timestamp({ withTimezone: true }),
	},
	(t) => [primaryKey({ columns: [t.orderId, t.billedBy] })],
);

// Where a marketplace's payout stands: sent to the bank, on its way
// (scheduled or in transit), or bounced back.
export const payoutStatus = pgEnum("payout_status", [
	"sent",
	"pending",
	"failed",
]);

// Money a marketplace sent to our bank: one deposit, as it shows on the
// statement. reference is the marketplace's ID for the transfer that the bank
// shows (Amazon's trace ID, eBay's bank reference), so a deposit can be ticked
// off against the statement. Refreshed from the marketplace; rules live in
// src/payouts/refresh.ts.
export const payouts = pgTable(
	"payouts",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		channel: channel().notNull(),
		externalId: text().notNull(),
		status: payoutStatus().notNull(),
		// When it was sent to the bank, or is due to be.
		depositedAt: timestamp({ withTimezone: true }).notNull(),
		// What reaches the bank; negative when the marketplace takes money back.
		amount: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		currency: text().notNull(),
		// Last digits of the bank account, as the marketplace shows them.
		bankTail: text(),
		reference: text(),
		fetchedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("payouts_channel_external_id").on(t.channel, t.externalId),
		index("payouts_deposited_at_idx").on(t.depositedAt),
	],
);

// When katasync last asked a marketplace for its payouts, and why that
// failed, if it did (a missing permission), for the Reports tab.
export const payoutChecks = pgTable("payout_checks", {
	channel: channel().primaryKey(),
	checkedAt: timestamp({ withTimezone: true }).notNull(),
	error: text(),
});

// Each marketplace's own figures for a month, as its statement or sales
// report shows them (src/reports/statements), read in the background since
// Amazon's month takes a minute to read. The last good read stays when a
// later one fails, with the failure beside it.
export const marketplaceStatements = pgTable(
	"marketplace_statements",
	{
		channel: channel().notNull(),
		// "2026-10".
		period: text().notNull(),
		statement: jsonb().$type<Statement>(),
		readAt: timestamp({ withTimezone: true }),
		error: text(),
		erroredAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		primaryKey({ columns: [t.channel, t.period] }),
		check(
			"marketplace_statements_read",
			sql`(${t.statement} is null) = (${t.readAt} is null)`,
		),
		check(
			"marketplace_statements_error",
			sql`(${t.error} is null) = (${t.erroredAt} is null)`,
		),
		check(
			"marketplace_statements_period",
			sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
		),
	],
);

export const chargeKind = pgEnum("charge_kind", [
	"fee",
	"label",
	// The carrier re-billing a label after the fact, for a size or weight
	// other than declared. Kept apart from "label" so what the box got wrong
	// never hides inside the label's price.
	"postage_adjustment",
	// Money given back to the buyer.
	"refund",
	// Anything else the marketplace adds or takes back, e.g. a reimbursement.
	"adjustment",
]);

// One line of a report. Positive is money we lose, negative is money back
// (a refunded fee, a reimbursement). Amounts are in the store's currency.
export const orderCharges = pgTable(
	"order_charges",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer().notNull(),
		billedBy: channel().notNull(),
		kind: chargeKind().notNull(),
		// The marketplace's own wording, e.g. "Referral fee".
		description: text().notNull(),
		amount: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	},
	(t) => [
		foreignKey({
			name: "order_charges_report_fk",
			columns: [t.orderId, t.billedBy],
			foreignColumns: [orderCostReports.orderId, orderCostReports.billedBy],
		}).onDelete("cascade"),
		index("order_charges_report_idx").on(t.orderId, t.billedBy),
		check("order_charges_amount_not_zero", sql`${t.amount} <> 0`),
		check(
			"order_charges_description_given",
			sql`btrim(${t.description}) <> ''`,
		),
	],
);

// One pass of one channel's order sync (scripts/sync.ts), for Diagnostics.
// finishedAt is null while it runs, or if the worker died mid-pass. error is
// why the whole pass failed; problems counts single orders that went wrong
// (see syncIssues). Rules live in src/diagnostics/runs.ts.
export const syncRuns = pgTable(
	"sync_runs",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		channel: channel().notNull(),
		startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		finishedAt: timestamp({ withTimezone: true }),
		orders: integer().notNull().default(0),
		problems: integer().notNull().default(0),
		error: text(),
	},
	(t) => [index("sync_runs_channel_started_idx").on(t.channel, t.startedAt)],
);

// What went wrong with one order in a run, e.g. "#5536" / "no product for
// KNIFE-5". Capped per run so a systemic failure can't flood the table; the
// run's problems count stays exact.
export const syncIssues = pgTable(
	"sync_issues",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		runId: integer()
			.notNull()
			.references(() => syncRuns.id, { onDelete: "cascade" }),
		// The order or SKU it's about, when there is one.
		reference: text(),
		message: text().notNull(),
	},
	(t) => [index("sync_issues_run_idx").on(t.runId)],
);

// A box we ship in. Quick ship finds it by name or size.
export const packages = pgTable(
	"packages",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		// Only when the size alone doesn't say which box (two the same size).
		name: text(),
		lengthMm: integer().notNull(),
		widthMm: integer().notNull(),
		heightMm: integer().notNull(),
		// The empty box, so a weight estimate can include it.
		weightGrams: integer().notNull().default(0),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [check("packages_name_not_blank", sql`${t.name} <> ''`)],
);

// One send to one address: the boxes that went out together, for every
// order packed into them. An order can go out in several over time, but has
// at most one live dispatch (a box not voided, or a purchase not settled)
// not yet handed off to its marketplace (drizzle/0182). What goes in each is
// what the marketplace says is still open (src/shipping/live-open.ts).
// contentsKey is everything in it, merged across orders;
// quick ship reuses the last dispatch with the same contents that sets the
// default.
// Rules live in src/shipping/dispatch.ts.
//
// contents says whether katasync knows what went in the box: packed ones
// have every order line's quantity in dispatch_lines and the number of boxes
// planned; unknown ones were bought before katasync kept that, so nothing
// may assume what they held. Neither changes once made (drizzle/0115).
// addressed ones are a single box sent to sentTo for no order at all (a
// personal package): no orders, no lines, no tracking handoff, no stock
// (drizzle/0178 keeps orders off them).
export const dispatches = pgTable(
	"dispatches",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		contentsKey: text().notNull(),
		contents: text({ enum: ["packed", "unknown", "addressed"] })
			.notNull()
			.default("unknown"),
		boxCount: integer(),
		// Who an addressed dispatch went to; null on every other.
		sentTo: jsonb().$type<SentTo>(),
		// When every planned box's label was bought. Null while buying, or
		// when a box failed part way: such a dispatch never sends tracking,
		// it can only be voided.
		boughtAt: timestamp({ withTimezone: true }),
		// Whether its boxes are the default for these contents next time.
		// False for a one-off box sent while an older default stands.
		setsDefault: boolean().notNull().default(true),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("dispatches_contents_idx").on(t.contentsKey, t.createdAt),
		check(
			"dispatches_contents_known",
			sql`${t.contents} in ('packed', 'unknown', 'addressed')`,
		),
		check(
			"dispatches_packed_box_count",
			sql`(${t.contents} in ('packed', 'addressed')) = (${t.boxCount} is not null and ${t.boxCount} > 0)`,
		),
		check(
			"dispatches_addressed_sent_to",
			sql`(${t.contents} = 'addressed') = (${t.sentTo} is not null)`,
		),
		check(
			"dispatches_addressed_one_box",
			sql`${t.contents} <> 'addressed' or ${t.boxCount} = 1`,
		),
	],
);

// A package's recipient and address, US only.
export type SentTo = {
	name: string;
	street1: string;
	street2: string | null;
	city: string;
	state: string;
	zip: string;
};

// A line whose packed quantity no longer matches what the channel has open:
// open is what's there now (0 when the line is gone or shipped elsewhere).
export type ContentsDrift = {
	line: string;
	title: string;
	packed: number;
	open: number;
}[];

// Why a handoff is held rather than sent: the order changed after packing,
// the dispatch was bought before contents were kept (so nothing can be
// checked), or the marketplace's contents can't be matched to the box.
export type HandoffHold =
	| { kind: "drift"; drift: ContentsDrift }
	| { kind: "unknownContents" }
	| { kind: "unmappable"; why: string };

// The orders in a dispatch, and handing its tracking to each one's
// marketplace. Sent: when it got there, and the marketplace's id for that
// fulfillment (Shopify needs it to cancel on void). Not sent: why, shown with
// a retry. Kept per order because a combined box can reach one marketplace
// and be refused by another.
//
// A refused send is tried again on its own (src/shipping/retry.ts) for ten
// minutes from the first refusal: channelRetryAt is when the next try is due,
// and null once it's sent or katasync has stopped trying. A run trying it
// leases it first: channelRetryLease is that run's token and channelRetryAt
// the lease's end, so a run that dies mid-try leaves it due again. Recording
// an outcome (sent, refused, held) clears the token.
export const dispatchOrders = pgTable(
	"dispatch_orders",
	{
		dispatchId: integer()
			.notNull()
			.references(() => dispatches.id),
		orderId: integer()
			.notNull()
			.references(() => orders.id),
		channelSentAt: timestamp({ withTimezone: true }),
		channelFulfillmentId: text(),
		channelError: text(),
		channelFirstFailedAt: timestamp({ withTimezone: true }),
		channelAttempts: integer().notNull().default(0),
		channelRetryAt: timestamp({ withTimezone: true }),
		channelRetryLease: uuid(),
		// Held instead of sent, and why. Never retried on its own; checking
		// again sends it once the marketplace matches the box, or the
		// dispatch is voided.
		handoffHold: jsonb().$type<HandoffHold>(),
		// When voiding finished for this order: tracking taken back off its
		// marketplace where possible, and the order back on To ship. Null on a
		// voided dispatch means voiding again resumes this order.
		reversedAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		primaryKey({ columns: [t.dispatchId, t.orderId] }),
		index("dispatch_orders_order_idx").on(t.orderId),
		index("dispatch_orders_retry_idx").on(t.channelRetryAt),
		check(
			"dispatch_orders_hold_unsent",
			sql`${t.handoffHold} is null or (${t.channelSentAt} is null and ${t.channelRetryAt} is null)`,
		),
	],
);

// What a packed dispatch holds: each order line's units packed in it (all
// that was left of the line, or fewer staff chose to send now), its SKU as
// the channel named it, and the product it was mapped to then. Rows not yet
// handed off never hold more of a line than was sold, and every order in
// the dispatch has a row (drizzle/0182). Written with the dispatch and never changed
// (drizzle/0115), so it stays the evidence of what went out whatever happens to the order
// afterwards. Only the dispatch membership is a foreign key: the line id and
// product id are values as they were, so later changes to the order's lines
// or products can neither rewrite nor block this history.
export const dispatchLines = pgTable(
	"dispatch_lines",
	{
		dispatchId: integer().notNull(),
		orderId: integer().notNull(),
		lineExternalId: text().notNull(),
		orderLineId: integer(),
		productId: integer(),
		sku: text(),
		title: text().notNull(),
		quantity: integer().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.dispatchId, t.orderId, t.lineExternalId] }),
		foreignKey({
			name: "dispatch_lines_member_fk",
			columns: [t.dispatchId, t.orderId],
			foreignColumns: [dispatchOrders.dispatchId, dispatchOrders.orderId],
		}),
		index("dispatch_lines_order_line_idx").on(t.orderId, t.lineExternalId),
		check("dispatch_lines_quantity_positive", sql`${t.quantity} > 0`),
	],
);

// One box's label, in a dispatch. Also what quick ship learns from: the
// weight the same items shipped at, and which service gets picked for a box.
export const shipments = pgTable(
	"shipments",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		dispatchId: integer()
			.notNull()
			.references(() => dispatches.id),
		packageId: integer().references(() => packages.id),
		lengthMm: integer().notNull(),
		widthMm: integer().notNull(),
		heightMm: integer().notNull(),
		weightGrams: integer().notNull(),
		// Aerosols inside: its PDF gets the Limited Quantity mark as a second
		// page (see hazmat.ts).
		hazmat: boolean().notNull().default(false),
		// "shippo" for now; Amazon and TikTok labels come later.
		provider: text().notNull(),
		carrier: text().notNull(),
		carrierToken: text(),
		// The provider's service code, e.g. Shippo's "usps_ground_advantage".
		service: text().notNull(),
		serviceName: text().notNull(),
		cost: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		insuredAmount: numeric({ precision: 12, scale: 2, mode: "number" }),
		// The label asks for a signature on delivery.
		signature: boolean().notNull().default(false),
		trackingNumber: text(),
		trackingUrl: text(),
		// The provider's own link to the label. TikTok's expire in a day, so
		// TikTok labels have none and are fetched by package ID.
		labelUrl: text(),
		// The label PDF itself, saved when bought (or on first print), so a
		// reprint never depends on the provider. Served at /labels/<id>.
		labelPdf: bytea(),
		externalId: text().notNull().unique(),
		// Bought with a test key: a sample label that can't actually ship.
		test: boolean().notNull(),
		storefrontTrackingError: text(),
		// Voiding asks the provider for the postage back. Refunds can take
		// days (USPS); refundStatus is the provider's word on it.
		voidedAt: timestamp({ withTimezone: true }),
		refundStatus: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index("shipments_dispatch_idx").on(t.dispatchId)],
);

// A box quick ship packed and weighed, then handed to a marketplace's own
// label form (Amazon's Buy Shipping) instead of buying here. The label is
// bought there, so no dispatch records the box; this does, so these
// contents start from it next time as they would from a bought box. Quick
// ship takes whichever is newer: this or the last dispatch that sets the
// default (src/shipping/quick-ship.ts, lastBoxes).
export const handedBoxes = pgTable(
	"handed_boxes",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		contentsKey: text().notNull(),
		// A saved box deleted since leaves only its size: nothing was bought
		// in it, so it's no reason to keep the box.
		packageId: integer().references(() => packages.id, {
			onDelete: "set null",
		}),
		lengthMm: integer().notNull(),
		widthMm: integer().notNull(),
		heightMm: integer().notNull(),
		weightGrams: integer().notNull(),
		hazmat: boolean().notNull(),
		// As on dispatches: false for a one-off box while an older default stands.
		setsDefault: boolean().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("handed_boxes_contents_idx").on(t.contentsKey, t.createdAt),
		check(
			"handed_boxes_positive",
			sql`${t.lengthMm} > 0 and ${t.widthMm} > 0 and ${t.heightMm} > 0 and ${t.weightGrams} > 0`,
		),
	],
);

// A box's shipment row as known before its label is paid for: everything
// but what the provider answers with.
export type PreparedBox = Omit<
	typeof shipments.$inferInsert,
	| "id"
	| "trackingNumber"
	| "trackingUrl"
	| "labelUrl"
	| "labelPdf"
	| "externalId"
	| "storefrontTrackingError"
	| "voidedAt"
	| "refundStatus"
	| "createdAt"
>;

// One paid label purchase, saved before the provider is asked, so a lost
// answer can never let the same box be bought twice. pending: being asked
// now. succeeded: bought, its label in shipmentId. failed: the provider said
// no to this very attempt; nothing was charged. unknown: no clear answer,
// so it may have been charged; the orders can't get a new label until the
// provider shows this attempt bought or refused (lastLookup is what the
// latest check found; finding nothing proves nothing). succeeded and failed are final; the
// transitions are enforced in drizzle/0115. Rules in
// src/shipping/label-attempts.ts.
export const labelAttempts = pgTable(
	"label_attempts",
	{
		id: uuid().primaryKey(),
		dispatchId: integer()
			.notNull()
			.references(() => dispatches.id),
		boxIndex: integer().notNull(),
		provider: text({ enum: ["shippo", "tiktok"] }).notNull(),
		// Shippo's rate, or TikTok's service, the purchase was for.
		rateId: text().notNull(),
		// TikTok's unit line items the package is for, checked against the
		// box before buying; a package found later must cover exactly these.
		unitIds: text().array(),
		box: jsonb().$type<PreparedBox>().notNull(),
		state: text({ enum: ["pending", "succeeded", "failed", "unknown"] })
			.notNull()
			.default("pending"),
		shipmentId: integer()
			.unique()
			.references(() => shipments.id),
		error: text(),
		lastLookup: text({ enum: ["none", "pending"] }),
		checkedAt: timestamp({ withTimezone: true }),
		settledAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("label_attempts_box").on(t.dispatchId, t.boxIndex),
		index("label_attempts_open_idx")
			.on(t.dispatchId)
			.where(sql`${t.state} in ('pending', 'unknown')`),
		check(
			"label_attempts_state_known",
			sql`${t.state} in ('pending', 'succeeded', 'failed', 'unknown')`,
		),
		check(
			"label_attempts_provider_known",
			sql`${t.provider} in ('shippo', 'tiktok')`,
		),
		check(
			"label_attempts_shipment_iff_succeeded",
			sql`(${t.state} = 'succeeded') = (${t.shipmentId} is not null)`,
		),
		check(
			"label_attempts_settled_iff_final",
			sql`(${t.state} in ('succeeded', 'failed')) = (${t.settledAt} is not null)`,
		),
		check(
			"label_attempts_failed_says_why",
			sql`${t.state} <> 'failed' or ${t.error} is not null`,
		),
		check(
			"label_attempts_lookup_when_unknown",
			sql`${t.lastLookup} is null or (${t.state} in ('unknown', 'failed') and ${t.checkedAt} is not null)`,
		),
		check("label_attempts_box_index", sql`${t.boxIndex} >= 0`),
		check(
			"label_attempts_tiktok_units",
			sql`(${t.provider} = 'tiktok') = (${t.unitIds} is not null and cardinality(${t.unitIds}) > 0)`,
		),
	],
);

// What a label's provider billed on it after purchase: the carrier re-billing
// for a size or weight other than declared, a surcharge, or a credit back
// (negative). One row per line of the provider's invoice, so importing again
// changes nothing. Shippo's come from its invoice report
// (src/shipping/shippo-adjustments.ts); order_profit shares each label's
// across its orders, like the label.
export const shipmentAdjustments = pgTable(
	"shipment_adjustments",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		shipmentId: integer()
			.notNull()
			.references(() => shipments.id),
		// The provider's own ID for the line, e.g. Shippo's invoice item.
		externalId: text().notNull().unique(),
		// The provider's word for it, e.g. "LABEL_PAYMENT_ADJUSTMENT".
		type: text().notNull(),
		description: text().notNull(),
		// Positive is money we lose.
		amount: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		postedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		index("shipment_adjustments_shipment_idx").on(t.shipmentId),
		check("shipment_adjustments_amount_not_zero", sql`${t.amount} <> 0`),
	],
);

// What a supplier's spend tiers count: the year starting on the first of
// its tierYearStartMonth (1 is a calendar year), or the last 12 months.
export const supplierTierPeriod = pgEnum("supplier_tier_period", [
	"year",
	"rolling",
]);

// A company we buy from. `code` is the short name Sumtracker used, e.g. "CANAM".
export const suppliers = pgTable(
	"suppliers",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		code: text().notNull().unique(),
		name: text().notNull(),
		phone: text(),
		address1: text(),
		address2: text(),
		city: text(),
		region: text(),
		postalCode: text(),
		country: text(),
		paymentTerms: text(),
		// For us only, e.g. "Free shipping over $1500".
		notes: text(),
		// Printed on every PO sent to them.
		poNotes: text(),
		// Days from sending a PO to it arriving. Stock is reordered early enough to
		// last that long.
		leadTimeDays: integer().notNull().default(14),
		// Days of sales each PO should cover once it arrives. Longer means bigger,
		// rarer orders.
		coverDays: integer().notNull().default(30),
		// Spend threshold: a suggested PO counts as ready once its total reaches
		// this, e.g. their free-shipping minimum. Under it, it still shows once
		// waiting would lose profit. 0 means ready as soon as anything needs
		// ordering.
		minimumOrder: numeric({ precision: 12, scale: 2, mode: "number" })
			.notNull()
			.default(0),
		// The period its spend tiers (supplierSpendTiers) are reached in. A
		// year has a first month; rolling has none. Rules live in
		// src/purchasing/tier-spend.ts.
		tierPeriod: supplierTierPeriod().notNull().default("year"),
		tierYearStartMonth: smallint().default(1),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			"suppliers_tier_year_start",
			sql`case ${t.tierPeriod} when 'year' then ${t.tierYearStartMonth} between 1 and 12 else ${t.tierYearStartMonth} is null end`,
		),
	],
);

// A supplier's spend thresholds, e.g. Gold at $80,000 a year: what its
// dealer program gives for buying that much in its tier period. Rules live
// in src/purchasing/tier-spend.ts.
export const supplierSpendTiers = pgTable(
	"supplier_spend_tiers",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id, { onDelete: "cascade" }),
		name: text().notNull(),
		// USD to spend in the period.
		amount: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	},
	(t) => [
		uniqueIndex("supplier_spend_tiers_name").on(
			t.supplierId,
			sql`lower(${t.name})`,
		),
		unique("supplier_spend_tiers_amount").on(t.supplierId, t.amount),
		check("supplier_spend_tiers_name_not_blank", sql`btrim(${t.name}) <> ''`),
		check("supplier_spend_tiers_amount_positive", sql`${t.amount} > 0`),
	],
);

// Who a supplier's emails go to. Every PO and damage report goes to all of
// them in one message. Rules live in src/purchasing/contacts.ts.
export const supplierContacts = pgTable(
	"supplier_contacts",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id, { onDelete: "cascade" }),
		// Greeted by name when set: "Hi Ann,".
		name: text(),
		email: text().notNull(),
		// Order in the supplier form; the first prints on the PO.
		position: integer().notNull(),
	},
	(t) => [
		uniqueIndex("supplier_contacts_email").on(
			t.supplierId,
			sql`lower(${t.email})`,
		),
		check(
			"supplier_contacts_email_shape",
			sql`${t.email} ~ '^[^@\\s]+@[^@\\s]+$'`,
		),
	],
);

// What suppliers sell in, e.g. CASE. Edited in Settings; renames carry over to
// every product that uses the unit. EACH is one of the product itself, always
// exists, and can't be renamed or removed. Rules live in src/purchasing/units.ts.
export const purchaseUnits = pgTable("purchase_units", {
	name: text().primaryKey(),
	createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// A line of products sold together, e.g. "Columbia". A product is in one
// catalog at most; suppliers carry whole catalogs (supplierCatalogs).
// Names are one catalog whatever their case, so "Blades" and "blades" can't
// both be made, however close together.
export const catalogs = pgTable(
	"catalogs",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		// Its exact-case unique stays beside catalogs_name_lower, since code
		// still serving during a deploy inserts against it.
		name: text().notNull().unique(),
		// What's in it, in words a search would use, e.g. "Taping tools, banjos".
		description: text(),
		// Shown beside its name wherever it's picked or listed. Old photos stay,
		// so swapping or removing one can be undone.
		photoId: integer().references(() => catalogPhotos.id, {
			onDelete: "set null",
		}),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [uniqueIndex("catalogs_name_lower").on(sql`lower(${t.name})`)],
);

// Catalog photos, as uploaded and shrunk: JPEG, PNG, or WebP, checked by
// their bytes. Never change, so browsers keep them.
export const catalogPhotos = pgTable(
	"catalog_photos",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		contentType: text().notNull(),
		data: bytea().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			"catalog_photos_type",
			sql`${t.contentType} in ('image/jpeg', 'image/png', 'image/webp')`,
		),
		check(
			"catalog_photos_size",
			sql`octet_length(${t.data}) between 1 and 2000000`,
		),
	],
);

// Product photos uploaded here, as uploaded and shrunk: JPEG, PNG, or
// WebP, checked by their bytes. A product shows one by its imageUrl
// (/products/photo/<id>). Never change, so browsers keep them, and old ones
// stay, so undo can put one back.
export const productPhotos = pgTable(
	"product_photos",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		contentType: text().notNull(),
		data: bytea().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			"product_photos_type",
			sql`${t.contentType} in ('image/jpeg', 'image/png', 'image/webp')`,
		),
		check(
			"product_photos_size",
			sql`octet_length(${t.data}) between 1 and 2000000`,
		),
	],
);

// Which catalogs a supplier sells. A supplier sells every product in a
// catalog it carries, at the terms in productSuppliers.
export const supplierCatalogs = pgTable(
	"supplier_catalogs",
	{
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id, { onDelete: "cascade" }),
		catalogId: integer()
			.notNull()
			.references(() => catalogs.id, { onDelete: "cascade" }),
	},
	(t) => [
		primaryKey({ columns: [t.supplierId, t.catalogId] }),
		index("supplier_catalogs_catalog_idx").on(t.catalogId),
	],
);

// A supplier's terms for one product: their part number, unit, and price.
// Only counts while the supplier carries the product's catalog; a row for one
// it doesn't is kept for if it does again. Read offers through supplierOffers,
// which applies that rule. Bundles have no stock to buy;
// src/purchasing/suppliers.ts refuses them.
export const productSuppliers = pgTable(
	"product_suppliers",
	{
		productId: integer()
			.notNull()
			.references(() => products.id),
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id),
		// The supplier's own part number, printed on POs next to ours.
		supplierSku: text(),
		// What they sell it in, and how many of the product one holds: a CASE of
		// 30. POs are ordered and received in this unit; stock counts the product.
		unit: text()
			.notNull()
			.default("EACH")
			.references(() => purchaseUnits.name, { onUpdate: "cascade" }),
		packSize: integer().notNull().default(1),
		// How many the supplier says one unit holds, printed on POs: the 5 in
		// their "PACK of 5". Usually packSize, but differs when what they count
		// isn't what we stock, e.g. their PACK of 5 is one of our product. Only
		// ever printed; packSize does all the math.
		supplierCount: integer().notNull(),
		// What the supplier charges per unit above, USD. Starts each PO line;
		// receiving updates it to the last price paid.
		cost: numeric({ precision: 12, scale: 4, mode: "number" }),
		// Fewest units above they'll sell, e.g. 2 cases.
		minimumQuantity: integer().notNull().default(1),
	},
	(t) => [
		primaryKey({ columns: [t.productId, t.supplierId] }),
		index("product_suppliers_supplier_idx").on(t.supplierId),
		check("product_suppliers_minimum_positive", sql`${t.minimumQuantity} > 0`),
		check("product_suppliers_pack_size_positive", sql`${t.packSize} > 0`),
		check(
			"product_suppliers_supplier_count_positive",
			sql`${t.supplierCount} > 0`,
		),
		check(
			"product_suppliers_each_is_one",
			sql`${t.unit} <> 'EACH' or (${t.packSize} = 1 and ${t.supplierCount} = 1)`,
		),
		// What a bulk price's pack size points at (productBulkPrices).
		unique("product_suppliers_pack").on(t.productId, t.supplierId, t.packSize),
	],
);

// A supplier's bulk prices for one product: ordering minQuantity or more of
// its unit costs `cost` per unit instead. Each is pinned to the pack size it
// was priced in, so changing the pack size can't leave one priced per the
// old size: setPurchaseUnit converts them in the same transaction, and the
// key refuses anything that doesn't. Draft lines follow them as their
// quantity changes (the purchase_order_lines_bulk_price trigger, 0150).
// Rules live in src/purchasing/bulk.ts.
export const productBulkPrices = pgTable(
	"product_bulk_prices",
	{
		productId: integer().notNull(),
		supplierId: integer().notNull(),
		packSize: integer().notNull(),
		minQuantity: integer().notNull(),
		cost: numeric({ precision: 12, scale: 4, mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.productId, t.supplierId, t.minQuantity] }),
		foreignKey({
			name: "product_bulk_prices_terms_fk",
			columns: [t.productId, t.supplierId, t.packSize],
			foreignColumns: [
				productSuppliers.productId,
				productSuppliers.supplierId,
				productSuppliers.packSize,
			],
		}).onDelete("cascade"),
		// 1 or fewer is every order: that's the price itself.
		check("product_bulk_prices_min_above_one", sql`${t.minQuantity} > 1`),
		check("product_bulk_prices_cost_not_negative", sql`${t.cost} >= 0`),
	],
);

// Products a supplier doesn't have, though it carries their catalog: it
// sells the rest of the catalog but not these. supplierOffers leaves them
// out, so reorder never buys them there. Their terms in productSuppliers are
// kept, so having one again brings them back.
export const supplierUnavailable = pgTable(
	"supplier_unavailable",
	{
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id, { onDelete: "cascade" }),
		productId: integer()
			.notNull()
			.references(() => products.id, { onDelete: "cascade" }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.supplierId, t.productId] }),
		index("supplier_unavailable_product_idx").on(t.productId),
	],
);

// A supplier price list applied to its terms (productSuppliers) in one go:
// which list it was (tier, e.g. "Dealer"), and when it was undone. Its
// changes say what each product's terms were before and after, so it can be
// undone as one, and show which list a product's price came from. Rules
// live in src/purchasing/price-lists.ts.
export const priceListImports = pgTable(
	"price_list_imports",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id, { onDelete: "cascade" }),
		tier: text(),
		// Where the list came from, e.g. its file name.
		source: text(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		undoneAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		index("price_list_imports_supplier_idx").on(t.supplierId),
		check(
			"price_list_imports_tier_not_blank",
			sql`${t.tier} is null or btrim(${t.tier}) <> ''`,
		),
		check(
			"price_list_imports_source_not_blank",
			sql`${t.source} is null or btrim(${t.source}) <> ''`,
		),
	],
);

// One product's terms an import changed: its part number, price per
// purchase unit, or both, as they were and as the list set them.
export const priceListChanges = pgTable(
	"price_list_changes",
	{
		importId: integer()
			.notNull()
			.references(() => priceListImports.id, { onDelete: "cascade" }),
		productId: integer()
			.notNull()
			.references(() => products.id),
		supplierSkuBefore: text(),
		supplierSkuAfter: text(),
		costBefore: numeric({ precision: 12, scale: 4, mode: "number" }),
		costAfter: numeric({ precision: 12, scale: 4, mode: "number" }),
	},
	(t) => [
		primaryKey({ columns: [t.importId, t.productId] }),
		index("price_list_changes_product_idx").on(t.productId),
		check(
			"price_list_changes_something",
			sql`${t.supplierSkuBefore} is distinct from ${t.supplierSkuAfter} or ${t.costBefore} is distinct from ${t.costAfter}`,
		),
	],
);

// A draft line an import moved to the new price, at the price it had and
// the one it was given, so undoing the import moves back only these, and
// only while each is still at that price.
export const priceListDraftLines = pgTable(
	"price_list_draft_lines",
	{
		importId: integer()
			.notNull()
			.references(() => priceListImports.id, { onDelete: "cascade" }),
		// Taken off the draft, it has nothing to move back.
		lineId: integer()
			.notNull()
			.references((): AnyPgColumn => purchaseOrderLines.id, {
				onDelete: "cascade",
			}),
		costBefore: numeric({ precision: 12, scale: 4, mode: "number" }),
		costAfter: numeric({ precision: 12, scale: 4, mode: "number" }),
	},
	(t) => [
		primaryKey({ columns: [t.importId, t.lineId] }),
		index("price_list_draft_lines_line_idx").on(t.lineId),
		check(
			"price_list_draft_lines_moved",
			sql`${t.costBefore} is distinct from ${t.costAfter}`,
		),
	],
);

// suggested: today's reorder suggestion, opened to look at. It follows the
// suggestion until its first change makes it a draft.
// draft: still being edited; not on order yet.
// sent: emailed to the supplier. Stays sent while partly received.
// closed: everything arrived, or we stopped waiting for the rest.
// cancelled: never sent, or sent and called off before anything arrived.
export const purchaseOrderStatus = pgEnum("purchase_order_status", [
	"suggested",
	"draft",
	"sent",
	"closed",
	"cancelled",
]);

// Shown as "PO 1001". Rules live in src/purchasing/orders.ts.
export const purchaseOrders = pgTable(
	"purchase_orders",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity({ startWith: 1001 }),
		supplierId: integer()
			.notNull()
			.references(() => suppliers.id),
		status: purchaseOrderStatus().notNull().default("draft"),
		// Where it's delivered and received into.
		locationId: integer()
			.notNull()
			.references(() => locations.id),
		// Printed on this PO, under the supplier's standing PO notes.
		notes: text(),
		// What this PO's suggestions are worked out with, set in its
		// Reorder dialog (src/purchasing/orders/suggestions.ts). Days of
		// sales to cover; null follows the supplier's coverDays.
		coverDays: integer(),
		// Also suggest what this supplier sells but another sells for less.
		includePricier: boolean().notNull().default(false),
		sentAt: timestamp({ withTimezone: true }),
		// Who it was emailed to, kept as sent though the supplier's contacts
		// change. Null when ordered another way.
		sentTo: text().array(),
		// When we expect it: sent date plus the supplier's lead time.
		expectedAt: timestamp({ withTimezone: true }),
		closedAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_orders_supplier_idx").on(t.supplierId),
		// One draft per supplier, so suggestions have one place to go. A
		// suggested PO holds the same place. Written as the statuses it isn't,
		// since the migration adding "suggested" can't name it yet.
		uniqueIndex("purchase_orders_one_draft")
			.on(t.supplierId)
			.where(sql`${t.status} not in ('sent', 'closed', 'cancelled')`),
		// Lets a supplier invoice point at a PO and its supplier together, so
		// an invoice can't name one supplier and a PO from another.
		unique("purchase_orders_id_supplier").on(t.id, t.supplierId),
		check(
			"purchase_orders_sent_to_someone",
			sql`${t.sentTo} is null or cardinality(${t.sentTo}) > 0`,
		),
		check(
			"purchase_orders_cover_days_range",
			sql`${t.coverDays} between 1 and 365`,
		),
	],
);

// Catalogs a PO's suggestions leave out. Kept as what's left out, so a
// catalog the supplier takes on later is in by default.
export const purchaseOrderExcludedCatalogs = pgTable(
	"purchase_order_excluded_catalogs",
	{
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id, { onDelete: "cascade" }),
		catalogId: integer()
			.notNull()
			.references(() => catalogs.id, { onDelete: "cascade" }),
	},
	(t) => [primaryKey({ columns: [t.purchaseOrderId, t.catalogId] })],
);

export const purchaseOrderLines = pgTable(
	"purchase_order_lines",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id),
		productId: integer()
			.notNull()
			.references(() => products.id),
		// What this PO orders in (a CASE of 30), and the fewest the supplier
		// sells. Copied from the product's supplier defaults when the line is
		// made; changing them here changes only this PO unless they're also set
		// as the default (src/purchasing/units.ts).
		unit: text().notNull().default("EACH"),
		packSize: integer().notNull().default(1),
		// The count printed on the PO, as on productSuppliers.
		supplierCount: integer().notNull(),
		minimumQuantity: integer().notNull().default(1),
		// How many of `unit` we expect. Receiving puts quantity × packSize on
		// the shelf. After sending it can still change, when we keep what the
		// supplier got wrong; 0 means none are coming.
		quantity: integer().notNull(),
		// USD per `unit`. Null when nobody knows the price yet.
		unitCost: numeric({ precision: 12, scale: 4, mode: "number" }),
		// What the supplier was sent, saved once by sending and never changed:
		// the PDF prints these, so changes made since never reach the supplier.
		// Null on drafts and on lines added after sending.
		sentQuantity: integer(),
		sentUnitCost: numeric({ precision: 12, scale: 4, mode: "number" }),
		// Set by hand on a draft: Update leaves this line's quantity alone.
		locked: boolean().notNull().default(false),
		// What whoever unpacked it wants known, e.g. "2 crushed, kept". Shown
		// above the line when receiving. Never printed; the supplier doesn't
		// see it. Null when there's none, never blank.
		receivingNote: text(),
		// When the supplier said this line is back-ordered: what hasn't arrived
		// is still coming on this PO, on no day anyone knows. Only means
		// anything while the line is short (src/purchasing/status.ts), so
		// receiving it all needn't clear it, and undoing that brings it back.
		backOrderedAt: timestamp({ withTimezone: true }),
		// Lines list in this order, then by id. Putting back a line that was
		// taken off gives it its old time, so it returns to where it sat.
		addedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("purchase_order_lines_product").on(t.purchaseOrderId, t.productId),
		// Drafts take a line off instead of keeping it at 0 (orders.ts).
		check(
			"purchase_order_lines_quantity_not_negative",
			sql`${t.quantity} >= 0`,
		),
		check(
			"purchase_order_lines_sent_cost_needs_sent",
			sql`${t.sentUnitCost} is null or ${t.sentQuantity} is not null`,
		),
		check("purchase_order_lines_pack_size_positive", sql`${t.packSize} > 0`),
		check(
			"purchase_order_lines_supplier_count_positive",
			sql`${t.supplierCount} > 0`,
		),
		check(
			"purchase_order_lines_minimum_positive",
			sql`${t.minimumQuantity} > 0`,
		),
		check(
			"purchase_order_lines_receiving_note_not_blank",
			sql`${t.receivingNote} is null or btrim(${t.receivingNote}) <> ''`,
		),
	],
);

// Parts of a draft's tool set that this PO leaves out, skipped by hand (e.g.
// there's stock already). A set only orders the parts bought from the PO's
// supplier anyway; skipping also stops a part counting as missing. Rows from
// before skipping existed are parts moved to their supplier's draft. Keyed by
// the set rather than its line, so taking the set off and Undo keeps them
// skipped. Rules live in src/purchasing/orders.ts.
export const purchaseOrderSkippedParts = pgTable(
	"purchase_order_moved_parts",
	{
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id, { onDelete: "cascade" }),
		setProductId: integer()
			.notNull()
			.references(() => products.id),
		partProductId: integer()
			.notNull()
			.references(() => products.id),
	},
	(t) => [
		primaryKey({
			columns: [t.purchaseOrderId, t.setProductId, t.partProductId],
		}),
	],
);

// Changes made to a PO after it was sent, which the supplier is never told
// about, for its timeline. Changes a receipt made are kept on the receipt.
// Keyed by product rather than line, since a line added after sending can
// come off again.
// added: put on after sending (quantityAfter). removed: taken back off
// (quantityBefore). quantity / cost: one changed (before and after).
export const purchaseOrderAmendmentKind = pgEnum(
	"purchase_order_amendment_kind",
	["added", "removed", "quantity", "cost"],
);

export const purchaseOrderAmendments = pgTable(
	"purchase_order_amendments",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id),
		productId: integer()
			.notNull()
			.references(() => products.id),
		kind: purchaseOrderAmendmentKind().notNull(),
		quantityBefore: integer(),
		quantityAfter: integer(),
		unitCostBefore: numeric({ precision: 12, scale: 4, mode: "number" }),
		unitCostAfter: numeric({ precision: 12, scale: 4, mode: "number" }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_amendments_po_idx").on(t.purchaseOrderId),
		check(
			"purchase_order_amendments_shape",
			sql`case ${t.kind}
				when 'added' then ${t.quantityAfter} is not null and ${t.quantityBefore} is null
				when 'removed' then ${t.quantityBefore} is not null and ${t.quantityAfter} is null
				when 'quantity' then ${t.quantityBefore} is not null and ${t.quantityAfter} is not null
				else ${t.quantityBefore} is null and ${t.quantityAfter} is null
			end`,
		),
	],
);

// How many of each tool set a PO had when it was sent, since sending splits
// a set into its parts. A set on several suppliers' POs gets each one's parts
// from that supplier, so this is how a draft knows its set's other parts are
// already on order.
export const purchaseOrderSentSets = pgTable(
	"purchase_order_sent_sets",
	{
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id, { onDelete: "cascade" }),
		setProductId: integer()
			.notNull()
			.references(() => products.id),
		sets: integer().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.purchaseOrderId, t.setProductId] }),
		check("purchase_order_sent_sets_positive", sql`${t.sets} > 0`),
	],
);

// A supplier's bill for a PO, as written on it. The number is unique per
// supplier, ignoring case, so the same invoice can't be recorded (and paid)
// twice. Rules live in src/purchasing/invoices.ts.
export const supplierInvoices = pgTable(
	"supplier_invoices",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer().notNull(),
		supplierId: integer().notNull(),
		// Their invoice number, e.g. TSW-INV-58213.
		number: text().notNull(),
		invoicedOn: date({ mode: "string" }).notNull(),
		dueOn: date({ mode: "string" }),
		// What they say is due, USD, freight and tax included.
		total: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		foreignKey({
			name: "supplier_invoices_po_fk",
			columns: [t.purchaseOrderId, t.supplierId],
			foreignColumns: [purchaseOrders.id, purchaseOrders.supplierId],
		}),
		index("supplier_invoices_po_idx").on(t.purchaseOrderId),
		uniqueIndex("supplier_invoices_number").on(
			t.supplierId,
			sql`lower(${t.number})`,
		),
		check("supplier_invoices_number_given", sql`btrim(${t.number}) <> ''`),
		check("supplier_invoices_total_not_negative", sql`${t.total} >= 0`),
		check(
			"supplier_invoices_due_after_invoiced",
			sql`${t.dueOn} is null or ${t.dueOn} >= ${t.invoicedOn}`,
		),
	],
);

// How an email from the purchasing inbox came to be on its PO: sent to the
// PO's own address (purchasing+po1234@), a reply whose subject names the PO
// from its supplier's domain, filed by someone in the app or by Claude, or
// by the AI reading it (po_email_ai).
export const poEmailMatch = pgEnum("po_email_match", [
	"address",
	"subject",
	"staff",
	"claude",
	"ai",
]);

// Emails that reached the purchasing inbox, as read from Microsoft 365
// (src/purchasing/inbox). Each is on a PO, waiting to be filed, or set aside
// as about no PO. Emails we sent ourselves are never read in.
export const poEmails = pgTable(
	"po_emails",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		// The email's Message-ID header, so reading it twice keeps one row.
		messageId: text().notNull(),
		purchaseOrderId: integer().references(() => purchaseOrders.id),
		matchedBy: poEmailMatch(),
		// When someone decided it's about no PO.
		setAsideAt: timestamp({ withTimezone: true }),
		// When it was read on the Inbox page; null is unread.
		readAt: timestamp({ withTimezone: true }),
		fromAddress: text().notNull(),
		fromName: text(),
		// Every To and Cc address, lowercased.
		recipients: text().array().notNull(),
		subject: text().notNull(),
		// Plain text, as Outlook renders it.
		body: text().notNull(),
		// The email as sent, for reading it formatted; its pictures point at
		// their kept attachments. Null until read, empty when it has none.
		bodyHtml: text(),
		receivedAt: timestamp({ withTimezone: true }).notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("po_emails_message_id").on(t.messageId),
		index("po_emails_po_idx").on(t.purchaseOrderId),
		check(
			"po_emails_matched_with_po",
			sql`(${t.purchaseOrderId} is null) = (${t.matchedBy} is null)`,
		),
		check(
			"po_emails_set_aside_unfiled",
			sql`${t.setAsideAt} is null or ${t.purchaseOrderId} is null`,
		),
	],
);

// Files attached to a PO email. Logos and pictures inside the body are left
// out. A file over the size kept has its name and size but no data.
export const poEmailAttachments = pgTable(
	"po_email_attachments",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		emailId: integer()
			.notNull()
			.references(() => poEmails.id, { onDelete: "cascade" }),
		filename: text().notNull(),
		contentType: text().notNull(),
		size: integer().notNull(),
		data: bytea(),
		// A PDF's text, read once when it arrived, for Claude and SQL. Null for
		// other files and for scans with no text in them.
		text: text(),
		// Set for a picture shown inside the email (its cid:), which the
		// formatted email shows and the list of files leaves out.
		contentId: text(),
		// The bytes' SHA-256, to know the same file sent twice. Null when the
		// file was too large to keep.
		sha256: text().generatedAlwaysAs(sql`encode(sha256("data"), 'hex')`),
		// When it was taken off its PO's files. The email still has it.
		removedAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		index("po_email_attachments_email_idx").on(t.emailId),
		check("po_email_attachments_size", sql`${t.size} >= 0`),
		check(
			"po_email_attachments_data_size",
			sql`${t.data} is null or octet_length(${t.data}) = ${t.size}`,
		),
	],
);

// Where the AI is with an email nothing filed by itself: reading it, filed
// it on a PO (following its tracking and flagging what it says), suggests a
// PO it isn't sure of, found none, failed (tried again later), set it aside
// as a copy of an earlier email, or staff undid its filing or setting aside.
export const poEmailAiState = pgEnum("po_email_ai_state", [
	"working",
	"filed",
	"suggested",
	"unmatched",
	"failed",
	"undone",
	"set_aside",
]);

// The AI's go at one unfiled email (src/purchasing/inbox/ai-filing.ts). One
// per email: a run claims it by writing working, so two runs never both act.
export const poEmailAi = pgTable(
	"po_email_ai",
	{
		emailId: integer()
			.primaryKey()
			.references(() => poEmails.id, { onDelete: "cascade" }),
		state: poEmailAiState().notNull(),
		// The PO it filed the email on, or suggests.
		purchaseOrderId: integer().references(() => purchaseOrders.id),
		// A few words for staff: why that PO, or why none.
		reason: text(),
		// What the email says: its tracking, and what to flag on the PO.
		proposal: jsonb().$type<Proposal>(),
		// What filing did, kept after an undo too.
		applied: jsonb().$type<Applied>(),
		// The earlier email it set this one aside as a copy of, kept after an
		// undo too.
		duplicateOf: integer().references((): AnyPgColumn => poEmails.id, {
			onDelete: "cascade",
		}),
		error: text(),
		// The run holding it, new each time one takes it: a run whose claim
		// another took over (it ran past CLAIM_STALE_MS) can't write over it.
		claim: uuid(),
		updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// An undo keeps what it undid: a filing's PO, or a setting aside's
		// original. State is compared as text: set_aside is new to the enum in
		// the migration that adds these.
		check(
			"po_email_ai_po",
			sql`(${t.state}::text in ('filed', 'suggested') or (${t.state}::text = 'undone' and ${t.duplicateOf} is null)) = (${t.purchaseOrderId} is not null)`,
		),
		check(
			"po_email_ai_applied",
			sql`(${t.state}::text = 'filed' or (${t.state}::text = 'undone' and ${t.purchaseOrderId} is not null)) = (${t.applied} is not null)`,
		),
		check(
			"po_email_ai_duplicate",
			sql`(${t.state}::text = 'set_aside' or (${t.state}::text = 'undone' and ${t.purchaseOrderId} is null)) = (${t.duplicateOf} is not null)`,
		),
		check(
			"po_email_ai_proposal",
			sql`${t.state} <> 'suggested' or ${t.proposal} is not null`,
		),
	],
);

// What a flag says a PO should change (src/purchasing/flags.ts).
export const poFlagKind = pgEnum("po_flag_kind", [
	"price",
	"quantity",
	"back_order",
	"note",
]);
export const poFlagResolution = pgEnum("po_flag_resolution", [
	"applied",
	"dismissed",
]);

// Something a sent PO should change to, read from a supplier's email by the
// AI or raised by Claude or staff, for staff to apply (one click makes the
// change) or dismiss. Nothing changes the PO until then. A product has one
// open flag of each kind per PO; a newer one replaces it. Notes are any
// number, in words.
export const poFlags = pgTable(
	"po_flags",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id),
		// The email it was read from. Its open flags leave with it when it
		// leaves the PO, as its tracking does.
		emailId: integer().references(() => poEmails.id, { onDelete: "cascade" }),
		productId: integer().references(() => products.id),
		kind: poFlagKind().notNull(),
		// A price per the line's unit, or a quantity in it.
		value: numeric({ precision: 12, scale: 4, mode: "number" }),
		// Why, in the supplier's words where it can.
		note: text().notNull(),
		by: text().$type<"ai" | "claude" | "staff">().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		resolvedAt: timestamp({ withTimezone: true }),
		resolution: poFlagResolution(),
		// What applying it replaced (a price, a quantity, 1 when the line was
		// back-ordered already), so it can be set back.
		before: numeric({ precision: 12, scale: 4, mode: "number" }),
	},
	(t) => [
		index("po_flags_po_idx").on(t.purchaseOrderId),
		index("po_flags_email_idx").on(t.emailId),
		uniqueIndex("po_flags_one_open")
			.on(t.purchaseOrderId, t.productId, t.kind)
			.where(sql`${t.resolvedAt} is null and ${t.kind} <> 'note'`),
		check(
			"po_flags_shape",
			sql`case ${t.kind}
				when 'price' then ${t.productId} is not null and ${t.value} >= 0
				when 'quantity' then ${t.productId} is not null and ${t.value} >= 0 and ${t.value} = trunc(${t.value})
				when 'back_order' then ${t.productId} is not null and ${t.value} is null
				else ${t.value} is null
			end`,
		),
		check(
			"po_flags_resolved",
			sql`(${t.resolvedAt} is null) = (${t.resolution} is null)`,
		),
		check(
			"po_flags_before_applied",
			sql`${t.before} is null or ${t.resolution} = 'applied'`,
		),
	],
);

// Who put a file on a PO.
export const poFileSource = pgEnum("po_file_source", ["staff", "claude"]);

// Files put on a PO itself (a quote, a packing slip, a signed BOL), beside
// the ones its emails carry. Removing one only marks it, so it can be put
// back; nothing deletes them.
export const purchaseOrderFiles = pgTable(
	"purchase_order_files",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id),
		filename: text().notNull(),
		contentType: text().notNull(),
		size: integer().notNull(),
		data: bytea().notNull(),
		// A PDF's text, read once when it was added, for Claude and SQL.
		text: text(),
		addedBy: poFileSource().notNull(),
		// The email's file it was moved from, when it came from an email filed
		// on another PO, so it still shows who sent it.
		fromAttachmentId: integer().references(() => poEmailAttachments.id, {
			onDelete: "set null",
		}),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		removedAt: timestamp({ withTimezone: true }),
		// The bytes' SHA-256: a PO has each file once.
		sha256: text()
			.notNull()
			.generatedAlwaysAs(sql`encode(sha256("data"), 'hex')`),
	},
	(t) => [
		index("purchase_order_files_po_idx").on(t.purchaseOrderId),
		uniqueIndex("purchase_order_files_once")
			.on(t.purchaseOrderId, t.sha256)
			.where(sql`${t.removedAt} is null`),
		check("purchase_order_files_named", sql`btrim(${t.filename}) <> ''`),
		check(
			"purchase_order_files_size",
			sql`${t.size} between 1 and 4500000 and octet_length(${t.data}) = ${t.size}`,
		),
	],
);

// Links that let something without a session, like Claude's shell, put files
// on one PO. Only the hash is kept; the link works until it expires.
export const poFileUploads = pgTable("po_file_uploads", {
	tokenHash: text().primaryKey(),
	purchaseOrderId: integer()
		.notNull()
		.references(() => purchaseOrders.id),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
});

// Shippo's word for where a package is.
export const trackingStatus = pgEnum("tracking_status", [
	"PRE_TRANSIT",
	"TRANSIT",
	"DELIVERED",
	"RETURNED",
	"FAILURE",
	"UNKNOWN",
]);

// One scan on a package's way, oldest first in its history. `place` is
// "City, ST" when the carrier gave one.
export type TrackingEvent = {
	status: (typeof trackingStatus.enumValues)[number];
	detail: string | null;
	at: string | null;
	place: string | null;
};

// Where the package a return request names is, as Shippo last said: one
// row per request, for the number it had when asked. When the marketplace
// changes the number, the row no longer matches it and isn't shown; the
// next look asks about the new one and replaces it.
export const returnTracking = pgTable(
	"return_tracking",
	{
		returnRequestId: integer()
			.primaryKey()
			.references(() => returnRequests.id, { onDelete: "cascade" }),
		// Shippo's carrier token: ups, usps, fedex.
		carrier: text().notNull(),
		// Uppercase, no spaces.
		number: text().notNull(),
		status: trackingStatus().notNull(),
		statusDetail: text(),
		statusAt: timestamp({ withTimezone: true }),
		eta: timestamp({ withTimezone: true }),
		originalEta: timestamp({ withTimezone: true }),
		service: text(),
		origin: text(),
		destination: text(),
		history: jsonb().$type<TrackingEvent[]>().notNull().default([]),
		checkedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		check(
			"return_tracking_number_shape",
			sql`${t.number} ~ '^[0-9A-Z]{8,40}$'`,
		),
		check(
			"return_tracking_carrier",
			sql`${t.carrier} in ('ups', 'usps', 'fedex')`,
		),
	],
);

// What Shippo last said about a package sent to a buyer, by the carrier
// and number, kept so a refresh that fails still shows the scans known
// (src/orders/package-tracking.ts). Only answers are kept: a failed ask
// leaves the row as it was.
export const packageTracking = pgTable(
	"package_tracking",
	{
		// Shippo's carrier token: ups, usps, fedex.
		carrier: text().notNull(),
		// Uppercase, no spaces.
		number: text().notNull(),
		status: trackingStatus().notNull(),
		statusDetail: text(),
		statusAt: timestamp({ withTimezone: true }),
		eta: timestamp({ withTimezone: true }),
		originalEta: timestamp({ withTimezone: true }),
		service: text(),
		origin: text(),
		destination: text(),
		history: jsonb().$type<TrackingEvent[]>().notNull().default([]),
		checkedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.carrier, t.number] }),
		check(
			"package_tracking_carrier",
			sql`${t.carrier} in ('ups', 'usps', 'fedex')`,
		),
	],
);

// Packages a supplier sent for a PO, followed on Shippo. Only ever evidence:
// a delivery never receives or closes the PO.
export const purchaseOrderTracking = pgTable(
	"purchase_order_tracking",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id),
		// Shippo's carrier token: ups, usps, fedex.
		carrier: text().notNull(),
		// Uppercase, no spaces.
		number: text().notNull(),
		// The email it was found in; null when added by hand or by Claude.
		emailId: integer().references(() => poEmails.id, { onDelete: "set null" }),
		// Null until Shippo has been asked.
		status: trackingStatus(),
		statusDetail: text(),
		statusAt: timestamp({ withTimezone: true }),
		eta: timestamp({ withTimezone: true }),
		// The carrier's first promise, to show when eta has slipped.
		originalEta: timestamp({ withTimezone: true }),
		// The carrier's service, e.g. "Ground"; "City, ST" it left and is going.
		service: text(),
		origin: text(),
		destination: text(),
		history: jsonb().$type<TrackingEvent[]>().notNull().default([]),
		checkedAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("purchase_order_tracking_number").on(
			t.purchaseOrderId,
			t.number,
		),
		check(
			"purchase_order_tracking_number_shape",
			sql`${t.number} ~ '^[0-9A-Z]{8,40}$'`,
		),
		check(
			"purchase_order_tracking_carrier",
			sql`${t.carrier} in ('ups', 'usps', 'fedex')`,
		),
	],
);

// Each time units of a line are received, and each undo (a negative quantity
// pointing at the receipt it reverses). Counted in the line's unit, like its
// quantity. A line's received count is the sum.
// batchId is the ledger batch that put the units on the shelf.
export const purchaseOrderReceipts = pgTable(
	"purchase_order_receipts",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		lineId: integer()
			.notNull()
			.references(() => purchaseOrderLines.id),
		quantity: integer().notNull(),
		batchId: uuid().notNull().unique(),
		// Set on an undo row: the receipt it reverses. Unique, so a receipt can
		// only be undone once.
		undoesId: integer()
			.unique()
			.references((): AnyPgColumn => purchaseOrderReceipts.id),
		// When this receipt changed the line's quantity (more came than
		// expected, or it was marked as all that's coming): what it was before
		// and after, so undoing the receipt can put it back.
		quantityBefore: integer(),
		quantityAfter: integer(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_receipts_line_idx").on(t.lineId),
		check(
			"purchase_order_receipts_quantity_change_whole",
			sql`(${t.quantityBefore} is null) = (${t.quantityAfter} is null)`,
		),
		check("purchase_order_receipts_quantity_nonzero", sql`${t.quantity} <> 0`),
		check(
			"purchase_order_receipts_undo_is_negative",
			sql`(${t.undoesId} is null) = (${t.quantity} > 0)`,
		),
		// For discounts that came with a receipt, so theirs is on the same line.
		unique("purchase_order_receipts_id_line").on(t.id, t.lineId),
	],
);

// One receiving request by the key its sender made for it, so sending it
// again (a retry after a lost answer) answers what it did the first time
// instead of receiving it twice. The same key with a different request is
// refused. See src/purchasing/orders/receive-once.ts.
export const purchaseReceiveRequests = pgTable(
	"purchase_receive_requests",
	{
		key: text().primaryKey(),
		kind: text({ enum: ["line", "extra", "all"] }).notNull(),
		request: jsonb().notNull(),
		result: jsonb().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			"purchase_receive_requests_kind",
			sql`${t.kind} in ('line', 'extra', 'all')`,
		),
		check("purchase_receive_requests_key", sql`length(${t.key}) > 0`),
	],
);

// A percent or dollars off some of a PO line's units, e.g. 10% off all of
// them, $12 off the 4 that came dented, or 1 free. The amount is for those
// units together. The line's total is its quantity × price less these.
// Rules, and what they cover once the line changes, live in
// src/purchasing/discount.ts; changes go through src/purchasing/orders.ts.
export const purchaseOrderDiscounts = pgTable(
	"purchase_order_discounts",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		lineId: integer()
			.notNull()
			.references(() => purchaseOrderLines.id, { onDelete: "cascade" }),
		// How many of the line's unit it covers. Null: every unit no other
		// discount covers, so it follows the line's quantity.
		units: integer(),
		// Exactly one of these.
		percent: numeric({ precision: 5, scale: 2, mode: "number" }),
		amount: numeric({ precision: 12, scale: 2, mode: "number" }),
		// The receipt it came with, e.g. a free one in the box. Undoing the
		// receipt takes it off.
		receiptId: integer(),
		// On the PO when it was sent, so the PDF keeps printing it. Taking one
		// off after that only marks it removed; anything else is deleted.
		sent: boolean().notNull().default(false),
		removedAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_discounts_line_idx").on(t.lineId),
		foreignKey({
			columns: [t.receiptId, t.lineId],
			foreignColumns: [purchaseOrderReceipts.id, purchaseOrderReceipts.lineId],
		}),
		// Two discounts can't both take the rest.
		uniqueIndex("purchase_order_discounts_one_rest")
			.on(t.lineId)
			.where(sql`${t.units} is null and ${t.removedAt} is null`),
		check(
			"purchase_order_discounts_units_positive",
			sql`${t.units} is null or ${t.units} > 0`,
		),
		check(
			"purchase_order_discounts_one_kind",
			sql`(${t.percent} is null) <> (${t.amount} is null)`,
		),
		check(
			"purchase_order_discounts_percent_range",
			sql`${t.percent} is null or (${t.percent} > 0 and ${t.percent} <= 100)`,
		),
		check(
			"purchase_order_discounts_amount_positive",
			sql`${t.amount} is null or ${t.amount} > 0`,
		),
		// A receipt's discount covers some of what came, never "the rest".
		check(
			"purchase_order_discounts_receipt_units",
			sql`${t.receiptId} is null or ${t.units} is not null`,
		),
		check(
			"purchase_order_discounts_removed_was_sent",
			sql`${t.removedAt} is null or ${t.sent}`,
		),
	],
);

// What a PO cost on top of its lines: freight, duty, a fee. Negative for a
// credit across the whole PO. Spread over the lines by weight when every one
// has a weight, else by value (src/purchasing/landed.ts), and so part of
// what each received item cost.
export const purchaseOrderChargeKind = pgEnum("purchase_order_charge_kind", [
	"freight",
	"duty",
	"fee",
	"credit",
]);

export const purchaseOrderCharges = pgTable(
	"purchase_order_charges",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id, { onDelete: "cascade" }),
		kind: purchaseOrderChargeKind().notNull(),
		// USD. A credit is negative, everything else positive.
		amount: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_charges_po_idx").on(t.purchaseOrderId),
		check(
			"purchase_order_charges_sign",
			sql`case when ${t.kind} = 'credit' then ${t.amount} < 0 else ${t.amount} > 0 end`,
		),
	],
);

// What a damage report asks the supplier for: money back, or the same
// number again. Chosen per item when the report is sent.
export const damageRemedy = pgEnum("damage_remedy", ["credit", "replacement"]);

// What went wrong with items that arrived: broken, or not in the box at all
// (a case of 12 holding 10). Either way they're off the shelf and reported.
export const damageKind = pgEnum("damage_kind", ["damaged", "missing"]);

// A report sent to the supplier about damaged items on one PO. Its items are
// the purchaseOrderDamages pointing at it. Made only by sending it.
export const purchaseOrderDamageReports = pgTable(
	"purchase_order_damage_reports",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		purchaseOrderId: integer()
			.notNull()
			.references(() => purchaseOrders.id),
		// Who it was emailed to.
		sentTo: text().array().notNull(),
		sentAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_damage_reports_po_idx").on(t.purchaseOrderId),
		check(
			"purchase_order_damage_reports_sent_to_someone",
			sql`cardinality(${t.sentTo}) > 0`,
		),
	],
);

// Items of a line that arrived damaged, or were missing from what arrived.
// Counted in single items, not the line's unit: one blade in a case of 12 can
// break or be missing. They come off the shelf when recorded (batchId) and
// can't exceed what was received. Missing needs no description: it says what's
// wrong. Damaged does. Until a report
// takes them they can be taken back, which puts them back on the shelf;
// once reported they stay, with what was asked for. Rules live in
// src/purchasing/damage.ts.
export const purchaseOrderDamages = pgTable(
	"purchase_order_damages",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		lineId: integer()
			.notNull()
			.references(() => purchaseOrderLines.id),
		quantity: integer().notNull(),
		kind: damageKind().notNull().default("damaged"),
		description: text(),
		// The ledger batch that took them off the shelf.
		batchId: uuid().notNull().unique(),
		reportId: integer().references(() => purchaseOrderDamageReports.id),
		remedy: damageRemedy(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_damages_line_idx").on(t.lineId),
		check("purchase_order_damages_quantity_positive", sql`${t.quantity} > 0`),
		check(
			"purchase_order_damages_description_given",
			sql`${t.kind} = 'missing' or (${t.description} is not null and btrim(${t.description}) <> '')`,
		),
		check(
			"purchase_order_damages_reported_with_remedy",
			sql`(${t.reportId} is null) = (${t.remedy} is null)`,
		),
	],
);

// Photos of damage, as uploaded: JPEG, PNG, or WebP, checked by their bytes.
export const purchaseOrderDamagePhotos = pgTable(
	"purchase_order_damage_photos",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		damageId: integer()
			.notNull()
			.references(() => purchaseOrderDamages.id, { onDelete: "cascade" }),
		contentType: text().notNull(),
		data: bytea().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index("purchase_order_damage_photos_damage_idx").on(t.damageId),
		check(
			"purchase_order_damage_photos_type",
			sql`${t.contentType} in ('image/jpeg', 'image/png', 'image/webp')`,
		),
		check(
			"purchase_order_damage_photos_size",
			sql`octet_length(${t.data}) between 1 and 4500000`,
		),
	],
);

// Links that let something without a session, like Claude's shell, upload
// photos of one damage. Only the hash is kept; the link works until it
// expires.
export const damagePhotoUploads = pgTable("damage_photo_uploads", {
	tokenHash: text().primaryKey(),
	damageId: integer()
		.notNull()
		.references(() => purchaseOrderDamages.id, { onDelete: "cascade" }),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
});

// A link that sets one product's photo without a session, for Claude to
// upload from its shell (product_image_upload_link). Only the token's
// SHA-256 is kept.
export const productPhotoUploads = pgTable("product_photo_uploads", {
	tokenHash: text().primaryKey(),
	productId: integer()
		.notNull()
		.references(() => products.id, { onDelete: "cascade" }),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
});

// Sign-in. katasync has one shared company account, so there are no users:
// each phone or computer gets its own passkey, named so a lost one can be
// removed. Rules live in src/auth/.
export const passkeys = pgTable("passkeys", {
	// The credential ID the browser reports, base64url.
	id: text().primaryKey(),
	// COSE public key, base64url.
	publicKey: text().notNull(),
	// Signature counter. Synced passkeys (iCloud, Google) always report 0.
	counter: bigint({ mode: "number" }).notNull().default(0),
	transports: text().array().notNull().default(sql`'{}'::text[]`),
	// What device it's on, e.g. "Warehouse iPhone".
	name: text().notNull(),
	createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	lastUsedAt: timestamp({ withTimezone: true }),
});

// A signed-in browser. The cookie holds a random token; only its SHA-256 is
// stored, so a database leak can't sign anyone in. Removing a passkey signs
// out the browsers it signed in.
export const sessions = pgTable(
	"sessions",
	{
		tokenHash: text().primaryKey(),
		passkeyId: text()
			.notNull()
			.references(() => passkeys.id, { onDelete: "cascade" }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		// Pushed forward as the browser keeps being used.
		expiresAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [index("sessions_passkey_idx").on(t.passkeyId)],
);

// A one-time link that lets a new device create a passkey. Made by a signed-in
// device or by `pnpm auth:setup-link` on the server. Stored hashed, like
// sessions.
export const setupLinks = pgTable("setup_links", {
	tokenHash: text().primaryKey(),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
	usedAt: timestamp({ withTimezone: true }),
	createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// A WebAuthn challenge waiting for its answer. Each is used once, so a
// captured sign-in can't be replayed.
export const authChallenges = pgTable("auth_challenges", {
	challenge: text().primaryKey(),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
});

// OAuth for /mcp (src/auth/oauth.ts). An app like Claude registers itself
// (oauth_clients), someone signed in approves it (oauth_grants), and the app
// trades the one-time code for tokens (oauth_tokens). Disconnecting an app
// deletes its grant, and with it every code and token.

// An app that registered itself. Anyone can register, so one that's never
// approved is cleared out after a day.
export const oauthClients = pgTable("oauth_clients", {
	id: text().primaryKey(),
	// What the app calls itself, e.g. "Claude".
	name: text().notNull(),
	// Where approval sends the browser back; only these, matched exactly.
	redirectUris: text().array().notNull(),
	createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// One approval of an app: what it may do, until disconnected in Settings.
export const oauthGrants = pgTable(
	"oauth_grants",
	{
		id: uuid().primaryKey().defaultRandom(),
		clientId: text()
			.notNull()
			.references(() => oauthClients.id, { onDelete: "cascade" }),
		// Read only gets only the tools that read.
		canWrite: boolean().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
		lastUsedAt: timestamp({ withTimezone: true }),
	},
	(t) => [index("oauth_grants_client_idx").on(t.clientId)],
);

// The code approval hands the app, traded once for tokens within minutes.
// Bound to the redirect it was sent to and the app's PKCE challenge, so a
// code caught on the way can't be used.
export const oauthCodes = pgTable("oauth_codes", {
	codeHash: text().primaryKey(),
	grantId: uuid()
		.notNull()
		.references(() => oauthGrants.id, { onDelete: "cascade" }),
	redirectUri: text().notNull(),
	codeChallenge: text().notNull(),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
	// Kept once used, so a second try is caught and ends the grant.
	usedAt: timestamp({ withTimezone: true }),
});

export const oauthTokenKind = pgEnum("oauth_token_kind", ["access", "refresh"]);

// An access token calls /mcp for an hour; a refresh token gets a new pair
// once. Only hashes are kept.
export const oauthTokens = pgTable(
	"oauth_tokens",
	{
		tokenHash: text().primaryKey(),
		kind: oauthTokenKind().notNull(),
		grantId: uuid()
			.notNull()
			.references(() => oauthGrants.id, { onDelete: "cascade" }),
		expiresAt: timestamp({ withTimezone: true }).notNull(),
		// When a refresh token was traded. Kept, so a second try is caught and
		// ends the grant.
		usedAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		index("oauth_tokens_grant_idx").on(t.grantId),
		check(
			"oauth_tokens_only_refresh_used",
			sql`${t.kind} = 'refresh' or ${t.usedAt} is null`,
		),
	],
);

// The password of katasync_mcp, the login the MCP query tool connects as, set
// the first time it's needed (src/mcp/query.ts). The role and what it may
// read are in drizzle/0027_mcp_role.sql.
export const mcpLogin = pgTable(
	"mcp_login",
	{
		id: smallint().primaryKey().default(1),
		password: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [check("mcp_login_single", sql`${t.id} = 1`)],
);

// The one key pair katasync signs QZ Tray print requests with, made the first
// time it's needed (src/printing/qz.ts). Packing computers trust the
// certificate through the setup script, so replacing it means running that
// script on each of them again.
export const qzCertificate = pgTable(
	"qz_certificate",
	{
		id: smallint().primaryKey().default(1),
		// PEM.
		certificate: text().notNull(),
		// PKCS#8 PEM. Never sent to a browser.
		privateKey: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [check("qz_certificate_single", sql`${t.id} = 1`)],
);

// Views defined in drizzle/0020_reporting_views.sql, so every report counts
// stock and sales the same way.

// Every product each supplier sells: one row per stocked product and
// supplier carrying its catalog, unless it's marked unavailable there
// (supplierUnavailable), with that supplier's terms from
// productSuppliers, or the defaults (EACH of 1, no price) where it has none.
// `cheapest` marks the one supplier per product reorder buys from: the
// lowest price per single item, priced before unpriced, then the shorter
// lead time, then by name (drizzle/0109, 0113).
export const supplierOffers = pgView("supplier_offers", {
	productId: integer().notNull(),
	supplierId: integer().notNull(),
	catalogId: integer().notNull(),
	supplierSku: text(),
	unit: text().notNull(),
	packSize: integer().notNull(),
	supplierCount: integer().notNull(),
	cost: numeric({ precision: 12, scale: 4, mode: "number" }),
	minimumQuantity: integer().notNull(),
	// cost over packSize: what one of the product costs from them.
	itemCost: numeric({ mode: "number" }),
	cheapest: boolean().notNull(),
}).existing();

// Stock on our own shelves per stocked product, warehouse and retail store
// (Amazon's FBA stock left out).
export const ownedStock = pgView("owned_stock", {
	productId: integer().notNull(),
	sku: text().notNull(),
	onHand: integer().notNull(),
}).existing();

// What stock is worth on each shelf holding some, at its product's average
// cost; value is null where the product has no cost.
export const stockValue = pgView("stock_value", {
	productId: integer().notNull(),
	locationId: integer().notNull(),
	locationKind: locationKind().notNull(),
	units: integer().notNull(),
	unitCost: numeric({ precision: 12, scale: 4, mode: "number" }),
	value: numeric({ mode: "number" }),
}).existing();

// Units that left our shelves, per order line: tool sets as their parts,
// without cancelled or FBA orders, or lines not matched to a product.
export const salesUnits = pgView("sales_units", {
	productId: integer().notNull(),
	orderId: integer().notNull(),
	storeId: integer().notNull(),
	placedAt: timestamp({ withTimezone: true }).notNull(),
	units: integer().notNull(),
}).existing();

// What each order made, defined in the order profit migration: revenue,
// cost, fees, labels, refunds and adjustments, each with how sure it is, and
// profit. One row per order not cancelled. Statuses are explained there.
export const orderProfit = pgView("order_profit", {
	orderId: integer().notNull(),
	storeId: integer().notNull(),
	soldOn: channel().notNull(),
	placedAt: timestamp({ withTimezone: true }).notNull(),
	revenue: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	shippingCharged: numeric({
		precision: 12,
		scale: 2,
		mode: "number",
	}).notNull(),
	cost: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	costKnown: boolean().notNull(),
	fees: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	feesStatus: text({ enum: ["final", "reported", "estimated"] }).notNull(),
	labels: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	labelsStatus: text({
		enum: [
			"known",
			"stand_in",
			"not_needed",
			"not_shipped",
			"awaiting",
			"missing",
		],
	}).notNull(),
	// What carriers re-billed for size or weight, kept out of labels.
	postageAdjustments: numeric({
		precision: 12,
		scale: 2,
		mode: "number",
	}).notNull(),
	refunds: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	adjustments: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	profit: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	complete: boolean().notNull(),
	// Confirmed and shipped (or needing no shipping): what the Profit tab
	// counts.
	shipped: boolean().notNull(),
	// Refunded in full, with items it sold still to be received back; their
	// cost isn't counted until then, or until 60 days pass.
	awaitingReturn: boolean().notNull(),
}).existing();

// One row per item sold (order line with units; an order cancelled down to
// nothing keeps its lines), with its share of its order's charges, defined
// in drizzle/0051_order_line_profit.sql (latest in 0153). Its lines add up
// to the order's profit in order_profit to the cent, charge by charge.
export const orderLineProfit = pgView("order_line_profit", {
	lineId: integer().notNull(),
	orderId: integer().notNull(),
	productId: integer(),
	soldOn: channel().notNull(),
	placedAt: timestamp({ withTimezone: true }).notNull(),
	quantity: integer().notNull(),
	// Units sent back to the shelf, which cost nothing.
	restocked: integer().notNull(),
	revenue: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	// Null when the product has no cost, or the line no product.
	cost: numeric({ precision: 12, scale: 2, mode: "number" }),
	costKnown: boolean().notNull(),
	fees: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	labels: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	shippingCharged: numeric({
		precision: 12,
		scale: 2,
		mode: "number",
	}).notNull(),
	postageAdjustments: numeric({
		precision: 12,
		scale: 2,
		mode: "number",
	}).notNull(),
	refunds: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	adjustments: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	profit: numeric({ precision: 12, scale: 2, mode: "number" }).notNull(),
	feesStatus: text({ enum: ["final", "reported", "estimated"] }).notNull(),
	labelsStatus: text({
		enum: [
			"known",
			"stand_in",
			"not_needed",
			"not_shipped",
			"awaiting",
			"missing",
		],
	}).notNull(),
	complete: boolean().notNull(),
	shipped: boolean().notNull(),
	// Units refunded and presumed on their way back, which cost nothing yet.
	returning: integer().notNull(),
	// Its whole order's postage adjustments, so a line whose share rounds to
	// nothing still says its order was re-billed.
	orderPostageAdjustments: numeric({
		precision: 12,
		scale: 2,
		mode: "number",
	}).notNull(),
}).existing();

// What's due back, one row per line expected (or, when a request names an
// item no line matched, per line it could be), defined in
// drizzle/0082_returns_due_unmatched.sql. Every line of an order has its
// order's state.
export const returnStates = [
	"on_its_way",
	"requested",
	"refunded",
	"maybe",
] as const;
export type ReturnState = (typeof returnStates)[number];
export const orderReturnsDue = pgView("order_returns_due", {
	lineId: integer().notNull(),
	orderId: integer().notNull(),
	state: text({ enum: returnStates }).notNull(),
	// Units expected back; for a maybe, the most that could come.
	expected: integer().notNull(),
}).existing();

// count_log with the drift worked out and undone counts marked, defined in
// the count log migration. Drift is counted minus expected.
export const countHistory = pgView("count_history", {
	id: bigint({ mode: "number" }).notNull(),
	productId: integer().notNull(),
	sku: text().notNull(),
	locationId: integer().notNull(),
	countedAt: timestamp({ withTimezone: true }).notNull(),
	expected: integer().notNull(),
	counted: integer().notNull(),
	drift: integer().notNull(),
	undone: boolean().notNull(),
}).existing();

// How many of each line came back, by the best evidence there is (received,
// requested, or refunded in full), last defined in
// drizzle/0150_amazon_return_evidence.sql. Lines with a product, from orders
// not cancelled or shipped by the marketplace.
export const orderLineReturns = pgView("order_line_returns", {
	lineId: integer().notNull(),
	orderId: integer().notNull(),
	productId: integer().notNull(),
	soldOn: channel().notNull(),
	placedAt: timestamp({ withTimezone: true }).notNull(),
	sold: integer().notNull(),
	returned: integer().notNull(),
	received: integer().notNull(),
	restocked: integer().notNull(),
	requested: integer().notNull(),
	refundedInFull: boolean().notNull(),
	// The marketplaces' return reasons, as they word them.
	reasons: text().array().notNull(),
}).existing();

// Each product's return rate by order over the year that ended 45 days
// ago, against what its orders would bring at each channel's rate, defined
// in drizzle/0066_return_rates_by_order.sql. Units are kept for cost and
// stock; the rates count orders, since a buyer decides once per box.
export const productReturnRates = pgView("product_return_rates", {
	productId: integer().notNull(),
	sku: text().notNull(),
	orders: integer().notNull(),
	ordersReturned: integer().notNull(),
	sold: integer().notNull(),
	returned: integer().notNull(),
	received: integer().notNull(),
	restocked: integer().notNull(),
	rate: numeric({ precision: 6, scale: 4, mode: "number" }).notNull(),
	// The lowest rate its orders make likely (Wilson, 95%).
	rateLow: numeric({ precision: 6, scale: 4, mode: "number" }).notNull(),
	// Its orders' rate at each channel's rate: the bar it's held to.
	baseline: numeric({ precision: 6, scale: 4, mode: "number" }).notNull(),
	// Returned orders that baseline brings, and how many it doesn't explain.
	expected: numeric({ precision: 12, scale: 1, mode: "number" }).notNull(),
	excess: numeric({ precision: 12, scale: 1, mode: "number" }).notNull(),
}).existing();

// Every change made through /mcp: which app (token_name), which tool, what it was asked,
// and how it went. Shown on Diagnostics, so a change Claude made can be found.
// Reads aren't kept. Written by src/routes/mcp.ts.
export const mcpCalls = pgTable(
	"mcp_calls",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		tokenName: text().notNull(),
		tool: text().notNull(),
		arguments: jsonb().notNull(),
		ok: boolean().notNull(),
		// The tool's answer or error, cut short.
		result: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index("mcp_calls_created_idx").on(t.createdAt)],
);

// Saved product searches, shown as tabs on the products page. Shared by
// everyone, since the team signs in as one account. `filters` holds search
// chips (src/products/search.ts Filter[]); `sort` is a src/products/views.ts Sort.
export const productViews = pgTable("product_views", {
	id: integer().primaryKey().generatedAlwaysAsIdentity(),
	name: text().notNull().unique(),
	filters: jsonb().notNull(),
	sort: text().notNull().default("name"),
	position: integer().notNull().default(0),
	createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// Settings that apply across the app. One row, made by its migration.
export const settings = pgTable(
	"settings",
	{
		id: smallint().primaryKey().default(1),
		// The min for products without their own range (products.minStock).
		// Their max comes from their sales forecast (inventory/stock-range.ts).
		defaultMinStock: integer().notNull().default(1),
		// Units the retail store keeps for walk-ins: shipped orders and the
		// channels only take what it holds above this (see recordSale).
		retailReserve: integer().notNull().default(0),
	},
	(t) => [
		check("settings_single", sql`${t.id} = 1`),
		check("settings_stock_range", sql`${t.defaultMinStock} >= 0`),
		check("settings_retail_reserve", sql`${t.retailReserve} >= 0`),
	],
);

// The emails katasync sends suppliers, by what they're for.
export const emailTemplateKind = pgEnum("email_template_kind", [
	"purchase_order",
	"damage_report",
]);

// The wording of an email, edited in Settings: subject and body with
// {placeholders} filled in when it's sent. The parts katasync lays out (the
// damage list, attachments) stay in code. No row means the default wording
// (src/purchasing/email-templates.ts).
export const emailTemplates = pgTable(
	"email_templates",
	{
		kind: emailTemplateKind().primaryKey(),
		subject: text().notNull(),
		body: text().notNull(),
		updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check("email_templates_subject_given", sql`btrim(${t.subject}) <> ''`),
		check("email_templates_body_given", sql`btrim(${t.body}) <> ''`),
	],
);

// Problems dismissed on Diagnostics. `key` names the thing (see
// src/diagnostics/dismissals.ts). It stays hidden while its error reads the
// same, and shows again once the error changes.
export const dismissals = pgTable("dismissals", {
	key: text().primaryKey(),
	error: text().notNull(),
	dismissedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// Each marketplace's account standing as last read from it
// (src/markets/standing.ts), so Markets and the sidebar show it without
// waiting on four APIs. `standing` is the last answer the marketplace gave
// (null until it gives one); a failed check leaves it and records why in
// `error`, so a passing outage never hides a real problem or invents one.
export const marketStanding = pgTable("market_standing", {
	market: channel().primaryKey(),
	standing: jsonb().$type<Standing>(),
	checkedAt: timestamp({ withTimezone: true }),
	error: text(),
	erroredAt: timestamp({ withTimezone: true }),
});

// Which folder a marketplace email sits in: orders (sold, ship, cancel),
// returns (return requests, refunds), violations (policy, listings removed,
// account health), updates (payouts, news, the rest). Sorted by mail_rules
// (src/inbox/rules.ts); staff can move one. Important is apart from this.
export const marketEmailFolder = pgEnum("market_email_folder", [
	"orders",
	"returns",
	"violations",
	"updates",
]);

// Emails from the marketplaces mailbox (MARKETPLACE_INBOX). Kept apart from
// po_emails so a marketplace notice can never land in purchasing's To file.
export const marketEmails = pgTable(
	"market_emails",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		// The email's Message-ID header, so reading it twice keeps one row.
		messageId: text().notNull(),
		// Which marketplace sent it, by its sender; null for anyone else.
		market: channel(),
		folder: marketEmailFolder().notNull(),
		// When someone moved it to its folder. Until then the rules may move it
		// as they change; after, they never do.
		relabelledAt: timestamp({ withTimezone: true }),
		// Needs someone, whatever its folder.
		important: boolean().notNull().default(false),
		// Needs someone now: shown red in Important. Always important too.
		critical: boolean().notNull().default(false),
		// When someone marked it important, critical, or neither, as
		// relabelledAt is for its folder: the rules leave it after.
		importanceSetAt: timestamp({ withTimezone: true }),
		// When someone was done with it. Undone by clearing it.
		doneAt: timestamp({ withTimezone: true }),
		// When it was read: opened, marked, or arriving read by a rule. Null
		// is unread.
		readAt: timestamp({ withTimezone: true }),
		fromAddress: text().notNull(),
		// Microsoft vouched the sender owns fromAddress's domain (its
		// Authentication-Results: compauth or aligned DMARC passed). Only
		// asked of mail from no marketplace or Amazon; false when not known.
		senderAuthenticated: boolean().notNull().default(false),
		// When its headers were read for senderAuthenticated. Null is never
		// asked, which a sweep goes back for (src/inbox/market-mail/senders.ts).
		senderCheckedAt: timestamp({ withTimezone: true }),
		fromName: text(),
		// Every To and Cc address, lowercased.
		recipients: text().array().notNull(),
		subject: text().notNull(),
		// Plain text, as Outlook renders it.
		body: text().notNull(),
		voicemail: jsonb().$type<VoicemailState>(),
		// The email as sent, as on po_emails.
		bodyHtml: text(),
		receivedAt: timestamp({ withTimezone: true }).notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("market_emails_message_id").on(t.messageId),
		index("market_emails_open_idx")
			.on(t.folder, t.receivedAt)
			.where(sql`${t.doneAt} is null`),
		check(
			"market_emails_critical_is_important",
			sql`not ${t.critical} or ${t.important}`,
		),
		check(
			"market_emails_voicemail_state",
			sql`${t.voicemail} is null or coalesce(
			jsonb_typeof(${t.voicemail}) = 'object' and case ${t.voicemail}->>'state'
				when 'pending' then true
				when 'processing' then jsonb_typeof(${t.voicemail}->'token') = 'string' and jsonb_typeof(${t.voicemail}->'startedAt') = 'string'
				when 'ready' then length(${t.voicemail}->>'title') > 0 and length(${t.voicemail}->>'summary') > 0 and ${t.voicemail}->>'level' in ('normal', 'important', 'critical') and jsonb_typeof(${t.voicemail}->'orderIds') = 'array' and jsonb_typeof(${t.voicemail}->'productIds') = 'array'
				when 'review' then length(${t.voicemail}->>'reason') > 0
				when 'dismissed' then length(${t.voicemail}->>'reason') > 0
				else false end, false)`,
		),
	],
);

// The rules that sort marketplace emails, in order (src/inbox/rules.ts).
// Each moves to a folder, marks important or critical, or both.
export const mailRules = pgTable(
	"mail_rules",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		// Smaller runs first; the first rule that moves an email decides.
		position: integer().notNull(),
		name: text().notNull(),
		// all: every condition must hold; any: one is enough.
		match: text().$type<"all" | "any">().notNull().default("all"),
		// Checked by ruleSchema where they're written.
		conditions: jsonb().$type<Condition[]>().notNull(),
		folder: marketEmailFolder(),
		important: boolean().notNull().default(false),
		// Marks critical; always marks important too.
		critical: boolean().notNull().default(false),
		// Matching emails arrive read. Only on arrival: read is staff's, so
		// changing rules never marks mail read or unread.
		markRead: boolean().notNull().default(false),
		// Matching emails arrive done (and read): nothing for anyone to do.
		// Only on arrival, as markRead.
		markDone: boolean().notNull().default(false),
		// Who wrote it last: staff on the page, or Claude over MCP.
		by: text().$type<"staff" | "claude">().notNull().default("staff"),
		updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			"mail_rules_does_something",
			sql`${t.folder} is not null or ${t.important} or ${t.markRead} or ${t.markDone}`,
		),
		check("mail_rules_by_known", sql`${t.by} in ('staff', 'claude')`),
		check("mail_rules_match_known", sql`${t.match} in ('all', 'any')`),
		check(
			"mail_rules_critical_is_important",
			sql`not ${t.critical} or ${t.important}`,
		),
		check(
			"mail_rules_has_conditions",
			sql`jsonb_array_length(${t.conditions}) > 0`,
		),
	],
);

// Files attached to a marketplace email. Over the size kept, name and size
// only.
export const marketEmailAttachments = pgTable(
	"market_email_attachments",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		emailId: integer()
			.notNull()
			.references(() => marketEmails.id),
		filename: text().notNull(),
		contentType: text().notNull(),
		size: integer().notNull(),
		data: bytea(),
		// As on po_email_attachments.
		contentId: text(),
	},
	(t) => [index("market_email_attachments_email_idx").on(t.emailId)],
);

// The last time each mailbox was read, and why the latest try failed if it
// did, so a mailbox katasync can't reach shows as broken rather than empty.
export const mailboxChecks = pgTable(
	"mailbox_checks",
	{
		mailbox: text().primaryKey(),
		checkedAt: timestamp({ withTimezone: true }),
		// The last sweep that read every email; the next sweep looks back
		// from a day before it, so mail missed in an outage or an email that
		// kept failing is read whenever the sweep can.
		sweptAt: timestamp({ withTimezone: true }),
		error: text(),
		erroredAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		check(
			"mailbox_checks_known",
			sql`${t.mailbox} in ('purchasing', 'marketplaces')`,
		),
	],
);

// A picture or file sent with a buyer message. kind is eBay's (IMAGE, PDF,
// DOC, TXT), TikTok's (IMAGE, VIDEO), or, for an Amazon email's file, image
// when it's a picture. Ones katasync sent before may still carry the fileId
// and externalId they were sent with; nothing reads them.
export type BuyerMedia = {
	kind: string;
	name: string;
	url: string;
};

// Where a reply of ours stands (src/buyers/states.ts). Replies read back
// from a marketplace are delivered; the rest are from when katasync sent
// them itself: sending (outcome never known), sent (Resend took it),
// failed (it didn't go, and why), unconfirmed (no one could tell).
export const buyerReplyStatus = pgEnum("buyer_reply_status", [
	"sending",
	"sent",
	"delivered",
	"failed",
	"unconfirmed",
]);

// A conversation with one buyer on a marketplace, read in by
// src/buyers. Amazon's come from its relay emails in the marketplaces
// mailbox; eBay's from its Message API.
export const buyerThreads = pgTable(
	"buyer_threads",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		market: channel().notNull(),
		// The marketplace's own key for it: Amazon's relay address for the
		// buyer (lowercased), eBay's conversation ID.
		externalId: text().notNull(),
		buyerName: text(),
		subject: text().notNull(),
		// The order it's about as the marketplace named it (its order ID), so
		// it finds the order once that syncs, whichever arrives first.
		orderRef: text(),
		// The listing it's about (eBay's item ID).
		itemRef: text(),
		// The latest message the marketplace listed when the whole
		// conversation was last read (eBay), so one that hasn't changed isn't
		// read again. Our own sends never set it.
		readLatestId: text(),
		// When someone was done with it without a reply. A new message from
		// the buyer opens it again.
		doneAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("buyer_threads_market_external_id").on(t.market, t.externalId),
	],
);

// One message in a thread: the buyer's, or one of ours. Ours carry how
// sending went; the database refuses a status without what it needs.
export const buyerMessages = pgTable(
	"buyer_messages",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		threadId: integer()
			.notNull()
			.references(() => buyerThreads.id),
		fromBuyer: boolean().notNull(),
		// The marketplace's ID: the email's Message-ID, or eBay's or
		// TikTok's message ID. Reading one twice keeps one row.
		externalId: text(),
		body: text().notNull(),
		at: timestamp({ withTimezone: true }).notNull(),
		// The email it came in as (Amazon).
		marketEmailId: integer().references(() => marketEmails.id),
		// Pictures and files sent with it: eBay's, where eBay hosts them;
		// an Amazon email's, as kept with the email.
		media: jsonb().$type<BuyerMedia[]>().notNull().default([]),
		// Ours only, from here down.
		status: buyerReplyStatus(),
		// Each of ours has one; the ones katasync sent used it so a retry
		// never sent twice.
		requestKey: uuid(),
		error: text(),
		statusAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		uniqueIndex("buyer_messages_thread_external_id")
			.on(t.threadId, t.externalId)
			.where(sql`${t.externalId} is not null`),
		uniqueIndex("buyer_messages_request_key")
			.on(t.requestKey)
			.where(sql`${t.requestKey} is not null`),
		uniqueIndex("buyer_messages_market_email")
			.on(t.marketEmailId)
			.where(sql`${t.marketEmailId} is not null`),
		index("buyer_messages_thread_at_idx").on(t.threadId, t.at),
		check(
			"buyer_messages_status_is_ours",
			sql`${t.fromBuyer} = (${t.status} is null)`,
		),
		check(
			"buyer_messages_ours_have_key",
			sql`${t.fromBuyer} or (${t.requestKey} is not null and ${t.statusAt} is not null)`,
		),
		check(
			"buyer_messages_theirs_have_id",
			sql`not ${t.fromBuyer} or ${t.externalId} is not null`,
		),
		check(
			"buyer_messages_gone_has_id",
			sql`${t.status} is null or ${t.status} not in ('sent', 'delivered') or ${t.externalId} is not null`,
		),
		check(
			"buyer_messages_failed_says_why",
			sql`(${t.status} in ('failed', 'unconfirmed')) = (${t.error} is not null)`,
		),
	],
);

// What katasync reads from a marketplace, each on its own schedule. A
// channel's health is per feed, so a clean orders pass can't hide that its
// returns failed. Which feeds a channel has: src/diagnostics/feed-health.ts.
export const syncFeed = pgEnum("sync_feed", [
	"orders",
	"listings",
	"stock",
	"returns",
	"messages",
	"charges",
	"tracking",
	"cases",
	"disputes",
]);

// How a feed's latest counted attempt went. ok: all of it was read, up to
// now. partial: it was read, but some items went wrong (problems > 0).
// catching_up: what it read was fine, but it's still reading its way back
// up to now after an outage; never ok until it gets there. failed: it
// couldn't be read; stays failed until the same feed reads again. pending:
// the marketplace hasn't got it ready yet (Amazon's report).
export const feedState = pgEnum("feed_state", [
	"ok",
	"partial",
	"catching_up",
	"failed",
	"pending",
]);

// One row per channel and feed, kept current by every attempt
// (src/diagnostics/feed-record.ts). Times are when the attempt started, so
// what's known is true as of then. The checks keep each state's fields
// consistent, spelling out "is not null" since a check passes on null; the
// transitions are in src/diagnostics/feed-health.ts.
export const feedHealth = pgTable(
	"feed_health",
	{
		channel: channel().notNull(),
		feed: syncFeed().notNull(),
		state: feedState().notNull(),
		attemptedAt: timestamp({ withTimezone: true }).notNull(),
		// The latest attempt that read what it set out to (ok, partial, or
		// catching_up).
		succeededAt: timestamp({ withTimezone: true }),
		// Where reading has got to, in the marketplace's own time: the next
		// pass resumes a little before it. What's verified stops earlier at
		// any open gap (feed_gaps).
		readThrough: timestamp({ withTimezone: true }),
		problems: integer().notNull().default(0),
		// Items the feed leaves out on purpose (a variant Shopify doesn't track
		// stock for): counted apart from problems, so they never make it partial.
		excluded: integer().notNull().default(0),
		// Why it failed, or the first problem of a read with problems.
		detail: text(),
		// When the current run of failures began.
		failingSince: timestamp({ withTimezone: true }),
	},
	(t) => [
		primaryKey({ columns: [t.channel, t.feed] }),
		check(
			"feed_health_ok",
			sql`${t.state} <> 'ok' or (${t.problems} = 0 and ${t.detail} is null and ${t.failingSince} is null and ${t.succeededAt} is not null and ${t.succeededAt} = ${t.attemptedAt})`,
		),
		check(
			"feed_health_partial",
			sql`${t.state} <> 'partial' or (${t.problems} > 0 and ${t.detail} is not null and ${t.failingSince} is null and ${t.succeededAt} is not null and ${t.succeededAt} = ${t.attemptedAt})`,
		),
		check(
			"feed_health_catching_up",
			sql`${t.state} <> 'catching_up' or (${t.readThrough} is not null and ${t.readThrough} < ${t.attemptedAt} and (${t.problems} = 0) = (${t.detail} is null) and ${t.failingSince} is null and ${t.succeededAt} is not null and ${t.succeededAt} = ${t.attemptedAt})`,
		),
		check(
			"feed_health_failed",
			sql`${t.state} <> 'failed' or (${t.problems} = 0 and ${t.detail} is not null and ${t.failingSince} is not null and ${t.failingSince} <= ${t.attemptedAt} and (${t.succeededAt} is null or ${t.succeededAt} < ${t.failingSince}))`,
		),
		check(
			"feed_health_pending",
			sql`${t.state} <> 'pending' or (${t.problems} = 0 and ${t.detail} is null and ${t.failingSince} is null)`,
		),
		check(
			"feed_health_read_after_success",
			sql`${t.readThrough} is null or ${t.succeededAt} is not null`,
		),
	],
);

// Why part of a feed isn't verified though reading went past it. unsaved:
// records read there that couldn't be saved (a return for an order
// katasync doesn't have, a Shopify return too big for one read). Each pass
// reads it again, and it closes once a read of it saves everything.
// unread: a stretch no regular pass can reach (Amazon's report only goes
// back 60 days); a history import that covers it closes it.
export const feedGapKind = pgEnum("feed_gap_kind", ["unsaved", "unread"]);

// Open gaps only: a closed one is deleted. A feed with one open isn't ok.
export const feedGaps = pgTable(
	"feed_gaps",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		channel: channel().notNull(),
		feed: syncFeed().notNull(),
		kind: feedGapKind().notNull(),
		// In the marketplace's own time, as its search goes by.
		from: timestamp({ withTimezone: true }).notNull(),
		until: timestamp({ withTimezone: true }).notNull(),
		detail: text().notNull(),
		openedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique("feed_gaps_span").on(t.channel, t.feed, t.kind, t.from, t.until),
		check("feed_gaps_ordered", sql`${t.from} <= ${t.until}`),
	],
);

// The last time each marketplace's buyer messages were read in full, and why
// the latest try failed if it did, so a source katasync can't reach shows as
// broken rather than quiet. Amazon's is the marketplaces mailbox's check.
export const buyerMessageChecks = pgTable("buyer_message_checks", {
	market: channel().primaryKey(),
	checkedAt: timestamp({ withTimezone: true }),
	// Read back to here; the next read starts a little before it.
	readThrough: timestamp({ withTimezone: true }),
	error: text(),
	erroredAt: timestamp({ withTimezone: true }),
});
