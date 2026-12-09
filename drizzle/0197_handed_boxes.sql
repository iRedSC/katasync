CREATE TABLE "handed_boxes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "handed_boxes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"contents_key" text NOT NULL,
	"package_id" integer,
	"length_mm" integer NOT NULL,
	"width_mm" integer NOT NULL,
	"height_mm" integer NOT NULL,
	"weight_grams" integer NOT NULL,
	"hazmat" boolean NOT NULL,
	"sets_default" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "handed_boxes_positive" CHECK ("handed_boxes"."length_mm" > 0 and "handed_boxes"."width_mm" > 0 and "handed_boxes"."height_mm" > 0 and "handed_boxes"."weight_grams" > 0)
);
--> statement-breakpoint
ALTER TABLE "handed_boxes" ADD CONSTRAINT "handed_boxes_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "handed_boxes_contents_idx" ON "handed_boxes" USING btree ("contents_key","created_at");--> statement-breakpoint
GRANT SELECT ON "handed_boxes" TO katasync_mcp;
