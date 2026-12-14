CREATE TABLE "perf_metrics" (
	"id" serial PRIMARY KEY NOT NULL,
	"bucket_time" bigint NOT NULL,
	"granularity" varchar(16) DEFAULT 'hour' NOT NULL,
	"model_name" varchar(191) DEFAULT '' NOT NULL,
	"group" varchar(64) DEFAULT 'default' NOT NULL,
	"channel_id" integer DEFAULT 0 NOT NULL,
	"total_count" integer DEFAULT 0 NOT NULL,
	"success_count" integer DEFAULT 0 NOT NULL,
	"upstream_error_count" integer DEFAULT 0 NOT NULL,
	"client_error_count" integer DEFAULT 0 NOT NULL,
	"gateway_error_count" integer DEFAULT 0 NOT NULL,
	"rate_limit_count" integer DEFAULT 0 NOT NULL,
	"timeout_count" integer DEFAULT 0 NOT NULL,
	"ttft_sum_ms" bigint DEFAULT 0 NOT NULL,
	"ttft_count" integer DEFAULT 0 NOT NULL,
	"latency_sum_ms" bigint DEFAULT 0 NOT NULL,
	"latency_count" integer DEFAULT 0 NOT NULL,
	"output_tokens_sum" bigint DEFAULT 0 NOT NULL,
	"tps_duration_sum_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quota_data" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer DEFAULT 0 NOT NULL,
	"username" varchar(191) DEFAULT '' NOT NULL,
	"token_id" integer DEFAULT 0 NOT NULL,
	"token_name" varchar(191) DEFAULT '' NOT NULL,
	"model_name" varchar(191) DEFAULT '' NOT NULL,
	"group" varchar(64) DEFAULT 'default' NOT NULL,
	"channel_id" integer DEFAULT 0 NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"quota" bigint DEFAULT 0 NOT NULL,
	"token_used" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "system_tasks" (
	"id" serial PRIMARY KEY NOT NULL,
	"type" varchar(64) NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"active_key" varchar(191),
	"trigger_source" varchar(32) DEFAULT 'scheduled' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"progress_message" text DEFAULT '' NOT NULL,
	"payload" text DEFAULT '{}' NOT NULL,
	"result" text DEFAULT '{}' NOT NULL,
	"error_message" text DEFAULT '' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"started_at" bigint DEFAULT 0 NOT NULL,
	"finished_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_perf_metrics_bucket_unique" ON "perf_metrics" USING btree ("bucket_time","granularity","model_name","group","channel_id");--> statement-breakpoint
CREATE INDEX "idx_perf_metrics_model_bucket" ON "perf_metrics" USING btree ("model_name","bucket_time");--> statement-breakpoint
CREATE INDEX "idx_perf_metrics_bucket_time" ON "perf_metrics" USING btree ("bucket_time");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_quota_data_hourly_dim_unique" ON "quota_data" USING btree ("created_at","user_id","token_id","model_name","group","channel_id");--> statement-breakpoint
CREATE INDEX "idx_quota_data_created_at" ON "quota_data" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_quota_data_user_created" ON "quota_data" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_quota_data_model_created" ON "quota_data" USING btree ("model_name","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_system_tasks_active_key" ON "system_tasks" USING btree ("active_key");--> statement-breakpoint
CREATE INDEX "idx_system_tasks_type_id" ON "system_tasks" USING btree ("type","id");--> statement-breakpoint
CREATE INDEX "idx_system_tasks_created_at" ON "system_tasks" USING btree ("created_at");