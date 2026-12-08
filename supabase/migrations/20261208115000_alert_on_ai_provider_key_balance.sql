-- Alert before the production OpenRouter key runs out or expires.
--
-- Every Gemini call goes through one OpenRouter key with a hard limit and no reset. On
-- 2026-12-08 02:56 KST key version 2 reached its $160 limit and every MonoGPT call got HTTP
-- 402 until the workers moved to another key. Vertex, the next fallback, did not answer either, and
-- only four light stages have an OpenAI fallback, so featureAnalysis and the rest stopped. The
-- internal budget ledger cannot see the key's limit, and local evals spend from the same key
-- outside the ledger.
--
-- The paid worker's five-minute recovery sweep now reads the key's own status (GET
-- https://openrouter.ai/api/v1/key: limit, limit_remaining, usage_daily, expires_at) and records
-- it here with a 12-character SHA-256 reference of the key, never the key. One Discord alert per
-- UTC day, level and key goes through public.vertex_ai_budget_alert_outbox:
--  * key_floor: limit_remaining below provider_key_floor_usd ($15, about one Plus order at most).
--  * key_low: otherwise below provider_key_low_days (2) days of recent spend, where a day of
--    spend is the largest of the ledger's last three complete UTC days' average, the ledger
--    today so far and the key's own spend today.
--  * key_expiring: expires_at within provider_key_expiry_days (7).
-- The alert shows the key's spend today next to the ledger's, so spend outside the ledger shows.
-- Each observation also deletes key alerts still waiting to be sent (a Discord retry) that it no
-- longer supports: another key (rotated) or a level this key no longer meets. Deleting frees the
-- day's slot, so the alert queues again if the condition comes back that day, and an older
-- observation saved late only delays a newer alert to the next sweep.
-- Thresholds live in public.vertex_ai_budget_day_policy; the day policy switch does not gate them.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Lock the outbox before the policy, in the order the claim RPC takes them.
ALTER TABLE public.vertex_ai_budget_alert_outbox
    DROP CONSTRAINT vertex_ai_budget_alert_outbox_level_check,
    DROP CONSTRAINT vertex_ai_budget_alert_outbox_episode_key,
    ADD COLUMN key_ref text NOT NULL DEFAULT '',
    ADD COLUMN key_limit_usd numeric,
    ADD COLUMN key_remaining_usd numeric,
    ADD COLUMN key_usage_daily_usd numeric,
    ADD COLUMN key_expires_at timestamptz,
    ADD COLUMN key_recent_daily_usd numeric,
    ADD COLUMN key_ledger_today_usd numeric,
    ADD CONSTRAINT vertex_ai_budget_alert_outbox_level_check CHECK (level IN (
        'warn', 'ceiling', 'paid_average', 'key_low', 'key_floor', 'key_expiring')),
    ADD CONSTRAINT vertex_ai_budget_alert_outbox_key_ref_check CHECK (
        CASE WHEN level IN ('key_low', 'key_floor', 'key_expiring')
            THEN key_ref ~ '^[0-9a-f]{12}$' ELSE key_ref = '' END),
    ADD CONSTRAINT vertex_ai_budget_alert_outbox_episode_key UNIQUE (day_key, level, key_ref);

ALTER TABLE public.vertex_ai_budget_day_policy
    ADD COLUMN provider_key_floor_usd numeric NOT NULL DEFAULT 15
        CHECK (provider_key_floor_usd > 0 AND provider_key_floor_usd <= 10000),
    ADD COLUMN provider_key_low_days numeric NOT NULL DEFAULT 2
        CHECK (provider_key_low_days > 0 AND provider_key_low_days <= 30),
    ADD COLUMN provider_key_expiry_days integer NOT NULL DEFAULT 7
        CHECK (provider_key_expiry_days BETWEEN 1 AND 90);

-- Called by the paid worker's recovery sweep with the key's own status. Returns the levels it
-- queued (empty when nothing is new today).
CREATE FUNCTION public.record_ai_provider_key_status_v1(
    p_key_ref text,
    p_limit_usd numeric,
    p_remaining_usd numeric,
    p_usage_daily_usd numeric,
    p_expires_at timestamptz
) RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_today date := (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date;
    v_policy public.vertex_ai_budget_day_policy%ROWTYPE;
    v_recent numeric;
    v_today_spent numeric;
    v_daily numeric;
    v_levels text[] := '{}';
    v_queued text[];
BEGIN
    IF p_key_ref IS NULL OR p_key_ref !~ '^[0-9a-f]{12}$'
       OR p_limit_usd < 0 OR p_limit_usd > 1000000
       OR p_remaining_usd < -1000000 OR p_remaining_usd > 1000000
       OR p_usage_daily_usd < 0 OR p_usage_daily_usd > 1000000 THEN
        RAISE EXCEPTION 'AI_PROVIDER_KEY_STATUS_INVALID';
    END IF;

    SELECT policy.* INTO v_policy
      FROM public.vertex_ai_budget_day_policy AS policy
     WHERE policy.singleton;
    IF NOT FOUND THEN
        RETURN '{}';
    END IF;

    SELECT COALESCE(pg_catalog.sum(COALESCE(r.actual_cost_usd, r.estimated_cost_usd))
               FILTER (WHERE r.day_key < v_today), 0) / 3,
           COALESCE(pg_catalog.sum(COALESCE(r.actual_cost_usd, r.estimated_cost_usd))
               FILTER (WHERE r.day_key = v_today), 0)
      INTO v_recent, v_today_spent
      FROM public.vertex_ai_budget_reservations AS r
     WHERE r.day_key BETWEEN v_today - 3 AND v_today
       AND r.state IN ('reserved', 'settled');
    -- The key's own spend today counts too, so spend outside the ledger (evals) still warns.
    v_daily := GREATEST(v_recent, v_today_spent, COALESCE(p_usage_daily_usd, 0));

    IF p_remaining_usd < v_policy.provider_key_floor_usd THEN
        v_levels := v_levels || 'key_floor'::text;
    ELSIF p_remaining_usd < v_policy.provider_key_low_days * v_daily THEN
        v_levels := v_levels || 'key_low'::text;
    END IF;
    IF p_expires_at < v_now + pg_catalog.make_interval(days => v_policy.provider_key_expiry_days) THEN
        v_levels := v_levels || 'key_expiring'::text;
    END IF;

    DELETE FROM public.vertex_ai_budget_alert_outbox AS a
     WHERE a.status = 'pending'
       AND a.level IN ('key_low', 'key_floor', 'key_expiring')
       AND NOT (a.key_ref = p_key_ref AND a.level = ANY (v_levels));

    WITH inserted AS (
        INSERT INTO public.vertex_ai_budget_alert_outbox (
            day_key, level, key_ref, key_limit_usd, key_remaining_usd, key_usage_daily_usd,
            key_expires_at, key_recent_daily_usd, key_ledger_today_usd)
        SELECT v_today, level.value, p_key_ref, p_limit_usd, p_remaining_usd, p_usage_daily_usd,
               p_expires_at, v_daily, v_today_spent
          FROM pg_catalog.unnest(v_levels) AS level(value)
        ON CONFLICT ON CONSTRAINT vertex_ai_budget_alert_outbox_episode_key DO NOTHING
        RETURNING level
    )
    SELECT COALESCE(pg_catalog.array_agg(inserted.level ORDER BY inserted.level), '{}')
      INTO v_queued
      FROM inserted;
    RETURN v_queued;
END;
$$;
REVOKE ALL ON FUNCTION public.record_ai_provider_key_status_v1(text, numeric, numeric, numeric, timestamptz)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ai_provider_key_status_v1(text, numeric, numeric, numeric, timestamptz)
    TO service_role;

-- v1 stays for the deployed worker, which cannot render key alerts: it now claims only the three
-- spend levels, so a worker on older code (rollout, rollback) never sends a key alert as a
-- generic spend alert and marks it sent. Same signature and result shape as 20261208110000.
CREATE OR REPLACE FUNCTION public.claim_vertex_ai_budget_alerts_v1(p_limit integer)
RETURNS TABLE (
    id uuid,
    claim_token uuid,
    attempts integer,
    level text,
    day_key date,
    spent_usd numeric,
    paid_spent_usd numeric,
    paid_orders integer,
    hard_ceiling_usd numeric,
    paid_order_allowance_usd numeric,
    warn_ratio numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_ALERT_LIMIT_INVALID';
    END IF;

    -- A claim left in sending for five minutes may or may not have reached Discord.
    UPDATE public.vertex_ai_budget_alert_outbox a
    SET status = 'ambiguous_failed', failure_code = 'CLAIM_EXPIRED_AMBIGUOUS',
        claim_token = NULL, claimed_at = NULL, updated_at = clock_timestamp()
    WHERE a.status = 'sending' AND a.claimed_at < clock_timestamp() - interval '5 minutes';

    INSERT INTO public.vertex_ai_budget_alert_outbox (day_key, level)
    SELECT c.day_key, c.level
    FROM public.vertex_ai_budget_alert_candidates_v1() c
    ON CONFLICT ON CONSTRAINT vertex_ai_budget_alert_outbox_episode_key DO NOTHING;

    RETURN QUERY
    WITH picked AS (
        SELECT a.id
        FROM public.vertex_ai_budget_alert_outbox a
        WHERE a.status = 'pending' AND a.next_attempt_at <= clock_timestamp()
          AND a.level IN ('warn', 'ceiling', 'paid_average')
        ORDER BY a.next_attempt_at, a.created_at
        LIMIT p_limit
        FOR UPDATE SKIP LOCKED
    ), claimed AS (
        UPDATE public.vertex_ai_budget_alert_outbox a
        SET status = 'sending', claim_token = gen_random_uuid(), claimed_at = clock_timestamp(),
            attempts = a.attempts + 1, updated_at = clock_timestamp()
        FROM picked
        WHERE a.id = picked.id
        RETURNING a.id, a.claim_token, a.attempts, a.level, a.day_key
    )
    SELECT c.id, c.claim_token, c.attempts, c.level, c.day_key,
           s.spent_usd, s.paid_spent_usd, s.paid_orders, s.hard_ceiling_usd,
           s.paid_order_allowance_usd, s.warn_ratio
    FROM claimed c
    LEFT JOIN LATERAL public.vertex_ai_budget_day_status_v1(c.day_key) s ON true;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_vertex_ai_budget_alerts_v1(integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_vertex_ai_budget_alerts_v1(integer) TO service_role;

-- v2 claims every level and adds the key snapshot. Workers built with this change call it.
CREATE FUNCTION public.claim_vertex_ai_budget_alerts_v2(p_limit integer)
RETURNS TABLE (
    id uuid,
    claim_token uuid,
    attempts integer,
    level text,
    day_key date,
    spent_usd numeric,
    paid_spent_usd numeric,
    paid_orders integer,
    hard_ceiling_usd numeric,
    paid_order_allowance_usd numeric,
    warn_ratio numeric,
    key_ref text,
    key_limit_usd numeric,
    key_remaining_usd numeric,
    key_usage_daily_usd numeric,
    key_expires_at timestamptz,
    key_recent_daily_usd numeric,
    key_ledger_today_usd numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_ALERT_LIMIT_INVALID';
    END IF;

    -- A claim left in sending for five minutes may or may not have reached Discord.
    UPDATE public.vertex_ai_budget_alert_outbox a
    SET status = 'ambiguous_failed', failure_code = 'CLAIM_EXPIRED_AMBIGUOUS',
        claim_token = NULL, claimed_at = NULL, updated_at = clock_timestamp()
    WHERE a.status = 'sending' AND a.claimed_at < clock_timestamp() - interval '5 minutes';

    INSERT INTO public.vertex_ai_budget_alert_outbox (day_key, level)
    SELECT c.day_key, c.level
    FROM public.vertex_ai_budget_alert_candidates_v1() c
    ON CONFLICT ON CONSTRAINT vertex_ai_budget_alert_outbox_episode_key DO NOTHING;

    RETURN QUERY
    WITH picked AS (
        SELECT a.id
        FROM public.vertex_ai_budget_alert_outbox a
        WHERE a.status = 'pending' AND a.next_attempt_at <= clock_timestamp()
        ORDER BY a.next_attempt_at, a.created_at
        LIMIT p_limit
        FOR UPDATE SKIP LOCKED
    ), claimed AS (
        UPDATE public.vertex_ai_budget_alert_outbox a
        SET status = 'sending', claim_token = gen_random_uuid(), claimed_at = clock_timestamp(),
            attempts = a.attempts + 1, updated_at = clock_timestamp()
        FROM picked
        WHERE a.id = picked.id
        RETURNING a.id, a.claim_token, a.attempts, a.level, a.day_key, a.key_ref, a.key_limit_usd,
            a.key_remaining_usd, a.key_usage_daily_usd, a.key_expires_at, a.key_recent_daily_usd,
            a.key_ledger_today_usd
    )
    SELECT c.id, c.claim_token, c.attempts, c.level, c.day_key,
           s.spent_usd, s.paid_spent_usd, s.paid_orders, s.hard_ceiling_usd,
           s.paid_order_allowance_usd, s.warn_ratio,
           c.key_ref, c.key_limit_usd, c.key_remaining_usd, c.key_usage_daily_usd,
           c.key_expires_at, c.key_recent_daily_usd, c.key_ledger_today_usd
    FROM claimed c
    LEFT JOIN LATERAL public.vertex_ai_budget_day_status_v1(c.day_key) s ON true;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_vertex_ai_budget_alerts_v2(integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_vertex_ai_budget_alerts_v2(integer) TO service_role;

COMMIT;
