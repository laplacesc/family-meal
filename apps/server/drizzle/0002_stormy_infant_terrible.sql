CREATE TYPE "notification_type" AS ENUM('order_rejected', 'meal_time_changed', 'meal_cancelled', 'meal_served', 'meal_claimed');--> statement-breakpoint
CREATE TYPE "notification_outbox_status" AS ENUM('pending', 'sent', 'skipped', 'failed');--> statement-breakpoint
CREATE TABLE "notification_outbox" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "notification_outbox_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"meal_id" uuid NOT NULL,
	"template_type" "notification_type" NOT NULL,
	"payload" jsonb NOT NULL,
	"page_path" text NOT NULL,
	"status" "notification_outbox_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"grant_reserved" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "subscription_grants" (
	"user_id" uuid NOT NULL,
	"template_type" "notification_type" NOT NULL,
	"remaining" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "subscription_grants_user_id_template_type_pk" PRIMARY KEY("user_id","template_type"),
	CONSTRAINT "subscription_grants_remaining_nonneg" CHECK ("subscription_grants"."remaining" >= 0)
);
--> statement-breakpoint
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_grants" ADD CONSTRAINT "subscription_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_outbox_pending" ON "notification_outbox" USING btree ("id") WHERE "notification_outbox"."status" = 'pending';