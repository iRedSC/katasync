import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "#/db/client";
import type { PriceListPlan } from "#/purchasing/price-list-plan";
import {
	applyPriceList,
	MAX_PRICE_LIST_ROWS,
	previewPriceList,
	undoPriceListImport,
} from "#/purchasing/price-lists";
import { supplierByRef } from "#/purchasing/suppliers";
import { MAX_TIERS, setTiers, tierSpendOf } from "#/purchasing/tiers";
import { json, READ, WRITE } from "./tool-shapes";

// Supplier price lists (read the rules in src/purchasing/price-list-plan.ts)
// and spend toward suppliers' tiers.

const listInput = {
	supplier: z.string().describe("Code or name"),
	rows: z
		.array(
			z.object({
				supplier_sku: z.string(),
				description: z.string().nullable().optional(),
				cost: z
					.number()
					.min(0)
					.nullable()
					.describe("Per their unit, USD; null when the list gives none"),
				pack_size: z
					.number()
					.int()
					.positive()
					.nullable()
					.optional()
					.describe(
						"How many their unit holds, when the list says; null only when it doesn't (12 EA or CS/12 is 12)",
					),
				unit: z.string().nullable().optional(),
				msrp: z.number().min(0).nullable().optional(),
				sku: z
					.string()
					.nullable()
					.optional()
					.describe(
						"Our SKU: matches the row to that product outright. Only once checked, e.g. to accept a mismatch",
					),
			}),
		)
		.min(1)
		.max(MAX_PRICE_LIST_ROWS),
	skip: z
		.array(z.string())
		.default([])
		.describe("supplier_skus of rows to leave out"),
};

type ListInput = z.infer<z.ZodObject<typeof listInput>>;

const rowsOf = (input: ListInput) =>
	input.rows.map((r) => ({
		supplierSku: r.supplier_sku,
		description: r.description,
		cost: r.cost,
		packSize: r.pack_size,
		unit: r.unit,
		msrp: r.msrp,
		sku: r.sku,
	}));

// The plan, short: rows that change nothing are only counted.
function brief(plan: PriceListPlan) {
	const rows = plan.rows.filter((r) => r.kind !== "same");
	const of = <K extends (typeof rows)[number]["kind"]>(kind: K) =>
		rows.filter(
			(r): r is Extract<(typeof rows)[number], { kind: K }> => r.kind === kind,
		);
	return {
		unchanged: plan.rows.length - rows.length,
		changes: of("change").map((r) => ({
			sku: r.product.sku,
			supplier_sku: r.row.supplierSku,
			matched_by: r.matchedBy,
			before: r.before,
			after: r.after,
			percent: r.percent,
			...(r.warnings.length > 0 ? { warnings: r.warnings } : {}),
			...(r.skipped ? { skipped: true } : {}),
			...(r.row.msrp != null ? { msrp: r.row.msrp } : {}),
		})),
		mismatches: of("mismatch").map((r) => ({
			supplier_sku: r.row.supplierSku,
			sku: r.product.sku,
			why: r.why,
			ours: r.ours,
			pattern: r.pattern,
		})),
		unit_differs: of("unit").map((r) => ({
			supplier_sku: r.row.supplierSku,
			sku: r.product.sku,
			our_pack: r.ours,
			their_pack: r.theirs,
		})),
		not_sold: of("not_sold").map((r) => ({
			supplier_sku: r.row.supplierSku,
			sku: r.product.sku,
			why: r.why,
		})),
		not_in_catalog: of("unknown").map((r) => ({
			supplier_sku: r.row.supplierSku,
			description: r.row.description ?? null,
			...(r.candidates.length > 0 ? { could_be: r.candidates } : {}),
		})),
		refused: [...of("duplicate"), ...of("invalid")].map((r) => ({
			row: r.index + 1,
			supplier_sku: r.row.supplierSku,
			why: r.why,
		})),
		missing_from_list: plan.missing.map((m) => ({
			sku: m.sku,
			supplier_sku: m.supplierSku,
		})),
		patterns: plan.patterns,
	};
}

