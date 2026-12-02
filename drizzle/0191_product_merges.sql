ALTER TYPE "public"."cost_entry_kind" ADD VALUE 'merge';--> statement-breakpoint
ALTER TYPE "public"."movement_reason" ADD VALUE 'merge';--> statement-breakpoint
CREATE TABLE "product_merges" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "product_merges_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_id" integer NOT NULL,
	"target_id" integer NOT NULL,
	"source_sku" text NOT NULL,
	"summary" jsonb NOT NULL,
	"journal" jsonb NOT NULL,
	"batch_id" uuid,
	"merged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	CONSTRAINT "product_merges_two" CHECK ("product_merges"."source_id" <> "product_merges"."target_id")
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "merged_into_id" integer;--> statement-breakpoint
ALTER TABLE "product_merges" ADD CONSTRAINT "product_merges_source_id_products_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_merges" ADD CONSTRAINT "product_merges_target_id_products_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_merges_one_live" ON "product_merges" USING btree ("source_id") WHERE "product_merges"."undone_at" is null;--> statement-breakpoint
CREATE INDEX "product_merges_target_idx" ON "product_merges" USING btree ("target_id");--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_merged_into_id_products_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "products_merged_into_idx" ON "products" USING btree ("merged_into_id");--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_merged_is_archived" CHECK ("products"."merged_into_id" is null or ("products"."archived_at" is not null and "products"."merged_into_id" <> "products"."id"));
--> statement-breakpoint
-- A merged product points at the end of its chain: never at one that was
-- merged itself, and none points at it once it's merged (merging flattens
-- the chain). Checked at commit, so a merge can repoint in any order.
CREATE OR REPLACE FUNCTION products_merge_chain() RETURNS trigger AS $$
BEGIN
  IF NEW."merged_into_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "products" WHERE "id" = NEW."merged_into_id" AND "merged_into_id" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'product % is merged into %, which was merged itself', NEW."id", NEW."merged_into_id";
  END IF;
  IF NEW."merged_into_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "products" WHERE "merged_into_id" = NEW."id"
  ) THEN
    RAISE EXCEPTION 'product % was merged, but others still point at it', NEW."id";
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER products_merge_chain
  AFTER INSERT OR UPDATE OF "merged_into_id" ON "products"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION products_merge_chain();
--> statement-breakpoint
CREATE TRIGGER product_merges_audit AFTER INSERT OR UPDATE ON product_merges
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');
--> statement-breakpoint
GRANT SELECT ON "product_merges" TO katasync_mcp;
--> statement-breakpoint
-- A merged product's past sales count as its target's, so reordering and
-- forecasts keep its history: its ledger can't move (movements are
-- append-only), so its units are read as the target's here.
CREATE OR REPLACE VIEW "sales_units" AS
SELECT coalesce(c."component_product_id", p."id") AS "product_id",
  s."order_id", s."store_id", s."placed_at",
  (s."units" * coalesce(c."quantity", 1))::int AS "units"
FROM (
  SELECT m."product_id", o."id" AS "order_id", o."store_id", o."placed_at",
    (-m."delta")::int AS "units"
  FROM "movements" m
  JOIN "order_lines" l ON l."sale_batch_id" = m."batch_id"
  JOIN "orders" o ON o."id" = l."order_id"
  WHERE m."reason" = 'sale'
    AND o."cancelled_at" IS NULL AND NOT o."fulfilled_by_channel"
    AND NOT EXISTS (
      SELECT 1 FROM "movements" u WHERE u."reference" = 'undo:' || m."batch_id"::text
    )
  UNION ALL
  SELECT coalesce(c."component_product_id", l."product_id") AS "product_id",
    o."id" AS "order_id", o."store_id", o."placed_at",
    (l."quantity" * coalesce(c."quantity", 1))::int AS "units"
  FROM "order_lines" l
  JOIN "orders" o ON o."id" = l."order_id"
  JOIN "products" p ON p."id" = l."product_id"
  LEFT JOIN "product_components" c ON c."parent_product_id" = l."product_id" AND p."kind" = 'bundle'
  WHERE o."cancelled_at" IS NULL AND NOT o."fulfilled_by_channel"
    AND (l."sale_batch_id" IS NULL OR EXISTS (
      SELECT 1 FROM "movements" u WHERE u."reference" = 'undo:' || l."sale_batch_id"::text
    ))
    AND NOT EXISTS (SELECT 1 FROM "stock_commitments" k WHERE k."order_line_id" = l."id")
  UNION ALL
  SELECT p."product_id", o."id" AS "order_id", o."store_id", o."placed_at",
    sum(p."per_unit" * (k."quantity" - commitment_released(k."id")))::int AS "units"
  FROM "stock_commitments" k
  JOIN "stock_commitment_parts" p ON p."commitment_id" = k."id"
  JOIN "orders" o ON o."id" = k."order_id"
  WHERE o."cancelled_at" IS NULL AND NOT o."fulfilled_by_channel"
  GROUP BY p."product_id", o."id", o."store_id", o."placed_at"
  HAVING sum(p."per_unit" * (k."quantity" - commitment_released(k."id"))) > 0
) s
JOIN "products" sp ON sp."id" = s."product_id"
JOIN "products" p ON p."id" = coalesce(sp."merged_into_id", sp."id")
LEFT JOIN "product_components" c
  ON c."parent_product_id" = coalesce(p."whole_set_of_id", p."id")
  AND (p."kind" = 'bundle' OR p."whole_set_of_id" IS NOT NULL);
