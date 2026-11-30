CREATE TABLE "abilities" (
	"group" varchar(64) NOT NULL,
	"model" varchar(255) NOT NULL,
	"channel_id" integer NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"priority" bigint DEFAULT 0,
	"weight" integer DEFAULT 0 NOT NULL,
	"tag" varchar(255),
	CONSTRAINT "pk_abilities" PRIMARY KEY("group","model","channel_id")
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" serial PRIMARY KEY NOT NULL,
	"type" integer DEFAULT 0 NOT NULL,
	"key" text DEFAULT '' NOT NULL,
	"openai_organization" text,
	"test_model" text,
	"status" integer DEFAULT 1 NOT NULL,
	"name" varchar(255) DEFAULT '' NOT NULL,
	"weight" integer DEFAULT 0,
	"created_time" bigint DEFAULT 0 NOT NULL,
	"test_time" bigint DEFAULT 0 NOT NULL,
	"response_time" integer DEFAULT 0 NOT NULL,
	"base_url" text DEFAULT '',
	"other" text DEFAULT '' NOT NULL,
	"balance" double precision DEFAULT 0 NOT NULL,
	"balance_updated_time" bigint DEFAULT 0 NOT NULL,
	"models" text DEFAULT '' NOT NULL,
	"group" varchar(64) DEFAULT 'default' NOT NULL,
	"used_quota" bigint DEFAULT 0 NOT NULL,
	"model_mapping" text,
	"status_code_mapping" varchar(1024) DEFAULT '',
	"priority" bigint DEFAULT 0,
	"auto_ban" integer DEFAULT 1,
	"other_info" text DEFAULT '' NOT NULL,
	"tag" varchar(255),
	"setting" text,
	"param_override" text,
	"header_override" text,
	"remark" varchar(255),
	"channel_info" jsonb DEFAULT '{"is_multi_key":false,"multi_key_size":0,"multi_key_status_list":null,"multi_key_disabled_reason":null,"multi_key_disabled_time":null,"multi_key_polling_index":0,"multi_key_mode":""}'::jsonb NOT NULL,
	"settings" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "models" (
	"id" serial PRIMARY KEY NOT NULL,
	"model_name" varchar(128) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" varchar(128) DEFAULT '' NOT NULL,
	"tags" varchar(255) DEFAULT '' NOT NULL,
	"vendor_id" integer DEFAULT 0 NOT NULL,
	"endpoints" text DEFAULT '' NOT NULL,
	"status" integer DEFAULT 1 NOT NULL,
	"sync_official" integer DEFAULT 1 NOT NULL,
	"name_rule" integer DEFAULT 0 NOT NULL,
	"created_time" bigint DEFAULT 0 NOT NULL,
	"updated_time" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "prefill_groups" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(64) NOT NULL,
	"type" varchar(32) NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"description" varchar(255) DEFAULT '' NOT NULL,
	"created_time" bigint DEFAULT 0 NOT NULL,
	"updated_time" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "vendors" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(128) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" varchar(128) DEFAULT '' NOT NULL,
	"status" integer DEFAULT 1 NOT NULL,
	"created_time" bigint DEFAULT 0 NOT NULL,
	"updated_time" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer DEFAULT 0 NOT NULL,
	"key" varchar(128) NOT NULL,
	"status" integer DEFAULT 1 NOT NULL,
	"name" varchar(255) DEFAULT '' NOT NULL,
	"created_time" bigint DEFAULT 0 NOT NULL,
	"accessed_time" bigint DEFAULT 0 NOT NULL,
	"expired_time" bigint DEFAULT -1 NOT NULL,
	"remain_quota" bigint DEFAULT 0 NOT NULL,
	"unlimited_quota" boolean DEFAULT false NOT NULL,
	"model_limits_enabled" boolean DEFAULT false NOT NULL,
	"model_limits" text DEFAULT '' NOT NULL,
	"allow_ips" text DEFAULT '',
	"used_quota" bigint DEFAULT 0 NOT NULL,
	"group" varchar(64) DEFAULT '' NOT NULL,
	"cross_group_retry" boolean DEFAULT false NOT NULL,
	"auto_groups" text DEFAULT '' NOT NULL,
	"allow_user_quota_query" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "idx_abilities_channel_id" ON "abilities" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "idx_abilities_priority" ON "abilities" USING btree ("priority");--> statement-breakpoint
CREATE INDEX "idx_abilities_weight" ON "abilities" USING btree ("weight");--> statement-breakpoint
CREATE INDEX "idx_abilities_tag" ON "abilities" USING btree ("tag");--> statement-breakpoint
CREATE INDEX "idx_channels_name" ON "channels" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_channels_tag" ON "channels" USING btree ("tag");--> statement-breakpoint
CREATE UNIQUE INDEX "uk_model_name_delete_at" ON "models" USING btree ("model_name","deleted_at");--> statement-breakpoint
CREATE INDEX "idx_models_vendor_id" ON "models" USING btree ("vendor_id");--> statement-breakpoint
CREATE INDEX "idx_models_deleted_at" ON "models" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uk_prefill_name" ON "prefill_groups" USING btree ("name") WHERE "prefill_groups"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_prefill_groups_type" ON "prefill_groups" USING btree ("type");--> statement-breakpoint
CREATE INDEX "idx_prefill_groups_deleted_at" ON "prefill_groups" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uk_vendor_name_delete_at" ON "vendors" USING btree ("name","deleted_at");--> statement-breakpoint
CREATE INDEX "idx_vendors_deleted_at" ON "vendors" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_tokens_key" ON "tokens" USING btree ("key");--> statement-breakpoint
CREATE INDEX "idx_tokens_user_id" ON "tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tokens_name" ON "tokens" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_tokens_deleted_at" ON "tokens" USING btree ("deleted_at");