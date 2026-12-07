-- Paid orders bring their own daily AI headroom (P0 "daily AI cap").
--
-- Before: every AI reservation, paid or free, counted against one shared UTC-day limit
-- (VERTEX_AI_DAILY_BUDGET_USD, $200 in prod). On 2026-12-02 the shared limit ($100 then)
-- stopped 20 paid orders and blocked free preflight for five hours. A fixed number cannot grow
-- with paid volume, so a busy paid day stalls paid orders until 09:00 KST.
--
-- After, only when a reservation would exceed the base limit the worker passes:
--  * Paid orders (an earlybird order that is paid, charged more than 0 KRW and not refunded or
--    cancelled) may use up to LEAST(hard ceiling, base + paid orders today x allowance) of total
--    day spend. "Paid orders today" counts the distinct paid orders holding a reservation on the
--    budget day, this order included. The allowance is the smaller of the policy allowance and
--    the worker's per-order limit, which still bounds each order on its own.
--  * Every other reservation (preflight, Cherry, coupons, Dev) keeps the base limit, counted
--    over non-paid spend only, so paid volume no longer starves the free funnel. It is also
--    held under the hard ceiling.
--  * Below the base limit nothing changes, and the run and order limits are untouched. A run or
--    order denial waiting on its own fresh hold stays retryable past the base limit when the
--    policy still gives the day room (vertex_ai_budget_denial_detail_v1).
--  * A day denial keeps the message VERTEX_AI_BUDGET_EXCEEDED:day:<day>, so the paid worker
--    still waits and retries instead of failing.
-- Operators tune or switch this off in public.vertex_ai_budget_day_policy (enabled = false
-- restores the single shared limit at once). The paid worker's recovery sweep sends one
-- Discord alert per budget day and level from public.vertex_ai_budget_alert_outbox.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.vertex_ai_budget_day_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    enabled boolean NOT NULL DEFAULT true,
    -- Headroom each paid order adds to the day. Measured 11-24..12-07: AI spend per paid
    -- order per day p50 $1.49, p90 $3.65, p99 $7.12.
    paid_order_allowance_usd numeric NOT NULL
        CHECK (paid_order_allowance_usd > 0 AND paid_order_allowance_usd <= 1000),
    -- Absolute stop for all AI spend in one budget day. Peak day so far: $179 (12-02).
    hard_ceiling_usd numeric NOT NULL
        CHECK (hard_ceiling_usd > 0 AND hard_ceiling_usd <= 1000000),
    -- Alert when spend reaches this share of the hard ceiling, or when the average paid
    -- order reaches this share of the allowance.
    warn_ratio numeric NOT NULL DEFAULT 0.8 CHECK (warn_ratio > 0 AND warn_ratio < 1),
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
INSERT INTO public.vertex_ai_budget_day_policy
    (singleton, enabled, paid_order_allowance_usd, hard_ceiling_usd, warn_ratio)
VALUES (true, true, 5, 1000, 0.8);

ALTER TABLE public.vertex_ai_budget_day_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vertex_ai_budget_day_policy FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.vertex_ai_budget_day_policy
    FROM PUBLIC, anon, authenticated, service_role;

