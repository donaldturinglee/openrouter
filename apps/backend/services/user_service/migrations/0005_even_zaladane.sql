CREATE TABLE "authz_roles" (
	"id" serial PRIMARY KEY NOT NULL,
	"code" varchar(64) NOT NULL,
	"name" varchar(128) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "casbin_rule" (
	"id" serial PRIMARY KEY NOT NULL,
	"ptype" varchar(16) DEFAULT 'p' NOT NULL,
	"v0" varchar(128) DEFAULT '' NOT NULL,
	"v1" varchar(128) DEFAULT '' NOT NULL,
	"v2" varchar(128) DEFAULT '' NOT NULL,
	"v3" varchar(128) DEFAULT 'allow' NOT NULL,
	"v4" varchar(128) DEFAULT '' NOT NULL,
	"v5" varchar(128) DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_access_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"name" varchar(128) NOT NULL,
	"token_hash" char(64) NOT NULL,
	"token_hint" varchar(16) NOT NULL,
	"scopes" text DEFAULT '[]' NOT NULL,
	"expires_at" bigint DEFAULT 0 NOT NULL,
	"last_used_at" bigint DEFAULT 0 NOT NULL,
	"last_used_ip" varchar(128) DEFAULT '' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"category" varchar(32) NOT NULL,
	"action" varchar(128) NOT NULL,
	"actor_user_id" integer DEFAULT 0 NOT NULL,
	"actor_username" varchar(255) DEFAULT '' NOT NULL,
	"actor_role" integer DEFAULT 0 NOT NULL,
	"target_user_id" integer DEFAULT 0 NOT NULL,
	"target_type" varchar(64) DEFAULT '' NOT NULL,
	"target_id" varchar(128) DEFAULT '' NOT NULL,
	"auth_method" varchar(32) DEFAULT '' NOT NULL,
	"access_token_id" integer DEFAULT 0 NOT NULL,
	"session_id" varchar(64) DEFAULT '' NOT NULL,
	"status" varchar(32) DEFAULT 'success' NOT NULL,
	"status_code" integer DEFAULT 200 NOT NULL,
	"ip" varchar(128) DEFAULT '' NOT NULL,
	"user_agent" text DEFAULT '' NOT NULL,
	"request_id" varchar(128) DEFAULT '' NOT NULL,
	"method" varchar(16) DEFAULT '' NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"metadata" text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custom_oauth_providers" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" varchar(64) NOT NULL,
	"name" varchar(128) NOT NULL,
	"icon" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"well_known" text DEFAULT '' NOT NULL,
	"issuer" text DEFAULT '' NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text NOT NULL,
	"authorization_endpoint" text NOT NULL,
	"token_endpoint" text NOT NULL,
	"userinfo_endpoint" text DEFAULT '' NOT NULL,
	"scopes" text DEFAULT 'openid profile email' NOT NULL,
	"auth_style" integer DEFAULT 0 NOT NULL,
	"use_pkce" boolean DEFAULT true NOT NULL,
	"id_path" varchar(255) DEFAULT 'sub' NOT NULL,
	"username_path" varchar(255) DEFAULT 'preferred_username' NOT NULL,
	"display_name_path" varchar(255) DEFAULT 'name' NOT NULL,
	"email_path" varchar(255) DEFAULT 'email' NOT NULL,
	"email_verified_path" varchar(255) DEFAULT 'email_verified' NOT NULL,
	"access_policy" text DEFAULT '' NOT NULL,
	"access_denied_message" text DEFAULT '' NOT NULL,
	"auto_register" boolean DEFAULT true NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "external_identity_claims" (
	"id" serial PRIMARY KEY NOT NULL,
	"provider_type" varchar(32) NOT NULL,
	"provider_key" varchar(128) NOT NULL,
	"external_id" varchar(255) NOT NULL,
	"user_id" integer NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_oauth_bindings" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"provider_id" integer NOT NULL,
	"external_id" varchar(255) NOT NULL,
	"external_username" varchar(255) DEFAULT '' NOT NULL,
	"external_email" varchar(255) DEFAULT '' NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey_credentials" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"credential_id" varchar(512) NOT NULL,
	"public_key" text NOT NULL,
	"algorithm" integer DEFAULT -7 NOT NULL,
	"sign_count" bigint DEFAULT 0 NOT NULL,
	"rp_id" varchar(255) DEFAULT '' NOT NULL,
	"transports" text DEFAULT '[]' NOT NULL,
	"aaguid" varchar(64) DEFAULT '' NOT NULL,
	"backup_eligible" boolean DEFAULT false NOT NULL,
	"backup_state" boolean DEFAULT false NOT NULL,
	"display_name" varchar(128) DEFAULT '' NOT NULL,
	"last_used_at" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "two_fa_backup_codes" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"code_hash" text NOT NULL,
	"used_at" bigint,
	"created_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "two_fas" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"secret" text NOT NULL,
	"is_enabled" boolean DEFAULT false NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" bigint DEFAULT 0 NOT NULL,
	"last_used_step" bigint DEFAULT -1 NOT NULL,
	"enabled_at" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "unique_authz_roles_code" ON "authz_roles" USING btree ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_casbin_rule_tuple" ON "casbin_rule" USING btree ("ptype","v0","v1","v2","v3","v4","v5");--> statement-breakpoint
CREATE INDEX "idx_casbin_rule_subject" ON "casbin_rule" USING btree ("ptype","v0");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_user_access_tokens_token_hash" ON "user_access_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_user_access_tokens_user_id" ON "user_access_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_user_access_tokens_expires_at" ON "user_access_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_created_at" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_category_created" ON "audit_logs" USING btree ("category","created_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_actor_created" ON "audit_logs" USING btree ("actor_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_target_created" ON "audit_logs" USING btree ("target_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_custom_oauth_providers_slug" ON "custom_oauth_providers" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "idx_custom_oauth_providers_enabled" ON "custom_oauth_providers" USING btree ("enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_external_identity_claims_owner" ON "external_identity_claims" USING btree ("provider_type","provider_key","external_id");--> statement-breakpoint
CREATE INDEX "idx_external_identity_claims_user_id" ON "external_identity_claims" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_user_oauth_bindings_provider_external" ON "user_oauth_bindings" USING btree ("provider_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_user_oauth_bindings_user_provider" ON "user_oauth_bindings" USING btree ("user_id","provider_id");--> statement-breakpoint
CREATE INDEX "idx_user_oauth_bindings_user_id" ON "user_oauth_bindings" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_user_oauth_bindings_provider_id" ON "user_oauth_bindings" USING btree ("provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_passkey_credentials_user_id" ON "passkey_credentials" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_passkey_credentials_credential_id" ON "passkey_credentials" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "idx_passkey_credentials_rp_id" ON "passkey_credentials" USING btree ("rp_id");--> statement-breakpoint
CREATE INDEX "idx_two_fa_backup_codes_user_id" ON "two_fa_backup_codes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_two_fa_backup_codes_user_unused" ON "two_fa_backup_codes" USING btree ("user_id","used_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_two_fas_user_id" ON "two_fas" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_two_fas_is_enabled" ON "two_fas" USING btree ("is_enabled");