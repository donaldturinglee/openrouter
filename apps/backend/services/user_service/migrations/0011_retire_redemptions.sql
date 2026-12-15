-- Keep historical records offline without modifying balances, orders, or logs.
DO $$
BEGIN
    LOCK TABLE "redemptions" IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM "redemptions") THEN
        ALTER TABLE "redemptions" RENAME TO "archived_redemptions";
    ELSE
        DROP TABLE "redemptions";
    END IF;
END $$;