-- Orders whose AI spend is paid for. Coupon (0 KRW), refunded and cancelled orders are not.
CREATE FUNCTION public.vertex_ai_budget_paid_orders_v1()
RETURNS TABLE (order_id text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT o.id::text
    FROM public.earlybird_orders AS o
    WHERE o.paid_at IS NOT NULL
      AND o.actual_amount_krw > 0
      AND o.status IN ('paid', 'analysis_in_progress', 'completed');
$$;
REVOKE ALL ON FUNCTION public.vertex_ai_budget_paid_orders_v1()
    FROM PUBLIC, anon, authenticated, service_role;

-- Called by reserve_vertex_ai_budget under its all-scopes lock, only after a reservation would
-- pass the base daily limit (or the hard ceiling). Returns the decision and an ID-free detail
-- in the shape of vertex_ai_budget_denial_detail_v1 plus pool, binding and paidOrders.
CREATE FUNCTION public.vertex_ai_budget_day_decision_v1(
    p_order text, p_day date, p_requested numeric, p_day_limit numeric, p_order_limit numeric
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $function$
DECLARE
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_policy public.vertex_ai_budget_day_policy%ROWTYPE;
    v_enabled boolean;
    v_paid boolean;
    v_all_settled numeric;
    v_all_stale numeric;
    v_all_fresh numeric;
    v_free_settled numeric;
    v_free_stale numeric;
    v_free_fresh numeric;
    v_paid_orders integer;
    v_self_counted boolean;
    v_limit numeric;
    v_volume numeric;
    v_pool text;
    v_binding text;
    v_allowed boolean;
    v_pending boolean;
    v_free_ok boolean;
    v_hard_ok boolean;
    v_settled numeric;
    v_stale numeric;
    v_fresh numeric;
BEGIN
    SELECT policy.* INTO v_policy
      FROM public.vertex_ai_budget_day_policy AS policy
     WHERE policy.singleton AND policy.enabled;
    v_enabled := FOUND;
    v_paid := EXISTS (
        SELECT FROM public.vertex_ai_budget_paid_orders_v1() AS paid WHERE paid.order_id = p_order
    );

    -- Fresh/stale follow vertex_ai_budget_denial_detail_v1: a reservation younger than four
    -- minutes may still settle below its estimate, an older one is treated as spent. Totals are
    -- grouped per order before the paid lookup (about 20 ms on the busiest day so far, 21k rows).
    WITH per_order AS MATERIALIZED (
        SELECT r.order_id,
               COALESCE(pg_catalog.sum(COALESCE(r.actual_cost_usd, r.estimated_cost_usd))
                   FILTER (WHERE r.state = 'settled'), 0) AS settled,
               COALESCE(pg_catalog.sum(r.estimated_cost_usd)
                   FILTER (WHERE r.state = 'reserved'
                       AND r.created_at NOT BETWEEN v_now - interval '240 seconds' AND v_now), 0) AS stale,
               COALESCE(pg_catalog.sum(r.estimated_cost_usd)
                   FILTER (WHERE r.state = 'reserved'
                       AND r.created_at BETWEEN v_now - interval '240 seconds' AND v_now), 0) AS fresh
          FROM public.vertex_ai_budget_reservations AS r
         WHERE r.day_key = p_day AND r.state IN ('reserved', 'settled')
         GROUP BY r.order_id
    ), classified AS (
        SELECT p.order_id, p.settled, p.stale, p.fresh, paid.order_id IS NOT NULL AS paid
          FROM per_order AS p
          LEFT JOIN public.vertex_ai_budget_paid_orders_v1() AS paid ON paid.order_id = p.order_id
    )
    SELECT COALESCE(pg_catalog.sum(c.settled), 0),
           COALESCE(pg_catalog.sum(c.stale), 0),
           COALESCE(pg_catalog.sum(c.fresh), 0),
           COALESCE(pg_catalog.sum(c.settled) FILTER (WHERE NOT c.paid), 0),
           COALESCE(pg_catalog.sum(c.stale) FILTER (WHERE NOT c.paid), 0),
           COALESCE(pg_catalog.sum(c.fresh) FILTER (WHERE NOT c.paid), 0),
           (pg_catalog.count(*) FILTER (WHERE c.paid))::integer,
           COALESCE(pg_catalog.bool_or(c.paid AND c.order_id = p_order), false)
      INTO v_all_settled, v_all_stale, v_all_fresh, v_free_settled, v_free_stale, v_free_fresh,
           v_paid_orders, v_self_counted
      FROM classified AS c;

    IF NOT v_enabled THEN
        -- Policy switched off: the single shared limit, exactly as before.
        v_pool := 'shared';
        v_binding := 'base';
        v_limit := p_day_limit;
        v_settled := v_all_settled; v_stale := v_all_stale; v_fresh := v_all_fresh;
        v_allowed := v_settled + v_stale + v_fresh + p_requested <= v_limit;
    ELSIF v_paid THEN
        v_pool := 'paid';
        v_paid_orders := v_paid_orders + CASE WHEN v_self_counted THEN 0 ELSE 1 END;
        v_volume := p_day_limit
            + v_paid_orders * LEAST(v_policy.paid_order_allowance_usd, p_order_limit);
        v_limit := LEAST(v_policy.hard_ceiling_usd, v_volume);
        v_binding := CASE WHEN v_policy.hard_ceiling_usd <= v_volume
            THEN 'hard_ceiling' ELSE 'paid_volume' END;
        v_settled := v_all_settled; v_stale := v_all_stale; v_fresh := v_all_fresh;
        v_allowed := v_settled + v_stale + v_fresh + p_requested <= v_limit;
    ELSE
        v_pool := 'free';
        v_free_ok := v_free_settled + v_free_stale + v_free_fresh + p_requested <= p_day_limit;
        v_hard_ok := v_all_settled + v_all_stale + v_all_fresh + p_requested
            <= v_policy.hard_ceiling_usd;
        v_allowed := v_free_ok AND v_hard_ok;
        IF NOT v_free_ok THEN
            v_binding := 'base';
            v_limit := p_day_limit;
            v_settled := v_free_settled; v_stale := v_free_stale; v_fresh := v_free_fresh;
        ELSE
            v_binding := 'hard_ceiling';
            v_limit := v_policy.hard_ceiling_usd;
            v_settled := v_all_settled; v_stale := v_all_stale; v_fresh := v_all_fresh;
        END IF;
    END IF;

    -- Pending: every limit this reservation breaks would have room once fresh holds settle.
    IF v_pool = 'free' THEN
        v_pending := NOT v_allowed
            AND (v_free_ok OR (v_free_settled + v_free_stale + p_requested <= p_day_limit
                               AND v_free_fresh > 0))
            AND (v_hard_ok OR (v_all_settled + v_all_stale + p_requested
                                   <= v_policy.hard_ceiling_usd
                               AND v_all_fresh > 0));
    ELSE
        v_pending := NOT v_allowed AND v_settled + v_stale + p_requested <= v_limit AND v_fresh > 0;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'scope', 'day', 'pool', v_pool, 'binding', v_binding, 'limitUsd', v_limit,
        'settledUsd', v_settled, 'staleReservedUsd', v_stale, 'freshReservedUsd', v_fresh,
        'requestedUsd', p_requested,
        'paidOrders', CASE WHEN v_pool = 'paid' THEN v_paid_orders END,
        'allowed', v_allowed, 'pending', v_pending
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.vertex_ai_budget_day_decision_v1(text, date, numeric, numeric, numeric)
    FROM PUBLIC, anon, authenticated, service_role;

-- Run and order denials stay retryable ("pending") only when every scope would have room once
-- fresh holds settle. The day scope used to answer by the base limit alone, so on a paid day
-- past the base limit a short run or order overrun waiting on its own fresh hold turned into a
-- permanent VERTEX_AI_BUDGET_*_EXHAUSTED. The day scope now answers by the policy decision
-- without fresh holds (allowed, or pending on fresh holds only). Policy off gives the old
-- answer. Same signature, result shape and ACL as 20261126100004.
CREATE OR REPLACE FUNCTION public.vertex_ai_budget_denial_detail_v1(
    p_denied_scope text, p_run text, p_order text, p_day date, p_requested numeric,
    p_run_limit numeric, p_order_limit numeric, p_day_limit numeric
) RETURNS jsonb
LANGUAGE sql SET search_path TO '' AS $body$
    WITH observed AS MATERIALIZED (SELECT pg_catalog.clock_timestamp() AS checked_at), limits(scope, cap) AS (
        VALUES ('run', p_run_limit), ('order', p_order_limit), ('day', p_day_limit)
    ), exposure AS (
        SELECT l.*, sums.*
        FROM limits l CROSS JOIN observed t
        CROSS JOIN LATERAL (
            SELECT
                coalesce(sum(coalesce(r.actual_cost_usd, r.estimated_cost_usd))
                    FILTER (WHERE r.state = 'settled'), 0) AS settled,
                coalesce(sum(r.estimated_cost_usd) FILTER (WHERE r.state = 'reserved'
                    AND r.created_at NOT BETWEEN t.checked_at - interval '240 seconds' AND t.checked_at), 0) AS stale,
                coalesce(sum(r.estimated_cost_usd) FILTER (WHERE r.state = 'reserved'
                    AND r.created_at BETWEEN t.checked_at - interval '240 seconds' AND t.checked_at), 0) AS fresh
            FROM public.vertex_ai_budget_reservations r
            WHERE r.state IN ('reserved', 'settled') AND (
                (l.scope = 'run' AND r.run_id = p_run) OR (l.scope = 'order' AND r.order_id = p_order)
                OR (l.scope = 'day' AND r.day_key = p_day)
            )
        ) sums
    ), day_headroom AS MATERIALIZED (
        SELECT coalesce((d.decision->>'allowed')::boolean OR (d.decision->>'pending')::boolean, false) AS ok
        FROM (SELECT public.vertex_ai_budget_day_decision_v1(
            p_order, p_day, p_requested, p_day_limit, p_order_limit) AS decision) AS d
    ), classified AS (
        -- Even if the first exceeded scope could recover, another scope can be hard-exhausted.
        SELECT e.*, bool_and(CASE WHEN e.scope = 'day' THEN (SELECT h.ok FROM day_headroom AS h)
            ELSE e.settled + e.stale + p_requested <= e.cap END) OVER () AS has_headroom
        FROM exposure AS e
    )
    SELECT jsonb_build_object('scope', scope, 'limitUsd', cap, 'settledUsd', settled,
        'staleReservedUsd', stale, 'freshReservedUsd', fresh, 'requestedUsd', p_requested,
        'pending', has_headroom AND fresh > 0)
    FROM classified WHERE scope = p_denied_scope;
$body$;
REVOKE ALL ON FUNCTION public.vertex_ai_budget_denial_detail_v1(text,text,text,date,numeric,numeric,numeric,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

-- Replace only the day block of the live reserve function. The block starts at the base-limit
-- test and ends at the END IF after its second day RAISE; both anchors must occur once.
DO $migration$
DECLARE
    v_target regprocedure := 'public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)'::regprocedure;
    v_definition text := pg_catalog.pg_get_functiondef(v_target);
    v_start_anchor constant text := 'IF v_current + p_estimated_cost_usd > p_daily_limit_usd THEN';
    v_end_anchor constant text := $a$RAISE EXCEPTION 'VERTEX_AI_BUDGET_EXCEEDED:day:%', v_day_key USING DETAIL = (v_denial - 'pending')::text;$a$;
    v_new_block constant text := $block$IF v_current + p_estimated_cost_usd > LEAST(p_daily_limit_usd, COALESCE((
            SELECT policy.hard_ceiling_usd FROM public.vertex_ai_budget_day_policy AS policy
             WHERE policy.singleton AND policy.enabled), p_daily_limit_usd)) THEN
        -- Past the base limit: paid orders may still have headroom of their own.
        v_denial := public.vertex_ai_budget_day_decision_v1(v_order_id, v_day_key,
            p_estimated_cost_usd, p_daily_limit_usd, p_per_order_limit_usd);
        IF NOT (v_denial->>'allowed')::boolean THEN
            IF (v_denial->>'pending')::boolean THEN
                RAISE EXCEPTION 'VERTEX_AI_BUDGET_EXCEEDED:day:%', v_day_key USING HINT = 'VERTEX_AI_BUDGET_CAPACITY_PENDING', DETAIL = (v_denial - 'pending' - 'allowed')::text;
            END IF;
            RAISE EXCEPTION 'VERTEX_AI_BUDGET_EXCEEDED:day:%', v_day_key USING DETAIL = (v_denial - 'pending' - 'allowed')::text;
        END IF;
    END IF;$block$;
    v_start integer;
    v_end integer;
    v_close integer;
    v_old_block text;
BEGIN
    IF pg_catalog.strpos(v_definition, 'vertex_ai_budget_day_decision_v1') > 0 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_DAY_POLICY_ALREADY_PATCHED';
    END IF;
    IF (pg_catalog.length(v_definition)
            - pg_catalog.length(pg_catalog.replace(v_definition, v_start_anchor, '')))
            / pg_catalog.length(v_start_anchor) <> 1
       OR (pg_catalog.length(v_definition)
            - pg_catalog.length(pg_catalog.replace(v_definition, v_end_anchor, '')))
            / pg_catalog.length(v_end_anchor) <> 1 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_DAY_POLICY_ANCHOR_MISMATCH';
    END IF;
    v_start := pg_catalog.strpos(v_definition, v_start_anchor);
    v_end := pg_catalog.strpos(v_definition, v_end_anchor) + pg_catalog.length(v_end_anchor);
    v_close := pg_catalog.strpos(pg_catalog.substr(v_definition, v_end), 'END IF;');
    IF v_end <= v_start OR v_close = 0 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_DAY_POLICY_ANCHOR_MISMATCH';
    END IF;
    v_close := v_end + v_close - 1 + pg_catalog.length('END IF;');
    v_old_block := pg_catalog.substr(v_definition, v_start, v_close - v_start);
    -- The replaced text must be exactly the day check: one denial detail call for 'day', no
    -- other scope, nothing after the closing END IF.
    IF pg_catalog.strpos(v_old_block, $a$vertex_ai_budget_denial_detail_v1('day'$a$) = 0
       OR pg_catalog.strpos(v_old_block, ':run:') > 0
       OR pg_catalog.strpos(v_old_block, ':order:') > 0
       OR pg_catalog.strpos(v_old_block, 'INSERT') > 0
       OR pg_catalog.btrim(pg_catalog.substr(v_definition, v_end, v_close - v_end), E' \n\t')
          <> 'END IF;' THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_DAY_POLICY_ANCHOR_MISMATCH';
    END IF;
    EXECUTE pg_catalog.substr(v_definition, 1, v_start - 1) || v_new_block
        || pg_catalog.substr(v_definition, v_close);
END;
$migration$;

-- CREATE OR REPLACE keeps the owner and grants; restate the live ACL anyway.
REVOKE ALL ON FUNCTION public.reserve_vertex_ai_budget(
    text, text, text, text, integer, text, text, text, bigint, integer, numeric, date,
    numeric, numeric, numeric
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_vertex_ai_budget(
    text, text, text, text, integer, text, text, text, bigint, integer, numeric, date,
    numeric, numeric, numeric
) TO service_role;

-- Spend of one budget day under the policy. No row while the policy is off.
CREATE FUNCTION public.vertex_ai_budget_day_status_v1(p_day date)
RETURNS TABLE (
    day_key date,
    spent_usd numeric,
    paid_spent_usd numeric,
    paid_orders integer,
    hard_ceiling_usd numeric,
    paid_order_allowance_usd numeric,
    warn_ratio numeric
)
LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH per_order AS MATERIALIZED (
        SELECT r.order_id, pg_catalog.sum(COALESCE(r.actual_cost_usd, r.estimated_cost_usd)) AS amount
        FROM public.vertex_ai_budget_reservations AS r
        WHERE r.day_key = p_day AND r.state IN ('reserved', 'settled')
        GROUP BY r.order_id
    ), classified AS (
        SELECT p.amount, paid.order_id IS NOT NULL AS paid
        FROM per_order AS p
        LEFT JOIN public.vertex_ai_budget_paid_orders_v1() AS paid ON paid.order_id = p.order_id
    )
    SELECT p_day,
           COALESCE((SELECT pg_catalog.sum(c.amount) FROM classified AS c), 0),
           COALESCE((SELECT pg_catalog.sum(c.amount) FROM classified AS c WHERE c.paid), 0),
           (SELECT pg_catalog.count(*) FROM classified AS c WHERE c.paid)::integer,
           policy.hard_ceiling_usd, policy.paid_order_allowance_usd, policy.warn_ratio
    FROM public.vertex_ai_budget_day_policy AS policy
    WHERE policy.singleton AND policy.enabled;
$$;
REVOKE ALL ON FUNCTION public.vertex_ai_budget_day_status_v1(date)
    FROM PUBLIC, anon, authenticated, service_role;

-- warn: spend reached warn_ratio of the hard ceiling. ceiling: 98% of it, so paid orders are
-- about to wait. paid_average: ten or more paid orders today and their average spend reached
-- warn_ratio of the allowance, well before the paid volume limit can bind.
CREATE FUNCTION public.vertex_ai_budget_alert_candidates_v1()
RETURNS TABLE (day_key date, level text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT s.day_key, l.level
    FROM public.vertex_ai_budget_day_status_v1(
        (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date
    ) AS s
    CROSS JOIN LATERAL (VALUES
        ('warn', s.spent_usd >= s.warn_ratio * s.hard_ceiling_usd),
        ('ceiling', s.spent_usd >= 0.98 * s.hard_ceiling_usd),
        ('paid_average', s.paid_orders >= 10
            AND s.paid_spent_usd >= s.warn_ratio * s.paid_orders * s.paid_order_allowance_usd)
    ) AS l(level, hit)
    WHERE l.hit;
$$;
REVOKE ALL ON FUNCTION public.vertex_ai_budget_alert_candidates_v1()
    FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE public.vertex_ai_budget_alert_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    day_key date NOT NULL,
    level text NOT NULL CHECK (level IN ('warn', 'ceiling', 'paid_average')),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'ambiguous_failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    claim_token uuid,
    claimed_at timestamptz,
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    sent_at timestamptz,
    failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT vertex_ai_budget_alert_outbox_episode_key UNIQUE (day_key, level),
    CHECK ((status = 'sending') = (claim_token IS NOT NULL AND claimed_at IS NOT NULL))
);
CREATE INDEX vertex_ai_budget_alert_outbox_pending_idx
    ON public.vertex_ai_budget_alert_outbox (next_attempt_at)
    WHERE status = 'pending';
ALTER TABLE public.vertex_ai_budget_alert_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vertex_ai_budget_alert_outbox FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.vertex_ai_budget_alert_outbox
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.claim_vertex_ai_budget_alerts_v1(p_limit integer)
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

CREATE FUNCTION public.complete_vertex_ai_budget_alert_v1(
    p_id uuid,
    p_claim_token uuid,
    p_outcome text,
    p_failure_code text DEFAULT NULL,
    p_retry_after_seconds integer DEFAULT 0
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_attempts integer;
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'retry', 'failed', 'ambiguous_failed') THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_ALERT_OUTCOME_INVALID';
    END IF;

    SELECT a.attempts INTO v_attempts
    FROM public.vertex_ai_budget_alert_outbox a
    WHERE a.id = p_id AND a.status = 'sending' AND a.claim_token = p_claim_token
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_ALERT_CLAIM_NOT_FOUND';
    END IF;

    UPDATE public.vertex_ai_budget_alert_outbox a
    SET status = CASE
            WHEN p_outcome = 'sent' THEN 'sent'
            WHEN p_outcome = 'retry' AND v_attempts < 3 THEN 'pending'
            WHEN p_outcome = 'ambiguous_failed' THEN 'ambiguous_failed'
            ELSE 'failed'
        END,
        next_attempt_at = CASE
            WHEN p_outcome = 'retry' AND v_attempts < 3
                THEN clock_timestamp() + make_interval(secs => LEAST(GREATEST(coalesce(p_retry_after_seconds, 1), 1), 900))
            ELSE a.next_attempt_at
        END,
        sent_at = CASE WHEN p_outcome = 'sent' THEN clock_timestamp() ELSE a.sent_at END,
        failure_code = CASE WHEN p_outcome = 'sent' THEN NULL ELSE p_failure_code END,
        claim_token = NULL,
        claimed_at = NULL,
        updated_at = clock_timestamp()
    WHERE a.id = p_id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_vertex_ai_budget_alerts_v1(integer)
    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_vertex_ai_budget_alert_v1(uuid, uuid, text, text, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_vertex_ai_budget_alerts_v1(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_vertex_ai_budget_alert_v1(uuid, uuid, text, text, integer)
    TO service_role;

COMMIT;
