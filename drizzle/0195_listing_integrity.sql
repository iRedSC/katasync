CREATE TYPE "public"."listing_check" AS ENUM('sku', 'title');--> statement-breakpoint
CREATE TYPE "public"."listing_sku_push_state" AS ENUM('sent', 'confirmed', 'refused');--> statement-breakpoint
CREATE TABLE "listing_check_reviews" (
	"listing_id" integer NOT NULL,
	"check" "listing_check" NOT NULL,
	"product_id" integer NOT NULL,
	"external_sku" text,
	"title" text NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listing_check_reviews_listing_id_check_pk" PRIMARY KEY("listing_id","check")
);
--> statement-breakpoint
CREATE TABLE "listing_sku_pushes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "listing_sku_pushes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"store_id" integer NOT NULL,
	"listing_id" integer,
	"external_id" text NOT NULL,
	"from_sku" text,
	"to_sku" text NOT NULL,
	"to_external_id" text,
	"item_id" text,
	"product_id" integer,
	"state" "listing_sku_push_state" DEFAULT 'sent' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"observed_at" timestamp with time zone,
	CONSTRAINT "listing_sku_pushes_observed" CHECK ("listing_sku_pushes"."observed_at" is null or "listing_sku_pushes"."state" <> 'sent'),
	CONSTRAINT "listing_sku_pushes_settled" CHECK (("listing_sku_pushes"."state" = 'sent') = ("listing_sku_pushes"."settled_at" is null)),
	CONSTRAINT "listing_sku_pushes_refused" CHECK (("listing_sku_pushes"."state" = 'refused') = ("listing_sku_pushes"."error" is not null)),
	CONSTRAINT "listing_sku_pushes_confirmed" CHECK (("listing_sku_pushes"."state" = 'confirmed') = ("listing_sku_pushes"."to_external_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "listing_check_reviews" ADD CONSTRAINT "listing_check_reviews_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_check_reviews" ADD CONSTRAINT "listing_check_reviews_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_sku_pushes" ADD CONSTRAINT "listing_sku_pushes_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_sku_pushes" ADD CONSTRAINT "listing_sku_pushes_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_sku_pushes" ADD CONSTRAINT "listing_sku_pushes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "listing_sku_pushes_external_idx" ON "listing_sku_pushes" USING btree ("store_id","external_id");--> statement-breakpoint
GRANT SELECT ON "listing_check_reviews", "listing_sku_pushes" TO katasync_mcp;--> statement-breakpoint
CREATE TRIGGER listing_check_reviews_audit AFTER INSERT OR UPDATE OR DELETE ON listing_check_reviews
  FOR EACH ROW EXECUTE FUNCTION audit_row('listing_id', 'check');
--> statement-breakpoint
CREATE TRIGGER listing_sku_pushes_audit AFTER INSERT OR UPDATE ON listing_sku_pushes
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
