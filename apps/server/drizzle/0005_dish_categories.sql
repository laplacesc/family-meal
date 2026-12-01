CREATE TABLE "dish_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"name" text NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "dish_categories_household_id_id_unique" UNIQUE("household_id","id"),
	CONSTRAINT "dish_categories_household_id_name_unique" UNIQUE("household_id","name")
);
--> statement-breakpoint
ALTER TABLE "dishes" ADD COLUMN "category_id" uuid;--> statement-breakpoint
ALTER TABLE "dish_categories" ADD CONSTRAINT "dish_categories_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_category_fk" FOREIGN KEY ("household_id","category_id") REFERENCES "dish_categories"("household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dishes_by_category" ON "dishes" USING btree ("household_id","category_id");--> statement-breakpoint
-- Seed every existing household once with the default categories (DEFAULT_DISH_CATEGORIES); existing dishes stay uncategorized.
INSERT INTO "dish_categories" ("household_id", "name", "sort_order")
SELECT "households"."id", "defaults"."name", "defaults"."sort_order"
FROM "households"
CROSS JOIN (VALUES ('主食', 0), ('点心', 1), ('汤羹', 2), ('素菜', 3), ('荤菜', 4), ('饮品', 5)) AS "defaults"("name", "sort_order");
