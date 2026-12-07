import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "#/db/client";
import { productGroups, products } from "#/db/schema";
import { ProductError } from "./errors";
import { mergedAway } from "./merged";

// Variant groups: products shown together as one family, each told apart by
// its label. Membership goes by the group's name, so one call makes a group,
// joins one, moves between two, or leaves, and calling again with what it
// returned as `before` undoes it. A group lives while it has a product: the
// last one leaving deletes it, and undo makes it again by name. Names match
// in any capitals, so a group can't be split by a typo, and the database
// holds one group per name that way (product_groups_name_idx).
//
// An archived product can leave a group but not join one, except by undo
// putting it back where it was. A merged product can do neither: it's only
// a record now, and unmerging puts its group back itself.
//
// No two variants of a group share a label (products_group_variant_idx);
// it's checked first here for the message, and the index holds it against
// anything else. Products are locked, then every group the call touches,
// lowest id first, so two calls trading products between the same groups
// can't deadlock, and a group can't be deleted under a product joining it.

export type Membership = { group: string; variantName: string | null } | null;

export type GroupChange = {
	productId: number;
	// null takes it out of its group, and clears its label.
	group: string | null;
	// Left out, it keeps the label it has.
	variantName?: string | null;
};

export type GroupResult = {
	productId: number;
	sku: string;
	before: Membership;
	after: Membership;
};

const lower = (s: string) => s.toLowerCase();

export async function setVariantGroups(
	db: Db,
	changes: GroupChange[],
	// Putting back each product's `before`, as an earlier call returned it.
	{ undoing = false }: { undoing?: boolean } = {},
): Promise<GroupResult[]> {
	if (changes.length === 0) throw new ProductError("No products to group");
	const ids = changes.map((c) => c.productId);
	if (new Set(ids).size !== ids.length)
		throw new ProductError("A product appears twice");
	const wanted = changes.map((c) => ({
		productId: c.productId,
		group: c.group?.trim() ?? null,
		variantName:
			c.variantName === undefined ? undefined : c.variantName?.trim() || null,
	}));
	for (const c of wanted) {
		if (c.group === "") throw new ProductError("A group needs a name");
		if (c.group === null && c.variantName)
			throw new ProductError(
				"Only a product in a group has a variant name; give it a group too",
			);
	}

	return db.transaction(async (tx) => {
		const locked = await tx
			.select({
				id: products.id,
				sku: products.sku,
				groupId: products.groupId,
				variantName: products.variantName,
				archivedAt: products.archivedAt,
				mergedIntoId: products.mergedIntoId,
			})
			.from(products)
			.where(inArray(products.id, ids))
			.orderBy(products.id)
			.for("update");
		const byId = new Map(locked.map((p) => [p.id, p]));
		if (locked.length !== ids.length) throw new ProductError("No such product");
		for (const p of locked) {
			const merged = await mergedAway(tx, p);
			if (merged)
				throw new ProductError(`${merged.said}; group ${merged.into} instead`);
		}

		// One per name in any capitals, as first written in the call.
		const firstWritten = new Map<string, string>();
		for (const c of wanted)
			if (c.group !== null && !firstWritten.has(lower(c.group)))
				firstWritten.set(lower(c.group), c.group);
		const names = [...firstWritten.values()];
		const oldIds = [
			...new Set(
				locked.flatMap((p) => (p.groupId === null ? [] : [p.groupId])),
			),
		];
		const conditions = [
			...(oldIds.length > 0 ? [inArray(productGroups.id, oldIds)] : []),
			...(names.length > 0
				? [
						inArray(
							sql`lower(${productGroups.name})`,
							names.map((n) => lower(n)),
						),
					]
				: []),
		];
		const groups =
			conditions.length === 0
				? []
				: await tx
						.select({ id: productGroups.id, name: productGroups.name })
						.from(productGroups)
						.where(or(...conditions))
						.orderBy(productGroups.id)
						.for("update");
		const nameOf = new Map(groups.map((g) => [g.id, g.name]));

		// The group each name means, in any capitals, else a new one. Keyed in
		// lower case, so two capitals in one call mean the same group.
		const target = new Map<string, { id: number; name: string }>();
		for (const name of names) {
			let found = groups.find((g) => lower(g.name) === lower(name));
			if (!found) {
				// Made at the same moment by another call, in any capitals, it's
				// that one.
				const { rows } = (await tx.execute(sql`
					insert into ${productGroups} (name) values (${name})
					on conflict ((lower(btrim(name))))
					do update set name = ${productGroups}.name
					returning id, name`)) as unknown as {
					rows: { id: number; name: string }[];
				};
				found = rows[0];
				nameOf.set(found.id, found.name);
			}
			target.set(lower(name), found);
		}

		const plan = wanted.map((c) => {
			const product = byId.get(c.productId);
			if (!product) throw new ProductError("No such product");
			const group =
				c.group === null ? null : (target.get(lower(c.group)) ?? null);
			const variantName =
				group === null
					? null
					: c.variantName === undefined
						? product.variantName
						: c.variantName;
			return { product, group, variantName };
		});

		// Undo puts an archived product back only once it's out of any group,
		// as leaving left it.
		for (const { product, group } of plan)
			if (
				group &&
				group.id !== product.groupId &&
				product.archivedAt &&
				!(undoing && product.groupId === null)
			)
				throw new ProductError(
					`${product.sku} is archived; restore it before grouping it`,
				);

		// Every label each group will hold, so two can't end up the same.
		const targetIds = [
			...new Set(plan.flatMap((p) => (p.group ? [p.group.id] : []))),
		];
		const staying =
			targetIds.length === 0
				? []
				: await tx
						.select({
							sku: products.sku,
							groupId: products.groupId,
							variantName: products.variantName,
						})
						.from(products)
						.where(
							and(
								inArray(products.groupId, targetIds),
								notInArray(products.id, ids),
							),
						);
		const labels = new Map<string, string>();
		for (const row of [
			...staying,
			...plan.map((p) => ({
				sku: p.product.sku,
				groupId: p.group?.id ?? null,
				variantName: p.variantName,
			})),
		]) {
			if (row.groupId === null || row.variantName === null) continue;
			const key = `${row.groupId}:${lower(row.variantName)}`;
			const taken = labels.get(key);
			if (taken)
				throw new ProductError(
					`${nameOf.get(row.groupId)} already has a variant called ${row.variantName} (${taken}); give ${row.sku} another`,
				);
			labels.set(key, row.sku);
		}

		// Labels clear first, so two variants trading labels don't meet on
		// the unique index halfway.
		await tx
			.update(products)
			.set({ variantName: null })
			.where(inArray(products.id, ids));
		for (const { product, group, variantName } of plan)
			await tx
				.update(products)
				.set({ groupId: group?.id ?? null, variantName })
				.where(eq(products.id, product.id));

		const emptied = oldIds.filter((id) => !targetIds.includes(id));
		if (emptied.length > 0)
			await tx
				.delete(productGroups)
				.where(
					and(
						inArray(productGroups.id, emptied),
						sql`not exists (select 1 from ${products} where ${products.groupId} = ${productGroups.id})`,
					),
				);

		return plan.map(({ product, group, variantName }) => ({
			productId: product.id,
			sku: product.sku,
			before:
				product.groupId === null
					? null
					: {
							group: nameOf.get(product.groupId) ?? "",
							variantName: product.variantName,
						},
			after: group === null ? null : { group: group.name, variantName },
		}));
	});
}

