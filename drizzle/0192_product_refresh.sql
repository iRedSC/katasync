CREATE TABLE "product_photo_uploads" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"product_id" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_photos" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "product_photos_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"content_type" text NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_photos_type" CHECK ("product_photos"."content_type" in ('image/jpeg', 'image/png', 'image/webp')),
	CONSTRAINT "product_photos_size" CHECK (octet_length("product_photos"."data") between 1 and 2000000)
);
--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "image_url" text;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "barcode" text;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "variant_title" text;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "details_reported" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "image_by_hand" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "product_photo_uploads" ADD CONSTRAINT "product_photo_uploads_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_details_reported" CHECK ("listings"."details_reported" or ("listings"."image_url" is null and "listings"."barcode" is null and "listings"."variant_title" is null));--> statement-breakpoint
-- Claude reads them like every other table (src/mcp/query.ts); upload links stay secret.
GRANT SELECT ON "product_photos" TO katasync_mcp;