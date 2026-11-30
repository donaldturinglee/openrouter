CREATE TABLE "logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer DEFAULT 0 NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"type" integer DEFAULT 0 NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"username" varchar(255) DEFAULT '' NOT NULL,
	"token_name" varchar(255) DEFAULT '' NOT NULL,
	"model_name" varchar(255) DEFAULT '' NOT NULL,
	"quota" bigint DEFAULT 0 NOT NULL,
	"prompt_tokens" integer DEFAULT 0 NOT NULL,
	"completion_tokens" integer DEFAULT 0 NOT NULL,
	"use_time" integer DEFAULT 0 NOT NULL,
	"is_stream" boolean DEFAULT false NOT NULL,
	"channel_id" integer DEFAULT 0 NOT NULL,
	"token_id" integer DEFAULT 0 NOT NULL,
	"group" varchar(64) DEFAULT '' NOT NULL,
	"ip" varchar(64) DEFAULT '' NOT NULL,
	"request_id" varchar(64) DEFAULT '' NOT NULL,
	"upstream_request_id" varchar(128) DEFAULT '' NOT NULL,
	"other" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_created_at_id" ON "logs" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "idx_user_id_id" ON "logs" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "idx_logs_user_id" ON "logs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_created_at_type" ON "logs" USING btree ("created_at","type");--> statement-breakpoint
CREATE INDEX "idx_logs_username" ON "logs" USING btree ("username");--> statement-breakpoint
CREATE INDEX "index_username_model_name" ON "logs" USING btree ("model_name","username");--> statement-breakpoint
CREATE INDEX "idx_logs_token_name" ON "logs" USING btree ("token_name");--> statement-breakpoint
CREATE INDEX "idx_logs_model_name" ON "logs" USING btree ("model_name");--> statement-breakpoint
CREATE INDEX "idx_logs_channel_id" ON "logs" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "idx_logs_token_id" ON "logs" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "idx_logs_group" ON "logs" USING btree ("group");--> statement-breakpoint
CREATE INDEX "idx_logs_ip" ON "logs" USING btree ("ip");--> statement-breakpoint
CREATE INDEX "idx_logs_request_id" ON "logs" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "idx_logs_upstream_request_id" ON "logs" USING btree ("upstream_request_id");