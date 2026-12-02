import { createServerFn } from "@tanstack/react-start";
import { type } from "arktype";
import { and, eq } from "drizzle-orm";
import { getDb } from "#/db/client";
import { locations } from "#/db/schema";
import { assembleKits, disassembleKits, LedgerError } from "#/inventory/ledger";
import { isOurs } from "#/inventory/locations";
import { moveToProduct } from "#/inventory/product-moves";
import { setRecipe } from "#/inventory/recipes";
import { createWholeSet } from "#/inventory/whole-sets";
import { deleteProduct } from "#/products/archive";
import { ProductError, updateProductDetails } from "#/products/details";
import { renameVariantGroup, setVariantGroups } from "#/products/groups";
import { refreshProducts } from "#/products/refresh";
import { pushProductsNow } from "#/stock-push/on-change";

// What staff change about a product on its page. Each calls the same core
// function as Claude's tool for it, so the checks and refusals are the same.

// A photo given, as updateProductDetails takes it: whose choice it is only
// with the photo.
function imageEdit(imageUrl?: string | null, imageByHand?: boolean) {
	if (imageUrl === undefined) {
		if (imageByHand !== undefined)
			throw new ProductError("Whose photo it is needs the photo with it");
		return {};
	}
	return imageByHand === undefined ? { imageUrl } : { imageUrl, imageByHand };
}

// Only the given fields change; null clears one (src/products/details.ts).
export const updateProduct = createServerFn({ method: "POST" })
	.validator(
		type({
			productId: "number.integer > 0",
			"name?": "string > 0",
			"variantName?": "string | null",
			"category?": "string | null",
			"barcode?": "string | null",
			"imageUrl?": "string | null",
			// Only undo says false, putting back a photo a listing gave.
			"imageByHand?": "boolean",
			"unitCost?": "number >= 0 | null",
			// When the cost was set, for undo putting an earlier one back.
			"unitCostSetAt?": "string.date.iso",
			"weightOz?": "number > 0 | null",
			"lengthIn?": "number > 0 | null",
			"widthIn?": "number > 0 | null",
			"heightIn?": "number > 0 | null",
		}),
	)
	.handler(
		async ({
			data: { productId, unitCostSetAt, imageUrl, imageByHand, ...rest },
		}) => {
			const details = { ...rest, ...imageEdit(imageUrl, imageByHand) };
			const { unitCost } = details;
			if (unitCostSetAt === undefined)
				await updateProductDetails(getDb(), productId, details);
			else if (typeof unitCost === "number")
				await updateProductDetails(getDb(), productId, {
					...details,
					unitCost,
					unitCostSetAt: new Date(unitCostSetAt),
				});
			else throw new ProductError("A cost's date needs the cost with it");
		},
	);

// Takes each product's name, photo, barcode, and variant name from its
// primary-store listing (src/products/refresh.ts). Each answers on its own,
// with the edit that undoes it.
export const refreshFromListings = createServerFn({ method: "POST" })
	.validator(type({ skus: type("string > 0").array().atLeastLength(1) }))
	.handler(async ({ data }) => refreshProducts(getDb(), data.skus));

// Puts back what refreshes changed, each product's edit as its refresh
// answered it.
export const undoRefreshes = createServerFn({ method: "POST" })
	.validator(
		type({
			undos: type({
				productId: "number.integer > 0",
				edit: {
					"name?": "string > 0",
					"variantName?": "string | null",
					"barcode?": "string | null",
					"imageUrl?": "string | null",
					"imageByHand?": "boolean",
				},
			})
				.array()
				.atLeastLength(1),
		}),
	)
	.handler(async ({ data }) => {
		const db = getDb();
		for (const { productId, edit } of data.undos) {
			const { imageUrl, imageByHand, ...rest } = edit;
			await updateProductDetails(db, productId, {
				...rest,
				...imageEdit(imageUrl, imageByHand),
			});
		}
	});

// Replaces what a kit or tool set is made of, the whole list at once. A tool
// set sells as its parts, so channels get what it can sell now.
export const setProductParts = createServerFn({ method: "POST" })
	.validator(
		type({
			productId: "number.integer > 0",
			parts: type({
				productId: "number.integer > 0",
				quantity: "number.integer > 0",
			})
				.array()
				.atLeastLength(1),
		}),
	)
	.handler(async ({ data }) => {
		const db = getDb();
		await setRecipe(db, data.productId, data.parts);
		await pushProductsNow(db, [data.productId]);
	});

// Gives a tool set its whole sets: the set as it comes boxed, sold before
// its loose parts (src/inventory/whole-sets.ts). Returns their SKU, the
// one it already has when it has one.
export const addWholeSet = createServerFn({ method: "POST" })
	.validator(type({ productId: "number.integer > 0" }))
	.handler(async ({ data }) => {
		const { sku } = await createWholeSet(getDb(), data.productId);
		return { sku };
	});

// Builds kits from their parts on one of our shelves, or takes them apart.
// Returns the batch, for undo.
export const convertKits = createServerFn({ method: "POST" })
	.validator(
		type({
			productId: "number.integer > 0",
			direction: "'assemble' | 'disassemble'",
			quantity: "number.integer > 0",
			locationId: "number.integer > 0",
		}),
	)
	.handler(async ({ data }) => {
		const db = getDb();
		const [ours] = await db
			.select({ id: locations.id })
			.from(locations)
			.where(and(eq(locations.id, data.locationId), isOurs));
		if (!ours) throw new LedgerError("Kits are built on our own shelves");
		const input = {
			kitProductId: data.productId,
			quantity: data.quantity,
			locationId: data.locationId,
		};
		const { batchId } =
			data.direction === "assemble"
				? await assembleKits(db, input)
				: await disassembleKits(db, input);
		return { batchId };
	});

// Refused, saying why, when it has any history (src/products/archive.ts).
export const deleteProductNow = createServerFn({ method: "POST" })
	.validator(type({ sku: "string > 0" }))
	.handler(async ({ data }) => deleteProduct(getDb(), data.sku));

// Puts products in a variant group by name, or out of theirs with null
// (src/products/groups.ts). Returns each one's before, for undo.
export const setVariantGroupsNow = createServerFn({ method: "POST" })
	.validator(
		type({
			changes: type({
				productId: "number.integer > 0",
				group: "string | null",
				"variantName?": "string | null",
			})
				.array()
				.atLeastLength(1),
		}),
	)
	.handler(async ({ data }) => setVariantGroups(getDb(), data.changes));

export const renameVariantGroupNow = createServerFn({ method: "POST" })
	.validator(type({ groupId: "number.integer > 0", name: "string > 0" }))
	.handler(async ({ data }) =>
		renameVariantGroup(getDb(), data.groupId, data.name),
	);

// Moves units booked under this product to the one they really are, on one
// of our shelves (src/inventory/product-moves.ts). Returns the batch, for
// undo.
export const moveToProductNow = createServerFn({ method: "POST" })
	.validator(
		type({
			fromProductId: "number.integer > 0",
			toProductId: "number.integer > 0",
			locationId: "number.integer > 0",
			quantity: "number.integer > 0",
			reason: "string > 0",
		}),
	)
	.handler(async ({ data }) => {
		const { batchId } = await moveToProduct(getDb(), data);
		return { batchId };
	});
