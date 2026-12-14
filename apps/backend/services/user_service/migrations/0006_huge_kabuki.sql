CREATE TABLE "midjourneys" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code" integer DEFAULT 1 NOT NULL,
	"user_id" integer NOT NULL,
	"token_id" integer DEFAULT 0 NOT NULL,
	"action" varchar(64) DEFAULT '' NOT NULL,
	"mj_id" varchar(128) NOT NULL,
	"prompt" text DEFAULT '' NOT NULL,
	"prompt_en" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"state" text DEFAULT '' NOT NULL,
	"submit_time" bigint DEFAULT 0 NOT NULL,
	"start_time" bigint DEFAULT 0 NOT NULL,
	"finish_time" bigint DEFAULT 0 NOT NULL,
	"image_url" text DEFAULT '' NOT NULL,
	"video_url" text DEFAULT '' NOT NULL,
	"status" varchar(32) DEFAULT 'SUBMITTED' NOT NULL,
	"progress" varchar(32) DEFAULT '0%' NOT NULL,
	"fail_reason" text DEFAULT '' NOT NULL,
	"channel_id" integer DEFAULT 0 NOT NULL,
	"quota" bigint DEFAULT 0 NOT NULL,
	"buttons" text DEFAULT '[]' NOT NULL,
	"properties" text DEFAULT '{}' NOT NULL,
	"mode" varchar(32) DEFAULT 'fast' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_plugins" (
	"id" serial PRIMARY KEY NOT NULL,
	"key" varchar(128) NOT NULL,
	"version" varchar(64) NOT NULL,
	"name" varchar(255) DEFAULT '' NOT NULL,
	"author" varchar(128) DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"source_hash" varchar(64) NOT NULL,
	"icon" text DEFAULT '' NOT NULL,
	"origin" varchar(32) DEFAULT 'manual' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"remark" text DEFAULT '' NOT NULL,
	"readme" text DEFAULT '' NOT NULL,
	"changelog" text DEFAULT '' NOT NULL,
	"meta_json" text DEFAULT '{}' NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"task_id" varchar(128) NOT NULL,
	"upstream_task_id" varchar(256) DEFAULT '' NOT NULL,
	"platform" varchar(64) NOT NULL,
	"user_id" integer NOT NULL,
	"token_id" integer DEFAULT 0 NOT NULL,
	"user_group" varchar(64) DEFAULT 'default' NOT NULL,
	"channel_id" integer NOT NULL,
	"model" varchar(128) DEFAULT '' NOT NULL,
	"mapped_model" varchar(128) DEFAULT '' NOT NULL,
	"action" varchar(64) DEFAULT 'generate' NOT NULL,
	"status" varchar(32) DEFAULT 'SUBMITTED' NOT NULL,
	"fail_reason" text DEFAULT '' NOT NULL,
	"submit_time" bigint DEFAULT 0 NOT NULL,
	"start_time" bigint DEFAULT 0 NOT NULL,
	"finish_time" bigint DEFAULT 0 NOT NULL,
	"progress" varchar(32) DEFAULT '0%' NOT NULL,
	"quota" bigint DEFAULT 0 NOT NULL,
	"billing_context" text DEFAULT '{}' NOT NULL,
	"properties" text DEFAULT '{}' NOT NULL,
	"data" text DEFAULT '{}' NOT NULL,
	"private_data" text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_midjourneys_mj_id" ON "midjourneys" USING btree ("mj_id");--> statement-breakpoint
CREATE INDEX "idx_midjourneys_user_submit" ON "midjourneys" USING btree ("user_id","submit_time");--> statement-breakpoint
CREATE INDEX "idx_midjourneys_status_channel" ON "midjourneys" USING btree ("status","channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_task_plugins_key_version" ON "task_plugins" USING btree ("key","version");--> statement-breakpoint
CREATE INDEX "idx_task_plugins_key_active_enabled" ON "task_plugins" USING btree ("key","active","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_tasks_task_id" ON "tasks" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "idx_tasks_user_created" ON "tasks" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_tasks_status_updated" ON "tasks" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "idx_tasks_platform_channel_status" ON "tasks" USING btree ("platform","channel_id","status");