export function registerPriceListReadTools(server: McpServer, db: Db) {
	server.registerTool(
		"preview_price_list",
		{
			description:
				"Checks a supplier's price list against its terms and changes nothing. Pass the list's rows (parse a PDF yourself). Rows match by the supplier's part number, then by our SKU when they use ours. Reports price and part number changes (percent), mismatches (a part number that only looks like one of ours, with the pattern, e.g. CAN-* ↔ *-V1; ours is recorded differently; or another product has it), pack sizes that differ, products this supplier doesn't sell, rows matching nothing, products it sells that the list leaves out (likely discontinued), and bulk prices a new price passes. import_price_list applies it.",
			inputSchema: listInput,
			annotations: READ,
		},
		async (input) => {
			const { id } = await supplierByRef(db, input.supplier);
			return json(
				brief(
					await previewPriceList(db, {
						supplierId: id,
						rows: rowsOf(input),
						skip: input.skip,
					}),
				),
			);
		},
	);

	server.registerTool(
		"supplier_tier_spend",
		{
			description:
				"Spend with suppliers toward their tiers (set_supplier_tiers), in cents, over each one's period (a year from its first month, or rolling 12 months). Each PO line counts once, after discounts and PO credits, from the day its PO was sent: received is what came; on_order what sent POs still wait for, back orders included; spent is both; drafts are unsent, tool sets as the parts sending orders; unpriced counts lines with no price yet (counted as $0). A discount that came with a delivery comes off that delivery only. Cancelled POs, lines cut to 0, suggestions, and what a closed PO stopped waiting for don't count. Freight, duty and fees don't count (not_counted). pace: a year's spend extrapolated to its end (null for its first 30 days); rolling: the last 90 days at a yearly rate.",
			inputSchema: {
				supplier: z
					.string()
					.optional()
					.describe("Code or name; every supplier with tiers when left out"),
			},
			annotations: READ,
		},
		async ({ supplier }) => {
			const ids = supplier
				? [(await supplierByRef(db, supplier)).id]
				: ("with_tiers" as const);
			return json(await tierSpendOf(db, ids));
		},
	);
}

export function registerPriceListTools(server: McpServer, db: Db) {
	server.registerTool(
		"import_price_list",
		{
			description:
				"Applies a supplier's price list as preview_price_list reports it: every price and part number change, except rows in skip, in one batch, all or none. Nothing else applies: resolve a mismatch by giving the row our sku once checked. Draft lines at the old price move to the new one; prices set by hand stay, as does a line whose discount the new price can't carry (draft_lines_kept, with why). tier labels which list it is (e.g. Gold), so its prices can be traced. Returns import_id for undo_price_list_import.",
			inputSchema: {
				...listInput,
				tier: z.string().nullable().optional(),
				source: z
					.string()
					.nullable()
					.optional()
					.describe("Where the list came from, e.g. its file name"),
			},
			annotations: WRITE,
		},
		async (input) => {
			const { id } = await supplierByRef(db, input.supplier);
			const result = await applyPriceList(db, {
				supplierId: id,
				rows: rowsOf(input),
				skip: input.skip,
				tier: input.tier,
				source: input.source,
			});
			return json({
				import_id: result.importId,
				changed: result.changed,
				draft_lines_moved: result.draftLines,
				...(result.draftLinesKept.length > 0
					? { draft_lines_kept: result.draftLinesKept }
					: {}),
				...brief(result.plan),
			});
		},
	);

	server.registerTool(
		"undo_price_list_import",
		{
			description:
				"Puts back the part numbers and prices an import_price_list batch changed, and only the draft lines it moved. One changed again since is kept and listed (kept, draftLinesKept with why).",
			inputSchema: { import_id: z.number().int().positive() },
			annotations: WRITE,
		},
		async ({ import_id }) => json(await undoPriceListImport(db, import_id)),
	);

	server.registerTool(
		"set_supplier_tiers",
		{
			description:
				"Replaces a supplier's spend tiers (e.g. Gold at 80000 USD) and the period they're reached in: a year starting on the first of year_start_month (1 is a calendar year), or rolling 12 months. An empty list removes them. Returns what it had, to put back the same way. Read progress with supplier_tier_spend.",
			inputSchema: {
				supplier: z.string().describe("Code or name"),
				period: z.enum(["year", "rolling"]),
				year_start_month: z.number().int().min(1).max(12).default(1),
				tiers: z
					.array(
						z.object({
							name: z.string().min(1),
							amount: z.number().positive(),
						}),
					)
					.max(MAX_TIERS),
			},
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ supplier, period, year_start_month, tiers }) => {
			const { id } = await supplierByRef(db, supplier);
			const was = await setTiers(db, id, {
				period:
					period === "year"
						? { kind: "year", startMonth: year_start_month }
						: { kind: "rolling" },
				tiers,
			});
			return json({ supplier, period, tiers, was });
		},
	);
}
