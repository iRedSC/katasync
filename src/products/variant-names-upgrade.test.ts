import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { auditEvents } from "#/db/identity-schema";
import { products } from "#/db/schema";
import { createTestDb } from "#/test/db";

// Each upgrade replays the complete migration history on a fresh database.
const UPGRADE_TIMEOUT_MS = 60_000;

// 0191 makes variant names unique within a group, in any capitals. A
// database that already has two alike must still upgrade, each clash
// renamed where audit_events shows it.
test(
	"upgrade to 0191 renames variant names that clash, lowest product first, audited",
	async () => {
		const db = await createTestDb({
			beforeMigration: 191,
			seed: async (pg) => {
				await pg.exec(`
					insert into product_groups (name) values ('Adapters'), ('Hoses');
					insert into products (sku, name, kind, group_id, variant_name) values
						('A', 'Adapter A', 'simple', 1, 'Small'),
						('B', 'Adapter B', 'simple', 1, 'small'),
						('C', 'Adapter C', 'simple', 1, 'SMALL'),
						-- Already holds the name B would get.
						('D', 'Adapter D', 'simple', 1, 'small (B)'),
						('E', 'Hose E', 'simple', 2, 'Small');`);
			},
		});
		expect(
			await db
				.select({ sku: products.sku, variantName: products.variantName })
				.from(products)
				.orderBy(products.sku),
		).toEqual([
			{ sku: "A", variantName: "Small" },
			{ sku: "B", variantName: "small (B 2)" },
			{ sku: "C", variantName: "SMALL (C)" },
			{ sku: "D", variantName: "small (B)" },
			{ sku: "E", variantName: "Small" },
		]);
		expect(
			await db
				.select({
					principal: auditEvents.principal,
					systemName: auditEvents.systemName,
					resource: auditEvents.resource,
					changedFields: auditEvents.changedFields,
				})
				.from(auditEvents)
				.where(
					and(
						eq(auditEvents.tableName, "products"),
						eq(auditEvents.op, "update"),
					),
				)
				.orderBy(auditEvents.id),
		).toEqual(
			[2, 3].map((id) => ({
				principal: "system",
				systemName: "script",
				resource: { id },
				changedFields: ["variant_name"],
			})),
		);
	},
	UPGRADE_TIMEOUT_MS,
);
