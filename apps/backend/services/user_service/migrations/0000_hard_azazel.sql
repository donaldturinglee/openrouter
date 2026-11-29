CREATE TABLE "options" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "setups" (
	"id" serial PRIMARY KEY NOT NULL,
	"version" varchar(50) NOT NULL,
	"initialized_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"username" varchar(255) NOT NULL,
	"password" text NOT NULL,
	"display_name" varchar(255) DEFAULT '' NOT NULL,
	"role" integer DEFAULT 1 NOT NULL,
	"status" integer DEFAULT 1 NOT NULL,
	"email" varchar(50) DEFAULT '' NOT NULL,
	"github_id" varchar(255) DEFAULT '' NOT NULL,
	"discord_id" varchar(255) DEFAULT '' NOT NULL,
	"oidc_id" varchar(255) DEFAULT '' NOT NULL,
	"wechat_id" varchar(255) DEFAULT '' NOT NULL,
	"telegram_id" varchar(255) DEFAULT '' NOT NULL,
	"linux_do_id" varchar(255) DEFAULT '' NOT NULL,
	"quota" bigint DEFAULT 0 NOT NULL,
	"used_quota" bigint DEFAULT 0 NOT NULL,
	"aff_quota" bigint DEFAULT 0 NOT NULL,
	"aff_history" bigint DEFAULT 0 NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"group" varchar(64) DEFAULT 'default' NOT NULL,
	"aff_code" varchar(32),
	"aff_count" integer DEFAULT 0 NOT NULL,
	"inviter_id" integer DEFAULT 0 NOT NULL,
	"setting" text DEFAULT '' NOT NULL,
	"remark" varchar(255) DEFAULT '' NOT NULL,
	"stripe_customer" varchar(64) DEFAULT '' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"last_login_at" bigint DEFAULT 0 NOT NULL,
	"auth_version" bigint DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "unique_users_username" ON "users" USING btree ("username");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_users_aff_code" ON "users" USING btree ("aff_code");--> statement-breakpoint
CREATE INDEX "index_users_on_display_name" ON "users" USING btree ("display_name");--> statement-breakpoint
CREATE INDEX "index_users_on_email" ON "users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "index_users_on_role" ON "users" USING btree ("role");--> statement-breakpoint
CREATE INDEX "index_users_on_inviter_id" ON "users" USING btree ("inviter_id");--> statement-breakpoint
CREATE INDEX "index_users_on_deleted_at" ON "users" USING btree ("deleted_at");