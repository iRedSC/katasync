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
  FOR EACH ROW EXECUTE FUNCTION audit_row('alias', 'product_id');
