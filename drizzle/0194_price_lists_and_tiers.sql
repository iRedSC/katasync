CREATE TYPE "public"."supplier_tier_period" AS ENUM('year', 'rolling');--> statement-breakpoint
CREATE TABLE "price_list_changes" (
	"import_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"supplier_sku_before" text,
	"supplier_sku_after" text,
	"cost_before" numeric(12, 4),
	"cost_after" numeric(12, 4),
	CONSTRAINT "price_list_changes_import_id_product_id_pk" PRIMARY KEY("import_id","product_id"),
	CONSTRAINT "price_list_changes_something" CHECK ("price_list_changes"."supplier_sku_before" is distinct from "price_list_changes"."supplier_sku_after" or "price_list_changes"."cost_before" is distinct from "price_list_changes"."cost_after")
);
--> statement-breakpoint
CREATE TABLE "price_list_draft_lines" (
	"import_id" integer NOT NULL,
	"line_id" integer NOT NULL,
	"cost_before" numeric(12, 4),
	"cost_after" numeric(12, 4),
	CONSTRAINT "price_list_draft_lines_import_id_line_id_pk" PRIMARY KEY("import_id","line_id"),
	CONSTRAINT "price_list_draft_lines_moved" CHECK ("price_list_draft_lines"."cost_before" is distinct from "price_list_draft_lines"."cost_after")
);
--> statement-breakpoint
CREATE TABLE "price_list_imports" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "price_list_imports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"supplier_id" integer NOT NULL,
	"tier" text,
	"source" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	CONSTRAINT "price_list_imports_tier_not_blank" CHECK ("price_list_imports"."tier" is null or btrim("price_list_imports"."tier") <> ''),
	CONSTRAINT "price_list_imports_source_not_blank" CHECK ("price_list_imports"."source" is null or btrim("price_list_imports"."source") <> '')
);
--> statement-breakpoint
CREATE TABLE "supplier_spend_tiers" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "supplier_spend_tiers_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"supplier_id" integer NOT NULL,
	"name" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "supplier_spend_tiers_amount" UNIQUE("supplier_id","amount"),
	CONSTRAINT "supplier_spend_tiers_name_not_blank" CHECK (btrim("supplier_spend_tiers"."name") <> ''),
	CONSTRAINT "supplier_spend_tiers_amount_positive" CHECK ("supplier_spend_tiers"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "tier_period" "supplier_tier_period" DEFAULT 'year' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "tier_year_start_month" smallint DEFAULT 1;--> statement-breakpoint
ALTER TABLE "price_list_changes" ADD CONSTRAINT "price_list_changes_import_id_price_list_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."price_list_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_list_changes" ADD CONSTRAINT "price_list_changes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_list_draft_lines" ADD CONSTRAINT "price_list_draft_lines_import_id_price_list_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."price_list_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_list_draft_lines" ADD CONSTRAINT "price_list_draft_lines_line_id_purchase_order_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."purchase_order_lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_list_imports" ADD CONSTRAINT "price_list_imports_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_spend_tiers" ADD CONSTRAINT "supplier_spend_tiers_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "price_list_changes_product_idx" ON "price_list_changes" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "price_list_draft_lines_line_idx" ON "price_list_draft_lines" USING btree ("line_id");--> statement-breakpoint
CREATE INDEX "price_list_imports_supplier_idx" ON "price_list_imports" USING btree ("supplier_id");--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_spend_tiers_name" ON "supplier_spend_tiers" USING btree ("supplier_id",lower("name"));--> statement-breakpoint
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_tier_year_start" CHECK (case "suppliers"."tier_period" when 'year' then "suppliers"."tier_year_start_month" between 1 and 12 else "suppliers"."tier_year_start_month" is null end);--> statement-breakpoint
-- Who imported, undid, or set each, as for POs (0122).
CREATE TRIGGER price_list_imports_audit AFTER INSERT OR UPDATE OR DELETE ON price_list_imports
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');--> statement-breakpoint
CREATE TRIGGER price_list_changes_audit AFTER INSERT OR UPDATE OR DELETE ON price_list_changes
  FOR EACH ROW EXECUTE FUNCTION audit_row('import_id', 'product_id');--> statement-breakpoint
CREATE TRIGGER price_list_draft_lines_audit AFTER INSERT OR UPDATE OR DELETE ON price_list_draft_lines
  FOR EACH ROW EXECUTE FUNCTION audit_row('import_id', 'line_id');--> statement-breakpoint
CREATE TRIGGER supplier_spend_tiers_audit AFTER INSERT OR UPDATE OR DELETE ON supplier_spend_tiers
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');--> statement-breakpoint
-- Who changed how a supplier's tiers are counted. Only those columns: the
-- rest of a supplier isn't audited here.
CREATE TRIGGER suppliers_tier_period_audit AFTER UPDATE OF tier_period, tier_year_start_month ON suppliers
  FOR EACH ROW
  WHEN (OLD.tier_period IS DISTINCT FROM NEW.tier_period OR OLD.tier_year_start_month IS DISTINCT FROM NEW.tier_year_start_month)
  EXECUTE FUNCTION audit_row('id');--> statement-breakpoint
-- Claude reads them like every other table (src/mcp/query.ts).
GRANT SELECT ON "price_list_imports" TO katasync_mcp;--> statement-breakpoint
GRANT SELECT ON "price_list_changes" TO katasync_mcp;--> statement-breakpoint
GRANT SELECT ON "price_list_draft_lines" TO katasync_mcp;--> statement-breakpoint
GRANT SELECT ON "supplier_spend_tiers" TO katasync_mcp;
