import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, test } from "vitest";
import { migrateDatabase } from "../../scripts/migrate-database";

// Groups made before names matched in any capitals: 0191 folds each set
// named alike into the oldest, keeping every label, before holding one per
// name in the database.
test("groups named alike become the oldest, every label kept", async () => {
	const pg = new PGlite();
	try {
		const migrations = readMigrationFiles({ migrationsFolder: "drizzle" });
		const at = migrations.findIndex((m) =>
			m.sql.some((s) => s.includes("product_groups_name_idx")),
		);
		expect(at).toBeGreaterThan(0);
		await migrateDatabase(pg, migrations.slice(0, at));
		await pg.exec(`
			insert into product_groups (name) values
				('NyCor adapters'), ('Boxes'), ('nycor ADAPTERS '), ('NYCOR adapters');
			insert into products (sku, name, kind, group_id, variant_name) values
				('H9100', 'H9100', 'simple', 1, 'H9100'),
				('H9200', 'H9200', 'simple', 3, 'h9100'),
				('H9300', 'H9300', 'simple', 3, 'H9300'),
				('H9400', 'H9400', 'simple', 4, 'h9300'),
				('H9500', 'H9500', 'simple', 4, null),
				('BOX', 'BOX', 'simple', 2, 'H9100');
		`);
		await migrateDatabase(pg, migrations);

		const { rows: groups } = await pg.query(
			"select id, name from product_groups order by id",
		);
		expect(groups).toEqual([
			{ id: 1, name: "NyCor adapters" },
			{ id: 2, name: "Boxes" },
		]);
		const { rows: members } = await pg.query(
			"select sku, group_id, variant_name from products order by sku",
		);
		expect(members).toEqual([
			{ sku: "BOX", group_id: 2, variant_name: "H9100" },
			{ sku: "H9100", group_id: 1, variant_name: "H9100" },
			{ sku: "H9200", group_id: 1, variant_name: "h9100 (H9200)" },
			{ sku: "H9300", group_id: 1, variant_name: "H9300" },
			{ sku: "H9400", group_id: 1, variant_name: "h9300 (H9400)" },
			{ sku: "H9500", group_id: 1, variant_name: null },
		]);
		const { rows: audited } = await pg.query(
			`select principal, system_name, operation, table_name, op
			 from audit_events where table_name = 'product_groups' and op = 'delete'`,
		);
		expect(audited).toHaveLength(2);
		expect(audited[0]).toMatchObject({
			principal: "system",
			system_name: "script",
			operation: "migration 0191: merge variant groups named alike",
		});
		await expect(
			pg.query("insert into product_groups (name) values ('BOXES')"),
		).rejects.toThrow();
	} finally {
		await pg.close();
	}
}, 120_000);
