CREATE TABLE "auth_flows" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"token_hash" char(64) NOT NULL,
	"purpose" varchar(32) NOT NULL,
	"provider" varchar(64) DEFAULT '' NOT NULL,
	"intent" varchar(16) DEFAULT '' NOT NULL,
	"user_id" integer DEFAULT 0 NOT NULL,
	"session_id" varchar(64) DEFAULT '' NOT NULL,
	"payload" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "login_encryption_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"slot" varchar(32) NOT NULL,
	"private_key_pem" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"sid" varchar(64) PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"user_auth_version" bigint NOT NULL,
	"status" varchar(16) NOT NULL,
	"refresh_hash" char(64) NOT NULL,
	"previous_refresh_hash" varchar(64) DEFAULT '' NOT NULL,
	"previous_valid_until" bigint DEFAULT 0 NOT NULL,
	"login_method" varchar(32) NOT NULL,
	"ip" varchar(64) DEFAULT '' NOT NULL,
	"user_agent" text DEFAULT '' NOT NULL,
	"created_at" bigint NOT NULL,
	"last_active_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint DEFAULT 0 NOT NULL,
	"revoked_reason" varchar(64) DEFAULT '' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "setting" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "setting" SET DATA TYPE jsonb USING CASE WHEN btrim("setting") = '' THEN '{}'::jsonb ELSE "setting"::jsonb END;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "setting" SET DEFAULT '{}'::jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "unique_auth_flows_token_hash" ON "auth_flows" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_auth_flow_purpose_expiry" ON "auth_flows" USING btree ("purpose","expires_at");--> statement-breakpoint
CREATE INDEX "idx_auth_flows_user_id" ON "auth_flows" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_auth_flows_session_id" ON "auth_flows" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_auth_flows_consumed_at" ON "auth_flows" USING btree ("consumed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_login_encryption_keys_slot" ON "login_encryption_keys" USING btree ("slot");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_user_status_expiry" ON "user_sessions" USING btree ("user_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_user_created" ON "user_sessions" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_status_revoked" ON "user_sessions" USING btree ("status","revoked_at");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_expires_at" ON "user_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "index_users_on_github_id" ON "users" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "index_users_on_discord_id" ON "users" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "index_users_on_oidc_id" ON "users" USING btree ("oidc_id");--> statement-breakpoint
CREATE INDEX "index_users_on_wechat_id" ON "users" USING btree ("wechat_id");--> statement-breakpoint
CREATE INDEX "index_users_on_telegram_id" ON "users" USING btree ("telegram_id");--> statement-breakpoint
CREATE INDEX "index_users_on_linux_do_id" ON "users" USING btree ("linux_do_id");--> statement-breakpoint
CREATE INDEX "index_users_on_stripe_customer" ON "users" USING btree ("stripe_customer");