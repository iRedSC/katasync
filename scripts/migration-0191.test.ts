import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, test } from "vitest";
import { migrateDatabase } from "./migrate-database";

// 0191 makes variant names unique within a group. A database that already
// has two alike must still upgrade, each clash renamed where audit_events
// shows it.

const migrations = readMigrationFiles({ migrationsFolder: "drizzle" });
const journal: { entries: { tag: string }[] } = JSON.parse(
	readFileSync("drizzle/meta/_journal.json", "utf8"),
);
const at0191 = journal.entries.findIndex((e) => e.tag.startsWith("0191_"));

test("0191 renames variant names that clash, lowest product first, audited", {
	timeout: 60_000,
}, async () => {
	const pg = new PGlite();
	try {
		await migrateDatabase(pg, migrations.slice(0, at0191));
		await pg.exec(`
			insert into product_groups (name) values ('Adapters'), ('Hoses');
			insert into products (sku, name, kind, group_id, variant_name) values
				('A', 'Adapter A', 'simple', 1, 'Small'),
				('B', 'Adapter B', 'simple', 1, 'small'),
				('C', 'Adapter C', 'simple', 1, 'SMALL'),
				-- Already holds the name B would get.
				('D', 'Adapter D', 'simple', 1, 'small (B)'),
				('E', 'Hose E', 'simple', 2, 'Small');`);

		await migrateDatabase(pg, migrations);

		const { rows } = await pg.query(
			"select sku, variant_name from products order by sku",
		);
		expect(rows).toEqual([
			{ sku: "A", variant_name: "Small" },
			{ sku: "B", variant_name: "small (B 2)" },
			{ sku: "C", variant_name: "SMALL (C)" },
			{ sku: "D", variant_name: "small (B)" },
			{ sku: "E", variant_name: "Small" },
		]);
		const audited = await pg.query(
			`select principal, system_name, resource->>'id' as id, changed_fields
			from audit_events where table_name = 'products' and op = 'update'
			order by id`,
		);
		expect(audited.rows).toEqual(
			["2", "3"].map((id) => ({
				principal: "system",
				system_name: "script",
				id,
				changed_fields: ["variant_name"],
			})),
		);
	} finally {
		await pg.close();
	}
});
