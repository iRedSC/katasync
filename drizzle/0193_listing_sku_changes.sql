ALTER TABLE "listings" ADD COLUMN "sku_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "sku_changed_from" text;--> statement-breakpoint
CREATE INDEX "listings_sku_changed_idx" ON "listings" USING btree ("sku_changed_at") WHERE "listings"."sku_changed_at" is not null;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_sku_change_matched" CHECK ("listings"."sku_changed_at" is null or "listings"."product_id" is not null);--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_sku_change_from_needs_at" CHECK ("listings"."sku_changed_from" is null or "listings"."sku_changed_at" is not null);--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_sku_change_differs" CHECK ("listings"."sku_changed_at" is null or lower(nullif(btrim("listings"."external_sku"), '')) is distinct from lower(nullif(btrim("listings"."sku_changed_from"), '')));--> statement-breakpoint
-- Who matched, moved, or unmatched a listing, and who settled a SKU change.
-- Only those columns: a sync rewrites titles and statuses all day.
CREATE TRIGGER listings_audit AFTER UPDATE OF product_id, sku_changed_at ON listings
  FOR EACH ROW
  WHEN (OLD.product_id IS DISTINCT FROM NEW.product_id OR OLD.sku_changed_at IS DISTINCT FROM NEW.sku_changed_at)
  EXECUTE FUNCTION audit_row('id');--> statement-breakpoint
CREATE TRIGGER listings_delete_audit AFTER DELETE ON listings
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');--> statement-breakpoint
-- A renamed product keeps its old SKU as an alias.
CREATE TRIGGER product_aliases_audit AFTER INSERT OR UPDATE OR DELETE ON product_aliases
  FOR EACH ROW EXECUTE FUNCTION audit_row('alias', 'product_id');--> statement-breakpoint
-- A SKU, in any capitals, names at most one product: as its SKU or as an
-- alias. Aliases that differ only in capitals or spaces would clash now; the
-- one on a carried product stays, then the first by text.
DELETE FROM product_aliases a USING (
  SELECT pa.alias, row_number() OVER (
    PARTITION BY lower(btrim(pa.alias))
    ORDER BY (p.archived_at IS NOT NULL), pa.alias COLLATE "C"
  ) AS n
  FROM product_aliases pa JOIN products p ON p.id = pa.product_id
) dup WHERE dup.alias = a.alias AND dup.n > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "product_aliases_alias_key" ON "product_aliases" USING btree (lower(btrim("alias")));--> statement-breakpoint
-- And a SKU never equals an alias, or another product's SKU. Checked at
-- commit, so a rename can drop an alias and take it as its SKU in either
-- order, under the lock lockSku takes (src/products/sku.ts), so two writers
-- of one SKU can't both find it free, whether or not they took it first.
-- A row changed again or gone by then is checked by that change instead.
CREATE FUNCTION product_sku_namespace() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  key text := lower(btrim(NEW.sku));
  held text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sku:' || key));
  IF NOT EXISTS (SELECT 1 FROM products WHERE id = NEW.id AND lower(btrim(sku)) = key) THEN
    RETURN NULL;
  END IF;
  SELECT sku INTO held FROM products WHERE id <> NEW.id AND lower(sku) = key LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '% already exists', held USING ERRCODE = 'unique_violation';
  END IF;
  SELECT p.sku INTO held FROM product_aliases a JOIN products p ON p.id = a.product_id
    WHERE lower(btrim(a.alias)) = key LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '% is another SKU of %', btrim(NEW.sku), held USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE FUNCTION product_alias_namespace() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  key text := lower(btrim(NEW.alias));
  held text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sku:' || key));
  IF NOT EXISTS (SELECT 1 FROM product_aliases WHERE alias = NEW.alias) THEN
    RETURN NULL;
  END IF;
  SELECT sku INTO held FROM products WHERE lower(sku) = key LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '% already exists, so % can''t be an alias', held, btrim(NEW.alias) USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER products_sku_namespace AFTER INSERT OR UPDATE OF sku ON products
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION product_sku_namespace();--> statement-breakpoint
CREATE CONSTRAINT TRIGGER product_aliases_namespace AFTER INSERT OR UPDATE ON product_aliases
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION product_alias_namespace();
