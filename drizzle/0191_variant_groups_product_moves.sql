ALTER TYPE "public"."movement_reason" ADD VALUE 'product_move_out';--> statement-breakpoint
ALTER TYPE "public"."movement_reason" ADD VALUE 'product_move_in';--> statement-breakpoint
CREATE UNIQUE INDEX "products_group_variant_idx" ON "products" USING btree ("group_id",lower("variant_name")) WHERE "products"."variant_name" is not null;--> statement-breakpoint
CREATE TRIGGER product_groups_audit AFTER INSERT OR UPDATE OR DELETE ON product_groups
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
