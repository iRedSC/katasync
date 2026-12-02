ALTER TYPE "public"."movement_reason" ADD VALUE 'product_move_out';--> statement-breakpoint
ALTER TYPE "public"."movement_reason" ADD VALUE 'product_move_in';--> statement-breakpoint
CREATE UNIQUE INDEX "products_group_variant_idx" ON "products" USING btree ("group_id",lower("variant_name")) WHERE "products"."variant_name" is not null;--> statement-breakpoint
CREATE TRIGGER product_groups_audit AFTER INSERT OR UPDATE OR DELETE ON product_groups
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
--> statement-breakpoint
-- Groups named alike in any capitals or spaces become one, the oldest: the
-- rest's products join it, and a label it already has gets the product's
-- SKU after it, so none is lost. Audited as this migration.
SELECT set_config('katasync.actor', '{"kind":"system","system":"script","operation":"migration 0191: merge variant groups named alike"}', true);--> statement-breakpoint
WITH into_group AS (
  SELECT id, min(id) OVER (PARTITION BY lower(btrim(name))) AS into_id FROM product_groups
), labelled AS (
  SELECT p.id, row_number() OVER (
    PARTITION BY g.into_id, lower(p.variant_name) ORDER BY p.group_id, p.id
  ) AS n
  FROM products p JOIN into_group g ON g.id = p.group_id
  WHERE p.variant_name IS NOT NULL
    AND g.into_id IN (SELECT into_id FROM into_group WHERE id <> into_id)
)
UPDATE products p SET variant_name = p.variant_name || ' (' || p.sku || ')'
  FROM labelled l WHERE l.id = p.id AND l.n > 1;--> statement-breakpoint
WITH into_group AS (
  SELECT id, min(id) OVER (PARTITION BY lower(btrim(name))) AS into_id FROM product_groups
)
UPDATE products p SET group_id = g.into_id
  FROM into_group g WHERE g.id = p.group_id AND g.id <> g.into_id;--> statement-breakpoint
DELETE FROM product_groups g WHERE EXISTS (
  SELECT 1 FROM product_groups h
  WHERE h.id < g.id AND lower(btrim(h.name)) = lower(btrim(g.name))
);--> statement-breakpoint
SELECT set_config('katasync.actor', '', true);--> statement-breakpoint
CREATE UNIQUE INDEX "product_groups_name_idx" ON "product_groups" USING btree (lower(btrim("name")));
