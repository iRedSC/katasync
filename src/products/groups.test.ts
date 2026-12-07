import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "#/db/client";
import { auditEvents } from "#/db/identity-schema";
import * as schema from "#/db/schema";
import { createProduct, createTestDb } from "#/test/db";
import { updateProductDetails } from "./details";
import { renameVariantGroup, setVariantGroups } from "./groups";
import { mergeProducts } from "./merge/merge";

let db: Db;
let h9100: number;
let h9200: number;
let h9300: number;

beforeEach(async () => {
	db = await createTestDb();
	h9100 = await createProduct(db, "CAN-H9100", "simple");
	h9200 = await createProduct(db, "CAN-H9200", "simple");
	h9300 = await createProduct(db, "CAN-H9300", "simple");
});

const NYCOR = "Can-Am NyCor adapters";

const groups = () =>
	db
		.select({ id: schema.productGroups.id, name: schema.productGroups.name })
		.from(schema.productGroups)
		.orderBy(asc(schema.productGroups.id));

const memberships = async () =>
	Object.fromEntries(
		(
			await db
				.select({
					sku: schema.products.sku,
					group: schema.productGroups.name,
					variantName: schema.products.variantName,
				})
				.from(schema.products)
				.leftJoin(
					schema.productGroups,
					eq(schema.productGroups.id, schema.products.groupId),
				)
		).map((r) => [r.sku, r.group && { group: r.group, label: r.variantName }]),
	);

const groupAll = () =>
	setVariantGroups(db, [
		{ productId: h9100, group: NYCOR, variantName: "H9100" },
		{ productId: h9200, group: NYCOR, variantName: "H9200" },
		{ productId: h9300, group: NYCOR, variantName: "H9300" },
	]);

