CREATE TYPE "dish_listing" AS ENUM('listed', 'unlisted');--> statement-breakpoint
CREATE TYPE "dish_revision_status" AS ENUM('pending', 'approved', 'blocked');--> statement-breakpoint
CREATE TYPE "image_check_status" AS ENUM('uploading', 'checking', 'pass', 'blocked');--> statement-breakpoint
CREATE TYPE "image_purpose" AS ENUM('dish', 'avatar');--> statement-breakpoint
CREATE TABLE "dish_revision_images" (
	"household_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"image_id" uuid NOT NULL,
	"position" integer,
	CONSTRAINT "dish_revision_images_revision_id_image_id_pk" PRIMARY KEY("revision_id","image_id"),
	CONSTRAINT "dish_revision_images_position_unique" UNIQUE("revision_id","position"),
	CONSTRAINT "dish_revision_images_position_range" CHECK ("dish_revision_images"."position" between 0 and 8)
);
--> statement-breakpoint
CREATE TABLE "dish_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"dish_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"ingredients" jsonb NOT NULL,
	"steps" jsonb NOT NULL,
	"status" "dish_revision_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dish_revisions_dish_id_id_unique" UNIQUE("dish_id","id"),
	CONSTRAINT "dish_revisions_household_id_id_unique" UNIQUE("household_id","id")
);
--> statement-breakpoint
CREATE TABLE "dishes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"listing" "dish_listing" DEFAULT 'listed' NOT NULL,
	"published_revision_id" uuid,
	"latest_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dishes_household_id_id_unique" UNIQUE("household_id","id")
);
--> statement-breakpoint
CREATE TABLE "images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid,
	"owner_id" uuid NOT NULL,
	"purpose" "image_purpose" NOT NULL,
	"object_key" text NOT NULL,
	"check_status" "image_check_status" DEFAULT 'uploading' NOT NULL,
	"trace_id" text,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "images_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "images_trace_id_unique" UNIQUE("trace_id"),
	CONSTRAINT "images_household_id_id_unique" UNIQUE("household_id","id"),
	CONSTRAINT "images_dish_has_household" CHECK (("images"."purpose" = 'dish') = ("images"."household_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "dish_revision_images" ADD CONSTRAINT "dish_revision_images_revision_fk" FOREIGN KEY ("household_id","revision_id") REFERENCES "dish_revisions"("household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dish_revision_images" ADD CONSTRAINT "dish_revision_images_image_fk" FOREIGN KEY ("household_id","image_id") REFERENCES "images"("household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dish_revisions" ADD CONSTRAINT "dish_revisions_dish_fk" FOREIGN KEY ("household_id","dish_id") REFERENCES "dishes"("household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_published_revision_fk" FOREIGN KEY ("id","published_revision_id") REFERENCES "dish_revisions"("dish_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_latest_revision_fk" FOREIGN KEY ("id","latest_revision_id") REFERENCES "dish_revisions"("dish_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dish_revision_images_by_image" ON "dish_revision_images" USING btree ("image_id");--> statement-breakpoint
CREATE INDEX "images_checking_by_submitted_at" ON "images" USING btree ("submitted_at") WHERE "images"."check_status" = 'checking';