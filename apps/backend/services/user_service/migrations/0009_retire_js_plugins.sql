-- Retain uploaded sources for recovery only when a deployment has saved scripts.
DO $$
BEGIN
    LOCK TABLE "task_plugins" IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM "task_plugins") THEN
        ALTER TABLE "task_plugins" RENAME TO "archived_task_plugins";
    ELSE
        DROP TABLE "task_plugins";
    END IF;
END $$;
--> statement-breakpoint
UPDATE "channels" SET "status" = 2 WHERE "type" = 61;
--> statement-breakpoint
UPDATE "abilities" SET "enabled" = false
WHERE "channel_id" IN (SELECT "id" FROM "channels" WHERE "type" = 61);
--> statement-breakpoint
UPDATE "options" SET "key" = 'billing_setting.task_billing_expr'
WHERE "key" = 'billing_setting.plugin_billing_expr'
  AND NOT EXISTS (SELECT 1 FROM "options" WHERE "key" = 'billing_setting.task_billing_expr');
