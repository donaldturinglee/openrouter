CREATE TABLE "checkins" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"checkin_date" varchar(16) NOT NULL,
	"quota_awarded" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "redemptions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer DEFAULT 0 NOT NULL,
	"key" varchar(32) NOT NULL,
	"status" integer DEFAULT 1 NOT NULL,
	"name" varchar(100) DEFAULT '' NOT NULL,
	"quota" bigint DEFAULT 100 NOT NULL,
	"created_time" bigint DEFAULT 0 NOT NULL,
	"redeemed_time" bigint DEFAULT 0 NOT NULL,
	"used_user_id" integer DEFAULT 0 NOT NULL,
	"expired_time" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "top_ups" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"money" double precision DEFAULT 0 NOT NULL,
	"currency" varchar(16) DEFAULT 'USD' NOT NULL,
	"trade_no" varchar(128) NOT NULL,
	"payment_method" varchar(64) DEFAULT '' NOT NULL,
	"sub_payment_type" varchar(64) DEFAULT '' NOT NULL,
	"create_time" bigint DEFAULT 0 NOT NULL,
	"complete_time" bigint DEFAULT 0 NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"other" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscription_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"plan_id" integer NOT NULL,
	"trade_no" varchar(128) NOT NULL,
	"payment_method" varchar(64) DEFAULT '' NOT NULL,
	"sub_payment_type" varchar(64) DEFAULT '' NOT NULL,
	"price_amount" double precision DEFAULT 0 NOT NULL,
	"currency" varchar(16) DEFAULT 'USD' NOT NULL,
	"money" double precision DEFAULT 0 NOT NULL,
	"quota_deducted" bigint DEFAULT 0 NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"user_subscription_id" integer DEFAULT 0 NOT NULL,
	"create_time" bigint DEFAULT 0 NOT NULL,
	"complete_time" bigint DEFAULT 0 NOT NULL,
	"other" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscription_plans" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" varchar(128) NOT NULL,
	"subtitle" varchar(255) DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"currency" varchar(16) DEFAULT 'USD' NOT NULL,
	"price_amount" double precision DEFAULT 0 NOT NULL,
	"duration_unit" varchar(32) DEFAULT 'month' NOT NULL,
	"duration_value" integer DEFAULT 1 NOT NULL,
	"custom_seconds" bigint DEFAULT 0 NOT NULL,
	"total_quota" bigint DEFAULT 0 NOT NULL,
	"reset_period" varchar(32) DEFAULT 'never' NOT NULL,
	"custom_reset_seconds" bigint DEFAULT 0 NOT NULL,
	"max_purchase_per_user" integer DEFAULT 0 NOT NULL,
	"allow_wallet_overflow" boolean DEFAULT true NOT NULL,
	"upgrade_group" varchar(64) DEFAULT '' NOT NULL,
	"downgrade_group" varchar(64) DEFAULT '' NOT NULL,
	"models" text DEFAULT '' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"creem_product_id" varchar(128) DEFAULT '' NOT NULL,
	"waffo_pancake_product_id" varchar(128) DEFAULT '' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "subscription_pre_consume_records" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_id" varchar(128) NOT NULL,
	"user_id" integer NOT NULL,
	"user_subscription_id" integer NOT NULL,
	"plan_id" integer DEFAULT 0 NOT NULL,
	"model_name" varchar(255) DEFAULT '' NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"status" varchar(32) DEFAULT 'pre_consumed' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_subscriptions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"plan_id" integer NOT NULL,
	"plan_title_snapshot" varchar(128) DEFAULT '' NOT NULL,
	"source" varchar(32) DEFAULT 'purchase' NOT NULL,
	"order_id" integer DEFAULT 0 NOT NULL,
	"status" varchar(32) DEFAULT 'active' NOT NULL,
	"start_time" bigint DEFAULT 0 NOT NULL,
	"end_time" bigint DEFAULT 0 NOT NULL,
	"amount_total" bigint DEFAULT 0 NOT NULL,
	"amount_used" bigint DEFAULT 0 NOT NULL,
	"reset_period" varchar(32) DEFAULT 'never' NOT NULL,
	"custom_reset_seconds" bigint DEFAULT 0 NOT NULL,
	"next_reset_time" bigint DEFAULT 0 NOT NULL,
	"last_reset_time" bigint DEFAULT 0 NOT NULL,
	"reset_count" integer DEFAULT 0 NOT NULL,
	"allow_wallet_overflow" boolean DEFAULT true NOT NULL,
	"upgrade_group" varchar(64) DEFAULT '' NOT NULL,
	"downgrade_group" varchar(64) DEFAULT '' NOT NULL,
	"prev_user_group" varchar(64) DEFAULT '' NOT NULL,
	"models_snapshot" text DEFAULT '' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "unique_checkins_user_date" ON "checkins" USING btree ("user_id","checkin_date");--> statement-breakpoint
CREATE INDEX "idx_checkins_user_created_at" ON "checkins" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_redemptions_key" ON "redemptions" USING btree ("key");--> statement-breakpoint
CREATE INDEX "idx_redemptions_name" ON "redemptions" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_redemptions_status" ON "redemptions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_redemptions_used_user_id" ON "redemptions" USING btree ("used_user_id");--> statement-breakpoint
CREATE INDEX "idx_redemptions_created_time" ON "redemptions" USING btree ("created_time");--> statement-breakpoint
CREATE INDEX "idx_redemptions_deleted_at" ON "redemptions" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_top_ups_trade_no" ON "top_ups" USING btree ("trade_no");--> statement-breakpoint
CREATE INDEX "idx_top_ups_user_create_time" ON "top_ups" USING btree ("user_id","create_time");--> statement-breakpoint
CREATE INDEX "idx_top_ups_status" ON "top_ups" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_top_ups_create_time" ON "top_ups" USING btree ("create_time");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_subscription_orders_trade_no" ON "subscription_orders" USING btree ("trade_no");--> statement-breakpoint
CREATE INDEX "idx_subscription_orders_user_id" ON "subscription_orders" USING btree ("user_id","create_time");--> statement-breakpoint
CREATE INDEX "idx_subscription_orders_plan_id" ON "subscription_orders" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "idx_subscription_orders_status" ON "subscription_orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_subscription_plans_enabled_sort" ON "subscription_plans" USING btree ("enabled","sort_order","id");--> statement-breakpoint
CREATE INDEX "idx_subscription_plans_deleted_at" ON "subscription_plans" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_sub_pre_consume_request_id" ON "subscription_pre_consume_records" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "idx_sub_pre_consume_user_sub_id" ON "subscription_pre_consume_records" USING btree ("user_subscription_id");--> statement-breakpoint
CREATE INDEX "idx_sub_pre_consume_updated_at" ON "subscription_pre_consume_records" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "idx_user_subscriptions_consume_order" ON "user_subscriptions" USING btree ("user_id","status","end_time","id");--> statement-breakpoint
CREATE INDEX "idx_user_subscriptions_status_end_time" ON "user_subscriptions" USING btree ("status","end_time");--> statement-breakpoint
CREATE INDEX "idx_user_subscriptions_status_next_reset" ON "user_subscriptions" USING btree ("status","next_reset_time");--> statement-breakpoint
CREATE INDEX "idx_user_subscriptions_plan_id" ON "user_subscriptions" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "idx_user_subscriptions_deleted_at" ON "user_subscriptions" USING btree ("deleted_at");