// Renames a group. Refused when another group has the name in any capitals.
export async function renameVariantGroup(
	db: Db,
	groupId: number,
	name: string,
): Promise<{ before: string; after: string }> {
	const next = name.trim();
	if (next === "") throw new ProductError("A group needs a name");
	return db.transaction(async (tx) => {
		const [group] = await tx
			.select({ name: productGroups.name })
			.from(productGroups)
			.where(eq(productGroups.id, groupId))
			.for("update");
		if (!group) throw new ProductError("No such group");
		const [taken] = await tx
			.select({ name: productGroups.name })
			.from(productGroups)
			.where(
				and(
					sql`lower(${productGroups.name}) = ${lower(next)}`,
					sql`${productGroups.id} <> ${groupId}`,
				),
			);
		if (taken)
			throw new ProductError(`There's already a group called ${taken.name}`);
		await tx
			.update(productGroups)
			.set({ name: next })
			.where(eq(productGroups.id, groupId));
		return { before: group.name, after: next };
	});
}

// The group a name means, as setVariantGroups finds it.
export async function groupNamed(db: Db, name: string) {
	const rows = await db
		.select({ id: productGroups.id, name: productGroups.name })
		.from(productGroups)
		.where(sql`lower(${productGroups.name}) = ${lower(name.trim())}`);
	const group =
		rows.find((g) => g.name === name.trim()) ?? rows[0] ?? undefined;
	if (!group) throw new ProductError(`No variant group called ${name}`);
	return group;
}

// Whether a label is free in a group, for edits that set one product's
// label alone (updateProductDetails).
export async function assertLabelFree(
	db: Db,
	groupId: number,
	productId: number,
	variantName: string,
) {
	const taken = await labelTaken(db, groupId, productId, variantName);
	if (taken) throw new ProductError(taken);
}

// Why another product of the group holds the label, or null when none does.
export async function labelTaken(
	db: Db,
	groupId: number,
	productId: number,
	variantName: string,
): Promise<string | null> {
	const [taken] = await db
		.select({ sku: products.sku, group: productGroups.name })
		.from(products)
		.innerJoin(productGroups, eq(productGroups.id, products.groupId))
		.where(
			and(
				eq(products.groupId, groupId),
				sql`${products.id} <> ${productId}`,
				sql`lower(${products.variantName}) = ${lower(variantName)}`,
			),
		);
	return taken
		? `${taken.group} already has a variant called ${variantName} (${taken.sku})`
		: null;
}
