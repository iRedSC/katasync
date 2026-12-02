import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "#/db/client";
import { assembleKits, disassembleKits } from "#/inventory/ledger";
import { setRecipe } from "#/inventory/recipes";
import { createWholeSet } from "#/inventory/whole-sets";
import {
	archiveProduct,
	deleteProduct,
	restoreProduct,
} from "#/products/archive";
import { ProductError, updateProductDetails } from "#/products/details";
import { setProductKind } from "#/products/kind";
import { renameProductSku } from "#/products/sku";
import { pushProductsNow } from "#/stock-push/on-change";
import type { StorePush } from "#/stock-push/push";
import { ourLocation, productBySku } from "./lookups";
import { json, WRITE } from "./tool-shapes";

// What channels refused when a parts or kind change was pushed to them.
const pushProblems = (pushed: StorePush[]) =>
	pushed.flatMap((p) => p.problems.map((problem) => `${p.store}: ${problem}`));

export function registerProductTools(server: McpServer, db: Db) {
	// Products and kits

	server.registerTool(
		"update_product",
		{
			description:
				"Changes a product's details. Only given fields change; null clears one. unit_cost is the average cost of one item of its stock, USD; receiving POs keeps it up to date. Setting it revalues what's on the shelf, and sales already made keep their cost. Weight in ounces and size in inches are what labels are bought with.",
			inputSchema: {
				sku: z.string(),
				name: z.string().optional(),
				variant_name: z
					.string()
					.nullable()
					.optional()
					.describe("Only for products in a group, e.g. 12 x 9 x 2"),
				category: z.string().nullable().optional(),
				barcode: z.string().nullable().optional(),
				unit_cost: z.number().min(0).nullable().optional(),
				weight_oz: z.number().positive().nullable().optional(),
				length_in: z.number().positive().nullable().optional(),
				width_in: z.number().positive().nullable().optional(),
				height_in: z.number().positive().nullable().optional(),
			},
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku, ...input }) => {
			const product = await productBySku(db, sku);
			return json(
				await updateProductDetails(db, product.id, {
					name: input.name,
					variantName: input.variant_name,
					category: input.category,
					barcode: input.barcode,
					unitCost: input.unit_cost,
					weightOz: input.weight_oz,
					lengthIn: input.length_in,
					widthIn: input.width_in,
					heightIn: input.height_in,
				}),
			);
		},
	);

	server.registerTool(
		"rename_product_sku",
		{
			description:
				"Changes a product's SKU, keeping its id and all its history, stock, listings, POs, and supplier terms. The old SKU becomes an alias (unless only capitals changed), so orders, listings, syncs, and imports using it still find the product. Refused when another product has new_sku in any capitals, archived or not, or as an alias. Its listings whose channel SKU now names it stop waiting in listing_sku_changes. Channels keep their own SKUs. Undo by renaming back; the SKU left behind then stays an alias.",
			inputSchema: { sku: z.string(), new_sku: z.string().min(1) },
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku, new_sku }) => {
			const product = await productBySku(db, sku);
			const r = await renameProductSku(db, product.id, new_sku);
			return json({
				sku: r.sku,
				was: r.was,
				alias_added: r.aliasAdded,
				aliases_dropped: r.aliasesDropped,
			});
		},
	);

	server.registerTool(
		"set_components",
		{
			description:
				"Replaces what a kit (pre-assembled) or tool set (bundle) is made of. Kits hold simple products; tool sets hold simple products or kits. Pushes the new stock to channels at once.",
			inputSchema: {
				sku: z.string(),
				components: z
					.array(
						z.object({
							sku: z.string(),
							quantity: z.number().int().positive(),
						}),
					)
					.min(1),
			},
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku, components }) => {
			const parent = await productBySku(db, sku);
			const parts = [];
			for (const c of components)
				parts.push({
					productId: (await productBySku(db, c.sku)).id,
					quantity: c.quantity,
				});
			await setRecipe(db, parent.id, parts);
			return json({
				sku,
				components,
				pushProblems: pushProblems(await pushProductsNow(db, [parent.id])),
			});
		},
	);

	server.registerTool(
		"set_product_kind",
		{
			description:
				"Converts a product to simple, kit (pre-assembled, own stock), or tool set (bundle: no stock of its own, sold as its parts). A kit or tool set needs its components in the same call (as set_components); simple drops them. A simple product's stock carries over as kits. Refused, saying what to settle first, when it's on an open PO or draft transfer, or a part of something that can't hold the new kind; becoming a tool set also needs nothing on any shelf or reserved, and no FBA listing. Pushes the new stock to channels at once. Call again with the old kind (and its parts) to undo.",
			inputSchema: {
				sku: z.string(),
				kind: z.enum(["simple", "kit", "bundle"]),
				components: z
					.array(
						z.object({
							sku: z.string(),
							quantity: z.number().int().positive(),
						}),
					)
					.min(1)
					.optional()
					.describe("Required for kit and bundle; not allowed for simple"),
			},
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku, kind, components }) => {
			const product = await productBySku(db, sku);
			let result: Awaited<ReturnType<typeof setProductKind>>;
			if (kind === "simple") {
				if (components)
					throw new ProductError("A simple product has no components");
				result = await setProductKind(db, product.id, { kind });
			} else {
				if (!components)
					throw new ProductError(`A ${kind} needs its components`);
				const parts = [];
				for (const c of components)
					parts.push({
						productId: (await productBySku(db, c.sku)).id,
						quantity: c.quantity,
					});
				result = await setProductKind(db, product.id, {
					kind,
					components: parts,
				});
			}
			return json({
				...result,
				components: components ?? [],
				pushProblems: pushProblems(await pushProductsNow(db, [product.id])),
			});
		},
	);

	server.registerTool(
		"archive_product",
		{
			description:
				"Archives a product no longer carried: it leaves product lists, pickers, reordering, counting, and listing matching, and its history stays. Refused, saying what to settle first, while a live listing sells it, any is on our shelves, an active kit or tool set holds it, or an open PO has it. restore_product undoes it.",
			inputSchema: { sku: z.string() },
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku }) => json(await archiveProduct(db, sku)),
	);

	server.registerTool(
		"restore_product",
		{
			description: "Carries an archived product again.",
			inputSchema: { sku: z.string() },
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku }) => json(await restoreProduct(db, sku)),
	);

	server.registerTool(
		"delete_product",
		{
			description:
				"Deletes a product that has no history (e.g. made by mistake), with its parts list, aliases, and supplier terms. Can't be undone. Refused, saying why, when it ever sold, moved stock, was counted, was on a PO, is a part of a kit or tool set, or listings sell it: archive it instead. Ask the user first.",
			inputSchema: { sku: z.string() },
			annotations: { ...WRITE, destructiveHint: true },
		},
		async ({ sku }) => json(await deleteProduct(db, sku)),
	);

	server.registerTool(
		"add_whole_sets",
		{
			description:
				"Gives a tool set (bundle) its whole sets: the set still boxed as one item, stocked apart from its loose parts. Makes a kit tied to the set (products.whole_set_of_id), built from the set's parts, and returns its SKU; a set that has one gets that SKU back and nothing changes. The set stays a bundle on the same listings. It starts with none on hand: put the boxes on the shelf with record_count on the returned SKU, or, when their parts were already received as parts, assemble_kits on it, which takes them out of the parts' stock. From then on the set can sell its boxes plus the sets its loose parts make, every order takes boxes first and parts for the rest, and boxes never count as stock of the parts. disassemble_kits opens boxes back into parts. The set's parts can't change while a box is on a shelf or promised to an order.",
			inputSchema: { sku: z.string().describe("The tool set") },
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ sku }) => {
			const set = await productBySku(db, sku);
			const whole = await createWholeSet(db, set.id);
			return json({ tool_set: set.sku, whole_sets_sku: whole.sku });
		},
	);

	for (const [name, direction] of [
		["assemble_kits", "assemble"],
		["disassemble_kits", "disassemble"],
	] as const)
		server.registerTool(
			name,
			{
				description:
					direction === "assemble"
						? "Builds kits from their parts on the shelf: the parts' stock goes down and the kit's goes up. Fails, changing nothing, if a part would go below zero. Returns a batch_id for undo_stock_change."
						: "Takes kits apart back into their parts, e.g. to free a part for an order. Returns a batch_id for undo_stock_change.",
				inputSchema: {
					sku: z.string().describe("The kit"),
					quantity: z.number().int().positive(),
					location: z
						.string()
						.optional()
						.describe("Needed only when there are several of our locations"),
				},
				annotations: WRITE,
			},
			async ({ sku, quantity, location }) => {
				const kit = await productBySku(db, sku);
				const input = {
					kitProductId: kit.id,
					quantity,
					locationId: await ourLocation(db, location),
					reference: "via Claude",
				};
				return json(
					direction === "assemble"
						? await assembleKits(db, input)
						: await disassembleKits(db, input),
				);
			},
		);
}
