-- Retain historical records outside the live schema. Quotas and entitlements stay in place.
DO $$
BEGIN
    LOCK TABLE "top_ups", "subscription_orders", "subscription_plans", "user_subscriptions", "users" IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM "top_ups") THEN
        ALTER TABLE "top_ups" RENAME TO "archived_top_ups";
    ELSE
        DROP TABLE "top_ups";
    END IF;
    IF EXISTS (SELECT 1 FROM "subscription_orders") THEN
        ALTER TABLE "subscription_orders" RENAME TO "archived_subscription_orders";
    ELSE
        DROP TABLE "subscription_orders";
    END IF;
    IF EXISTS (SELECT 1 FROM "users" WHERE "stripe_customer" <> '') THEN
        CREATE TABLE "archived_payment_customers" AS
            SELECT "id" AS "user_id", "stripe_customer" FROM "users" WHERE "stripe_customer" <> '';
    END IF;
    IF EXISTS (SELECT 1 FROM "subscription_plans") THEN
        CREATE TABLE "archived_subscription_plan_prices" AS
            SELECT "id" AS "plan_id", "currency", "price_amount", "max_purchase_per_user",
                   "creem_product_id", "waffo_pancake_product_id" FROM "subscription_plans";
    END IF;
    IF EXISTS (SELECT 1 FROM "user_subscriptions" WHERE "order_id" <> 0) THEN
        CREATE TABLE "archived_subscription_order_links" AS
            SELECT "id" AS "subscription_id", "order_id" FROM "user_subscriptions" WHERE "order_id" <> 0;
    END IF;
END $$;
--> statement-breakpoint
DROP INDEX "index_users_on_stripe_customer";--> statement-breakpoint
ALTER TABLE "user_subscriptions" ALTER COLUMN "source" SET DEFAULT 'admin_bind';--> statement-breakpoint
ALTER TABLE "subscription_plans" DROP COLUMN "currency";--> statement-breakpoint
ALTER TABLE "subscription_plans" DROP COLUMN "price_amount";--> statement-breakpoint
ALTER TABLE "subscription_plans" DROP COLUMN "max_purchase_per_user";--> statement-breakpoint
ALTER TABLE "subscription_plans" DROP COLUMN "creem_product_id";--> statement-breakpoint
ALTER TABLE "subscription_plans" DROP COLUMN "waffo_pancake_product_id";--> statement-breakpoint
ALTER TABLE "user_subscriptions" DROP COLUMN "order_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "stripe_customer";
