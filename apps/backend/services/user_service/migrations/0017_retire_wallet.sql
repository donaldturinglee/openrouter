-- Archive retired balances only. Historical usage, logs and token secrets stay in place.
DO $$
BEGIN
    LOCK TABLE users, tokens, checkins IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM users WHERE quota <> 0) THEN
        CREATE TABLE archived_user_balances AS
            SELECT id AS user_id, quota FROM users WHERE quota <> 0;
    END IF;
    IF EXISTS (SELECT 1 FROM tokens) THEN
        CREATE TABLE archived_token_limits AS
            SELECT id AS token_id, status, remain_quota, unlimited_quota, allow_user_quota_query FROM tokens;
    END IF;
    IF EXISTS (SELECT 1 FROM checkins) THEN
        ALTER TABLE checkins RENAME TO archived_checkins;
    ELSE
        DROP TABLE checkins;
    END IF;
END $$;
--> statement-breakpoint
-- Only the old automatically exhausted state is retired. Keep manual disables and expiry.
UPDATE tokens SET status = CASE
    WHEN expired_time <> -1 AND expired_time < EXTRACT(EPOCH FROM now())::bigint THEN 3
    ELSE 1
END WHERE status = 4 AND deleted_at IS NULL;
--> statement-breakpoint
UPDATE users SET setting = setting - 'quota_warning_enabled' - 'quota_warning_threshold'
WHERE jsonb_typeof(setting) = 'object' AND setting ?| ARRAY['quota_warning_enabled', 'quota_warning_threshold'];
--> statement-breakpoint
UPDATE user_access_tokens
SET scopes = (scopes::jsonb - 'wallet:read' - 'wallet:write')::text
WHERE scopes LIKE '%wallet:%' AND jsonb_typeof(scopes::jsonb) = 'array';
--> statement-breakpoint
-- The task usage calculation no longer needs a copy of the API key.
UPDATE tasks
SET billing_context = (billing_context::jsonb - 'rawTokenKey' - 'tokenUnlimited')::text
WHERE billing_context LIKE '%"rawTokenKey"%' OR billing_context LIKE '%"tokenUnlimited"%';
--> statement-breakpoint
ALTER TABLE "tokens" DROP COLUMN "remain_quota";--> statement-breakpoint
ALTER TABLE "tokens" DROP COLUMN "unlimited_quota";--> statement-breakpoint
ALTER TABLE "tokens" DROP COLUMN "allow_user_quota_query";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "quota";
