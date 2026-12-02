ALTER TYPE "public"."movement_reason" ADD VALUE 'product_move_out';--> statement-breakpoint
ALTER TYPE "public"."movement_reason" ADD VALUE 'product_move_in';--> statement-breakpoint
-- Variant names become unique within a group, in any capitals. Where two
-- already share one, the lowest product ID keeps it and each other becomes
-- "<name> (<sku>)", with a number added should that be taken too. Run as
-- katasync itself, so audit_events records every rename.
SELECT set_config('katasync.actor', '{"kind":"system","system":"script","operation":"migration 0191: unique variant names"}', true);--> statement-breakpoint
DO $$
DECLARE
  p record;
  candidate text;
  n integer;
BEGIN
  FOR p IN
    SELECT id, group_id, variant_name, sku FROM (
      SELECT id, group_id, variant_name, sku,
        row_number() OVER (PARTITION BY group_id, lower(variant_name) ORDER BY id) AS rank
      FROM products
      WHERE group_id IS NOT NULL AND variant_name IS NOT NULL
    ) ranked
    WHERE rank > 1
    ORDER BY id
  LOOP
    candidate := p.variant_name || ' (' || p.sku || ')';
    n := 1;
    WHILE EXISTS (
      SELECT 1 FROM products
      WHERE group_id = p.group_id AND id <> p.id
        AND lower(variant_name) = lower(candidate)
    ) LOOP
      n := n + 1;
      candidate := p.variant_name || ' (' || p.sku || ' ' || n || ')';
    END LOOP;
    UPDATE products SET variant_name = candidate WHERE id = p.id;
  END LOOP;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "products_group_variant_idx" ON "products" USING btree ("group_id",lower("variant_name")) WHERE "products"."variant_name" is not null;--> statement-breakpoint
CREATE TRIGGER product_groups_audit AFTER INSERT OR UPDATE OR DELETE ON product_groups
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
