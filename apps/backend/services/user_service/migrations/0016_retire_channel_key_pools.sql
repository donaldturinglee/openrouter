-- Split existing pools into independent channels, as in batch creation.
-- Keep the original ID and usage counters on the first available credential.
DO $$
DECLARE
    pool channels%ROWTYPE;
    credentials text[];
    item record;
    original_status integer;
    new_id integer;
BEGIN
    LOCK TABLE channels, abilities IN ACCESS EXCLUSIVE MODE;
    FOR pool IN SELECT * FROM channels WHERE channel_info->>'is_multi_key' = 'true' LOOP
        credentials := regexp_split_to_array(btrim(pool.key), E'[\r\n]+');
        IF left(btrim(pool.key), 1) = '[' THEN
            BEGIN
                credentials := ARRAY(SELECT jsonb_array_elements_text(pool.key::jsonb));
            EXCEPTION WHEN invalid_text_representation THEN
                -- A newline-separated list may also start with a bracket.
                NULL;
            END;
        END IF;

        original_status := NULL;
        FOR item IN
            SELECT btrim(secret) AS credential, position,
                CASE
                    WHEN pool.status = 2 OR key_status = '2' THEN 2
                    WHEN pool.status <> 1 THEN pool.status
                    WHEN key_status = '1' THEN 1
                    WHEN key_status = '3' THEN 3
                    ELSE 2
                END AS status
            FROM (
                SELECT secret, position, coalesce(
                    pool.channel_info->'multi_key_status_list'->>(position - 1)::text, '1'
                ) AS key_status
                FROM unnest(credentials) WITH ORDINALITY AS keys(secret, position)
                WHERE btrim(secret) <> ''
            ) AS entries
            ORDER BY status, position
        LOOP
            IF original_status IS NULL THEN
                original_status := item.status;
                UPDATE channels SET key = item.credential, status = item.status WHERE id = pool.id;
            ELSE
                INSERT INTO channels (
                    type, key, openai_organization, test_model, status, name, weight, created_time,
                    base_url, other, models, model_mapping, status_code_mapping, priority, auto_ban,
                    other_info, tag, setting, param_override, header_override, remark, settings
                ) VALUES (
                    pool.type, item.credential, pool.openai_organization, pool.test_model, item.status,
                    left(pool.name, 230) || ' #' || item.position, pool.weight, pool.created_time,
                    pool.base_url, pool.other, pool.models, pool.model_mapping, pool.status_code_mapping,
                    pool.priority, pool.auto_ban, pool.other_info, pool.tag, pool.setting,
                    pool.param_override, pool.header_override, pool.remark, pool.settings
                ) RETURNING id INTO new_id;
                INSERT INTO abilities (model, channel_id, enabled, priority, weight, tag)
                    SELECT model, new_id, enabled AND item.status = 1, priority, weight, tag
                    FROM abilities WHERE channel_id = pool.id;
            END IF;
        END LOOP;
        IF original_status IS NULL THEN
            UPDATE channels SET status = 2 WHERE id = pool.id;
        END IF;
        IF original_status IS DISTINCT FROM 1 THEN
            UPDATE abilities SET enabled = false WHERE channel_id = pool.id;
        END IF;
    END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "channels" DROP COLUMN "channel_info";