describe("variant groups", () => {
	test("one call makes a group from products, with their labels", async () => {
		const results = await groupAll();
		expect(await groups()).toMatchObject([{ name: NYCOR }]);
		expect(await memberships()).toEqual({
			"CAN-H9100": { group: NYCOR, label: "H9100" },
			"CAN-H9200": { group: NYCOR, label: "H9200" },
			"CAN-H9300": { group: NYCOR, label: "H9300" },
		});
		expect(results[0]).toEqual({
			productId: h9100,
			sku: "CAN-H9100",
			before: null,
			after: { group: NYCOR, variantName: "H9100" },
		});
	});

	test("joins a group in other capitals instead of making a second", async () => {
		await groupAll();
		const stray = await createProduct(db, "CAN-H9400", "simple");
		await setVariantGroups(db, [
			{
				productId: stray,
				group: "  can-am nycor ADAPTERS ",
				variantName: "H9400",
			},
		]);
		expect(await groups()).toHaveLength(1);
		expect((await memberships())["CAN-H9400"]).toEqual({
			group: NYCOR,
			label: "H9400",
		});
	});

	test("one call naming a new group in two capitals makes one group", async () => {
		const results = await setVariantGroups(db, [
			{ productId: h9100, group: "New Family", variantName: "Red" },
			{ productId: h9200, group: " new family", variantName: "Blue" },
		]);
		expect(await groups()).toMatchObject([{ name: "New Family" }]);
		expect(results.map((r) => r.after?.group)).toEqual([
			"New Family",
			"New Family",
		]);
		// And its labels are checked as one group's.
		await expect(
			setVariantGroups(db, [
				{ productId: h9300, group: "OTHER", variantName: "Red" },
				{ productId: h9100, group: "other", variantName: "red" },
			]),
		).rejects.toThrow("OTHER already has a variant called red");
	});

	test("the database holds one group per name in any capitals", async () => {
		await groupAll();
		await expect(
			db
				.insert(schema.productGroups)
				.values({ name: ` ${NYCOR.toUpperCase()}` }),
		).rejects.toThrow();
	});

	test("no two variants of a group share a label, in any capitals", async () => {
		await groupAll();
		const stray = await createProduct(db, "CAN-H9200-DUP", "simple");
		await expect(
			setVariantGroups(db, [
				{ productId: stray, group: NYCOR, variantName: "h9200" },
			]),
		).rejects.toThrow(
			`${NYCOR} already has a variant called h9200 (CAN-H9200)`,
		);
		// Nor within one call.
		await expect(
			setVariantGroups(db, [
				{ productId: stray, group: "Other", variantName: "A" },
				{ productId: h9100, group: "Other", variantName: "a" },
			]),
		).rejects.toThrow("already has a variant called a");
		// Nor by editing the label alone.
		await expect(
			updateProductDetails(db, h9300, { variantName: "H9100" }),
		).rejects.toThrow(`${NYCOR} already has a variant called H9100`);
		expect((await memberships())["CAN-H9200-DUP"]).toBeNull();
		expect(await groups()).toHaveLength(1);
	});

	test("the database holds the label rule against any other writer", async () => {
		await groupAll();
		await expect(
			db
				.update(schema.products)
				.set({ variantName: "h9100" })
				.where(eq(schema.products.id, h9200)),
		).rejects.toThrow();
	});

	test("two variants can trade labels in one call", async () => {
		await groupAll();
		await setVariantGroups(db, [
			{ productId: h9100, group: NYCOR, variantName: "H9200" },
			{ productId: h9200, group: NYCOR, variantName: "H9100" },
		]);
		expect(await memberships()).toMatchObject({
			"CAN-H9100": { label: "H9200" },
			"CAN-H9200": { label: "H9100" },
		});
	});

	test("left out, a label stays; leaving a group clears it", async () => {
		await groupAll();
		await setVariantGroups(db, [{ productId: h9100, group: "Adapters" }]);
		expect((await memberships())["CAN-H9100"]).toEqual({
			group: "Adapters",
			label: "H9100",
		});
		await setVariantGroups(db, [{ productId: h9100, group: null }]);
		expect((await memberships())["CAN-H9100"]).toBeNull();
		await expect(
			setVariantGroups(db, [
				{ productId: h9100, group: null, variantName: "H9100" },
			]),
		).rejects.toThrow("Only a product in a group has a variant name");
	});

	test("the last product out deletes the group; undo makes it again", async () => {
		await setVariantGroups(db, [
			{ productId: h9100, group: NYCOR, variantName: "H9100" },
		]);
		const left = await setVariantGroups(db, [
			{ productId: h9100, group: null },
		]);
		expect(await groups()).toEqual([]);
		await setVariantGroups(
			db,
			left.map((r) => ({
				productId: r.productId,
				group: r.before?.group ?? null,
				variantName: r.before?.variantName ?? null,
			})),
		);
		expect(await memberships()).toMatchObject({
			"CAN-H9100": { group: NYCOR, label: "H9100" },
		});
	});

	test("a group with products left stays", async () => {
		await groupAll();
		await setVariantGroups(db, [{ productId: h9100, group: null }]);
		expect(await groups()).toMatchObject([{ name: NYCOR }]);
	});

	test("moving between groups deletes the one it empties", async () => {
		await setVariantGroups(db, [{ productId: h9100, group: "Old" }]);
		await setVariantGroups(db, [{ productId: h9100, group: "New" }]);
		expect((await groups()).map((g) => g.name)).toEqual(["New"]);
	});

	test("an archived product can leave a group and be put back, but not join one", async () => {
		await groupAll();
		await db
			.update(schema.products)
			.set({ archivedAt: new Date() })
			.where(eq(schema.products.id, h9200));
		await expect(
			setVariantGroups(db, [{ productId: h9200, group: "Elsewhere" }]),
		).rejects.toThrow("CAN-H9200 is archived");
		// Its label can still change where it is.
		await setVariantGroups(db, [
			{ productId: h9200, group: NYCOR, variantName: "Old H9200" },
		]);
		const [left] = await setVariantGroups(db, [
			{ productId: h9200, group: null },
		]);
		expect((await memberships())["CAN-H9200"]).toBeNull();
		// Undo puts it back where it was, archived or not.
		await setVariantGroups(
			db,
			[{ productId: h9200, group: left.before?.group ?? null, ...left.before }],
			{ undoing: true },
		);
		expect((await memberships())["CAN-H9200"]).toEqual({
			group: NYCOR,
			label: "Old H9200",
		});
	});

	test("refuses a merged product, naming the one it became", async () => {
		await groupAll();
		await setVariantGroups(db, [{ productId: h9200, group: null }]);
		await mergeProducts(db, {
			source: "CAN-H9200",
			target: "CAN-H9100",
			dryRun: false,
		});
		for (const undoing of [false, true])
			await expect(
				setVariantGroups(
					db,
					[{ productId: h9200, group: NYCOR, variantName: "Gone" }],
					{ undoing },
				),
			).rejects.toThrow(
				"CAN-H9200 was merged into CAN-H9100; group CAN-H9100 instead",
			);
		await expect(
			updateProductDetails(db, h9200, { name: "Renamed" }),
		).rejects.toThrow(
			"CAN-H9200 was merged into CAN-H9100; edit CAN-H9100 instead",
		);
	});

	test("refuses a blank group name and a product twice", async () => {
		await expect(
			setVariantGroups(db, [{ productId: h9100, group: "  " }]),
		).rejects.toThrow("A group needs a name");
		await expect(
			setVariantGroups(db, [
				{ productId: h9100, group: "A" },
				{ productId: h9100, group: "B" },
			]),
		).rejects.toThrow("appears twice");
	});

	test("renames, refusing a name another group has", async () => {
		await groupAll();
		await setVariantGroups(db, [{ productId: h9300, group: "Other" }]);
		const [nycor] = await groups();
		await expect(renameVariantGroup(db, nycor.id, "OTHER")).rejects.toThrow(
			"There's already a group called Other",
		);
		expect(await renameVariantGroup(db, nycor.id, " NyCor ")).toEqual({
			before: NYCOR,
			after: "NyCor",
		});
		// Its own name in other capitals is fine.
		await renameVariantGroup(db, nycor.id, "NYCOR");
		expect((await groups())[0].name).toBe("NYCOR");
	});

	test("every change reaches the audit log", async () => {
		await groupAll();
		await setVariantGroups(db, [
			{ productId: h9100, group: null },
			{ productId: h9200, group: null },
			{ productId: h9300, group: null },
		]);
		const events = await db
			.select({ table: auditEvents.tableName, op: auditEvents.op })
			.from(auditEvents)
			.where(eq(auditEvents.tableName, "product_groups"));
		expect(events.map((e) => e.op)).toEqual(["insert", "delete"]);
		const productEvents = await db
			.select({ changed: auditEvents.changedFields })
			.from(auditEvents)
			.where(eq(auditEvents.tableName, "products"));
		expect(productEvents.some((e) => e.changed?.includes("group_id"))).toBe(
			true,
		);
	});
});
