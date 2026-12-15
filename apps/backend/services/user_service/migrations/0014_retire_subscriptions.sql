-- Retain plan snapshots, usage and bindings for historical lookups only.
-- Leave account balances, group memberships and usage logs untouched.
DO $$
BEGIN
    LOCK TABLE "subscription_plans", "user_subscriptions", "subscription_pre_consume_records" IN ACCESS EXCLUSIVE MODE;

    IF EXISTS (SELECT 1 FROM "subscription_plans") THEN
        ALTER TABLE "subscription_plans" RENAME TO "archived_subscription_plans";
    ELSE
        DROP TABLE "subscription_plans";
    END IF;

    IF EXISTS (SELECT 1 FROM "user_subscriptions") THEN
        ALTER TABLE "user_subscriptions" RENAME TO "archived_user_subscriptions";
    ELSE
        DROP TABLE "user_subscriptions";
    END IF;

    IF EXISTS (SELECT 1 FROM "subscription_pre_consume_records") THEN
        ALTER TABLE "subscription_pre_consume_records" RENAME TO "archived_subscription_pre_consume_records";
    ELSE
        DROP TABLE "subscription_pre_consume_records";
    END IF;
END $$;
--> statement-breakpoint
UPDATE "users"
SET "setting" = "setting" - 'billing_preference'
WHERE jsonb_typeof("setting") = 'object' AND "setting" ? 'billing_preference';
