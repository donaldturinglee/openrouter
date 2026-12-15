-- Archive old invitation links and untransferred rewards without changing available quota.
DO $$
BEGIN
    LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (
        SELECT 1 FROM "users"
        WHERE "aff_code" IS NOT NULL OR "aff_count" <> 0 OR "inviter_id" <> 0
           OR "aff_quota" <> 0 OR "aff_history" <> 0
    ) THEN
        CREATE TABLE "archived_user_referrals" AS
            SELECT "id" AS "user_id", "aff_code", "aff_count", "inviter_id", "aff_quota", "aff_history"
            FROM "users"
            WHERE "aff_code" IS NOT NULL OR "aff_count" <> 0 OR "inviter_id" <> 0
               OR "aff_quota" <> 0 OR "aff_history" <> 0;
    END IF;
END $$;
--> statement-breakpoint
DROP INDEX "unique_users_aff_code";--> statement-breakpoint
DROP INDEX "index_users_on_inviter_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "aff_quota";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "aff_history";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "aff_code";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "aff_count";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "inviter_id";
