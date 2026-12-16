LOCK TABLE users, authz_roles, casbin_rule IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE "permissions" (
	"id" serial PRIMARY KEY NOT NULL,
	"resource" varchar(128) NOT NULL,
	"action" varchar(128) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "role_permissions" (
	"role_id" integer NOT NULL,
	"permission_id" integer NOT NULL,
	"effect" varchar(5) DEFAULT 'allow' NOT NULL,
	CONSTRAINT "role_permissions_role_id_permission_id_pk" PRIMARY KEY("role_id","permission_id"),
	CONSTRAINT "role_permissions_effect" CHECK ("role_permissions"."effect" IN ('allow','deny'))
);
--> statement-breakpoint
CREATE TABLE "user_roles" (
	"user_id" integer NOT NULL,
	"role_id" integer NOT NULL,
	CONSTRAINT "user_roles_user_id_role_id_pk" PRIMARY KEY("user_id","role_id")
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"password_hash" text NOT NULL,
	"email" varchar(50) DEFAULT '' NOT NULL,
	"status" integer DEFAULT 1 NOT NULL,
	"auth_version" bigint DEFAULT 1 NOT NULL,
	"last_login_at" bigint DEFAULT 0 NOT NULL,
	"github_id" varchar(255) DEFAULT '' NOT NULL,
	"discord_id" varchar(255) DEFAULT '' NOT NULL,
	"oidc_id" varchar(255) DEFAULT '' NOT NULL,
	"wechat_id" varchar(255) DEFAULT '' NOT NULL,
	"telegram_id" varchar(255) DEFAULT '' NOT NULL,
	"linux_do_id" varchar(255) DEFAULT '' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "authz_roles" RENAME TO "roles";--> statement-breakpoint
ALTER SEQUENCE "authz_roles_id_seq" RENAME TO "roles_id_seq";--> statement-breakpoint
ALTER TABLE "roles" RENAME CONSTRAINT "authz_roles_pkey" TO "roles_pkey";--> statement-breakpoint
DROP INDEX "unique_authz_roles_code";--> statement-breakpoint
DROP INDEX "index_users_on_email";--> statement-breakpoint
DROP INDEX "index_users_on_github_id";--> statement-breakpoint
DROP INDEX "index_users_on_discord_id";--> statement-breakpoint
DROP INDEX "index_users_on_oidc_id";--> statement-breakpoint
DROP INDEX "index_users_on_wechat_id";--> statement-breakpoint
DROP INDEX "index_users_on_telegram_id";--> statement-breakpoint
DROP INDEX "index_users_on_linux_do_id";--> statement-breakpoint
DROP INDEX "index_users_on_role";--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "level" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "owner_user_id" integer;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "unique_permissions_resource_action" ON "permissions" USING btree ("resource","action");--> statement-breakpoint
CREATE INDEX "index_role_permissions_permission" ON "role_permissions" USING btree ("permission_id");--> statement-breakpoint
CREATE INDEX "index_user_roles_role" ON "user_roles" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "index_accounts_on_email" ON "accounts" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "index_accounts_on_github_id" ON "accounts" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "index_accounts_on_discord_id" ON "accounts" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "index_accounts_on_oidc_id" ON "accounts" USING btree ("oidc_id");--> statement-breakpoint
CREATE INDEX "index_accounts_on_wechat_id" ON "accounts" USING btree ("wechat_id");--> statement-breakpoint
CREATE INDEX "index_accounts_on_telegram_id" ON "accounts" USING btree ("telegram_id");--> statement-breakpoint
CREATE INDEX "index_accounts_on_linux_do_id" ON "accounts" USING btree ("linux_do_id");--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "unique_roles_code" ON "roles" USING btree ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "unique_roles_owner" ON "roles" USING btree ("owner_user_id");--> statement-breakpoint
-- Keep user ids and password hashes unchanged so sessions, tokens and audit history retain their owners.
INSERT INTO accounts (user_id, email, password_hash, status, auth_version, last_login_at,
                      github_id, discord_id, oidc_id, wechat_id, telegram_id, linux_do_id)
SELECT id, email, password, status, auth_version, last_login_at,
       github_id, discord_id, oidc_id, wechat_id, telegram_id, linux_do_id
FROM users;
--> statement-breakpoint
-- Imported roles can have explicit ids above the current serial sequence.
SELECT setval('roles_id_seq', max(id)) FROM roles
HAVING max(id) >= (SELECT last_value FROM roles_id_seq);
--> statement-breakpoint
INSERT INTO roles (code, name, level, builtin, created_at, updated_at)
SELECT code, name, level, true, extract(epoch FROM now())::bigint, extract(epoch FROM now())::bigint
FROM (VALUES ('common', 'Common User', 1), ('admin', 'Administrator', 10),
             ('root', 'Super Administrator', 100)) AS builtins(code, name, level)
ON CONFLICT (code) DO UPDATE SET builtin = true, level = excluded.level;
--> statement-breakpoint
INSERT INTO roles (code, name, level, builtin)
SELECT DISTINCT 'legacy-' || role, 'Legacy role ' || role, role, true FROM users
WHERE role NOT IN (1, 10, 100);
--> statement-breakpoint
INSERT INTO user_roles (user_id, role_id)
SELECT u.id, r.id FROM users u JOIN roles r ON r.builtin AND r.level=u.role
    AND r.code=CASE u.role WHEN 1 THEN 'common' WHEN 10 THEN 'admin' WHEN 100 THEN 'root'
               ELSE 'legacy-' || u.role END;
--> statement-breakpoint
-- Abort the migration before removing any source columns if a login or role failed to transfer.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM users u LEFT JOIN accounts a ON a.user_id = u.id
        WHERE a.user_id IS NULL
           OR (a.email, a.password_hash, a.status, a.auth_version, a.last_login_at,
               a.github_id, a.discord_id, a.oidc_id, a.wechat_id, a.telegram_id, a.linux_do_id)
              IS DISTINCT FROM
              (u.email, u.password, u.status, u.auth_version, u.last_login_at,
               u.github_id, u.discord_id, u.oidc_id, u.wechat_id, u.telegram_id, u.linux_do_id)
           OR NOT EXISTS (
               SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
               WHERE ur.user_id = u.id AND r.level = u.role
           )
    ) THEN
        RAISE EXCEPTION 'Incomplete account or role migration';
    END IF;
END $$;
--> statement-breakpoint
INSERT INTO permissions (resource, action) VALUES
    ('profile', 'read'),
    ('profile', 'write'),
    ('account_security', 'read'),
    ('account_security', 'write'),
    ('token', 'read'),
    ('token', 'write'),
    ('token', 'secret_view'),
    ('usage_log', 'read'),
    ('user', 'read'),
    ('user', 'write'),
    ('model_meta', 'read'),
    ('model_meta', 'write'),
    ('admin_log', 'read'),
    ('admin_log', 'write'),
    ('system_option', 'read'),
    ('system_option', 'write'),
    ('oauth_provider', 'read'),
    ('oauth_provider', 'write'),
    ('plugin_admin', 'read'),
    ('plugin_admin', 'write'),
    ('channel', 'read'),
    ('channel', 'operate'),
    ('channel', 'write'),
    ('channel', 'sensitive_write'),
    ('channel', 'secret_view'),
    ('audit', 'read');
--> statement-breakpoint
-- Apply the previous access matrix once. Runtime grants are read from the two join tables.
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
WHERE r.code='root'
   OR (r.code IN ('common','admin') AND p.resource IN ('profile','account_security','token','usage_log'))
   OR (r.code='admin' AND (p.resource IN ('user','model_meta','admin_log')
       OR (p.resource='channel' AND p.action IN ('read','operate','write'))));
--> statement-breakpoint
-- A personal role is assigned only to its owner. It has no console level of its own.
INSERT INTO roles (code, name, owner_user_id)
SELECT DISTINCT 'user:' || u.id, 'User permissions', u.id
FROM users u JOIN casbin_rule c ON c.v0='user:' || u.id WHERE c.ptype='p';
--> statement-breakpoint
INSERT INTO user_roles (user_id, role_id)
SELECT owner_user_id, id FROM roles WHERE owner_user_id IS NOT NULL;
--> statement-breakpoint
INSERT INTO permissions (resource, action)
SELECT DISTINCT v1, v2 FROM casbin_rule WHERE ptype='p' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO role_permissions (role_id, permission_id, effect)
SELECT r.id, p.id, CASE WHEN bool_or(c.v3='deny') THEN 'deny' ELSE 'allow' END
FROM casbin_rule c
JOIN roles r ON (r.owner_user_id IS NULL AND c.v0='role:' || r.code)
    OR (r.owner_user_id IS NOT NULL AND c.v0='user:' || r.owner_user_id)
JOIN permissions p ON p.resource=c.v1 AND p.action=c.v2
WHERE c.ptype='p' AND c.v3 IN ('allow','deny')
GROUP BY r.id, p.id
ON CONFLICT (role_id,permission_id) DO UPDATE SET effect=excluded.effect;
--> statement-breakpoint
-- Preserve the previous common/admin/root thresholds for any nonstandard legacy levels.
INSERT INTO role_permissions (role_id, permission_id, effect)
SELECT legacy.id, rp.permission_id, rp.effect
FROM roles legacy
JOIN roles base ON base.code = CASE WHEN legacy.level >= 100 THEN 'root'
                                    WHEN legacy.level >= 10 THEN 'admin' ELSE 'common' END
JOIN role_permissions rp ON rp.role_id=base.id
WHERE legacy.builtin AND legacy.level >= 1 AND legacy.code = 'legacy-' || legacy.level
ON CONFLICT (role_id, permission_id) DO NOTHING;
--> statement-breakpoint
-- Keep unrecognized policies for manual review without activating them.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM casbin_rule c WHERE c.ptype <> 'p' OR c.v3 NOT IN ('allow','deny')
        OR NOT EXISTS (SELECT 1 FROM roles r WHERE (r.owner_user_id IS NULL AND c.v0='role:' || r.code)
          OR (r.owner_user_id IS NOT NULL AND c.v0='user:' || r.owner_user_id))) THEN
        ALTER TABLE casbin_rule RENAME TO archived_casbin_rule;
    ELSE
        DROP TABLE casbin_rule;
    END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "password";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "role";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "status";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "email";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "github_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "discord_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "oidc_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "wechat_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "telegram_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "linux_do_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "last_login_at";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "auth_version";--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_personal_level" CHECK ("roles"."owner_user_id" IS NULL OR ("roles"."level"=0 AND NOT "roles"."builtin"));
