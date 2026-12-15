-- Preserve non-default routing metadata without copying API keys or personal details.
-- A channel that previously excluded default traffic must not become public.
DO $$
BEGIN
    LOCK TABLE "users", "tokens", "channels", "abilities", "tasks", "logs", "quota_data", "perf_metrics" IN ACCESS EXCLUSIVE MODE;

    IF EXISTS (SELECT 1 FROM users WHERE "group" <> 'default') THEN
        CREATE TABLE archived_user_groups AS
            SELECT id, "group" FROM users WHERE "group" <> 'default';
    END IF;
    IF EXISTS (SELECT 1 FROM tokens WHERE "group" <> '' OR cross_group_retry OR auto_groups <> '') THEN
        CREATE TABLE archived_token_groups AS
            SELECT id, "group", cross_group_retry, auto_groups FROM tokens
            WHERE "group" <> '' OR cross_group_retry OR auto_groups <> '';
    END IF;
    IF EXISTS (SELECT 1 FROM channels WHERE "group" <> 'default') THEN
        CREATE TABLE archived_channel_groups AS
            SELECT id, status, "group" FROM channels WHERE "group" <> 'default';
    END IF;
    IF EXISTS (SELECT 1 FROM tasks WHERE user_group <> 'default') THEN
        CREATE TABLE archived_task_groups AS
            SELECT id, user_group FROM tasks WHERE user_group <> 'default';
    END IF;
    IF EXISTS (SELECT 1 FROM logs WHERE "group" NOT IN ('', 'default')) THEN
        CREATE TABLE archived_log_groups AS
            SELECT id, "group" FROM logs WHERE "group" NOT IN ('', 'default');
    END IF;

    UPDATE channels SET status = 2
    WHERE NOT ('default' = ANY(regexp_split_to_array(btrim("group"), '\s*,\s*')));

    -- Prefer the old default route. Keep one disabled row for restricted models.
    DELETE FROM abilities
    WHERE ("group", model, channel_id) IN (
        SELECT "group", model, channel_id FROM (
            SELECT *, row_number() OVER (
                PARTITION BY model, channel_id ORDER BY ("group" = 'default') DESC, "group"
            ) AS rn FROM abilities
        ) ranked WHERE rn > 1
    );
    UPDATE abilities SET enabled = false
    WHERE "group" <> 'default' OR channel_id IN (SELECT id FROM channels WHERE status <> 1);
END $$;
--> statement-breakpoint
-- Fold historical counters only when removing the dimension would cause a collision.
WITH merged AS (
    SELECT min(id) AS keep, sum(count) AS count, sum(quota) AS quota, sum(token_used) AS token_used
    FROM quota_data
    GROUP BY created_at, user_id, token_id, model_name, channel_id
    HAVING count(*) > 1
)
UPDATE quota_data q SET count = m.count, quota = m.quota, token_used = m.token_used
FROM merged m WHERE q.id = m.keep;
--> statement-breakpoint
DELETE FROM quota_data WHERE id IN (
    SELECT id FROM (
        SELECT id, row_number() OVER (
            PARTITION BY created_at, user_id, token_id, model_name, channel_id ORDER BY id
        ) AS rn FROM quota_data
    ) ranked WHERE rn > 1
);
--> statement-breakpoint
WITH merged AS (
    SELECT min(id) AS keep,
        sum(total_count) AS total_count,
        sum(success_count) AS success_count,
        sum(upstream_error_count) AS upstream_error_count,
        sum(client_error_count) AS client_error_count,
        sum(gateway_error_count) AS gateway_error_count,
        sum(rate_limit_count) AS rate_limit_count,
        sum(timeout_count) AS timeout_count,
        sum(ttft_sum_ms) AS ttft_sum_ms, sum(ttft_count) AS ttft_count,
        sum(latency_sum_ms) AS latency_sum_ms, sum(latency_count) AS latency_count,
        sum(output_tokens_sum) AS output_tokens_sum,
        sum(tps_duration_sum_ms) AS tps_duration_sum_ms, max(updated_at) AS updated_at
    FROM perf_metrics
    GROUP BY bucket_time, granularity, model_name, channel_id
    HAVING count(*) > 1
)
UPDATE perf_metrics p SET
    total_count = m.total_count, success_count = m.success_count,
    upstream_error_count = m.upstream_error_count, client_error_count = m.client_error_count,
    gateway_error_count = m.gateway_error_count, rate_limit_count = m.rate_limit_count,
    timeout_count = m.timeout_count, ttft_sum_ms = m.ttft_sum_ms, ttft_count = m.ttft_count,
    latency_sum_ms = m.latency_sum_ms, latency_count = m.latency_count,
    output_tokens_sum = m.output_tokens_sum, tps_duration_sum_ms = m.tps_duration_sum_ms,
    updated_at = m.updated_at
FROM merged m WHERE p.id = m.keep;
--> statement-breakpoint
DELETE FROM perf_metrics WHERE id IN (
    SELECT id FROM (
        SELECT id, row_number() OVER (
            PARTITION BY bucket_time, granularity, model_name, channel_id ORDER BY id
        ) AS rn FROM perf_metrics
    ) ranked WHERE rn > 1
);
--> statement-breakpoint
ALTER TABLE "abilities" DROP CONSTRAINT "pk_abilities";
--> statement-breakpoint
DROP INDEX "idx_logs_group";--> statement-breakpoint
DROP INDEX "idx_perf_metrics_bucket_unique";--> statement-breakpoint
DROP INDEX "idx_quota_data_hourly_dim_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_perf_metrics_bucket_unique" ON "perf_metrics" USING btree ("bucket_time","granularity","model_name","channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_quota_data_hourly_dim_unique" ON "quota_data" USING btree ("created_at","user_id","token_id","model_name","channel_id");--> statement-breakpoint
ALTER TABLE "abilities" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "channels" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "logs" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "perf_metrics" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "quota_data" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "user_group";--> statement-breakpoint
ALTER TABLE "tokens" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "tokens" DROP COLUMN "cross_group_retry";--> statement-breakpoint
ALTER TABLE "tokens" DROP COLUMN "auto_groups";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "group";--> statement-breakpoint
ALTER TABLE "abilities" ADD CONSTRAINT "pk_abilities" PRIMARY KEY("model","channel_id");