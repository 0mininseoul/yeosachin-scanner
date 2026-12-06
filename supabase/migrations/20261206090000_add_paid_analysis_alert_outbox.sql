-- Operator alerts for paid analysis orders that stopped or are running long.
-- The paid worker's five-minute recovery sweep enqueues and delivers them; nothing here
-- changes an order, a fulfillment or an analysis.

CREATE TABLE public.paid_analysis_alert_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('manual_review', 'slow')),
    -- manual_review: the fulfillment's manual_review_at, so a resumed order that stops
    -- again alerts again. slow: the order's paid_at, so it alerts once per order.
    episode_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'pending'
        -- superseded: the order moved on before the alert's turn came, so it was not sent.
        CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'ambiguous_failed', 'superseded')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    claim_token uuid,
    claimed_at timestamptz,
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    sent_at timestamptz,
    failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT paid_analysis_alert_outbox_episode_key UNIQUE (order_id, kind, episode_at),
    CHECK ((status = 'sending') = (claim_token IS NOT NULL AND claimed_at IS NOT NULL))
);

CREATE INDEX paid_analysis_alert_outbox_pending_idx
    ON public.paid_analysis_alert_outbox (next_attempt_at)
    WHERE status = 'pending';

ALTER TABLE public.paid_analysis_alert_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_analysis_alert_outbox FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_analysis_alert_outbox FROM PUBLIC, anon, authenticated, service_role;

-- The alert episodes an operator should hear about right now.
CREATE FUNCTION public.paid_analysis_alert_candidates_v1()
RETURNS TABLE (order_id uuid, kind text, episode_at timestamptz)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT o.id,
           CASE WHEN f.status = 'manual_review' THEN 'manual_review' ELSE 'slow' END,
           CASE WHEN f.status = 'manual_review' THEN f.manual_review_at ELSE o.paid_at END
    FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON f.order_id = o.id
    WHERE o.status IN ('paid', 'analysis_in_progress')
      -- Paid orders, and fully discounted coupon orders that run the same automatic path.
      AND (o.actual_amount_krw > 0
           OR (o.actual_amount_krw = 0 AND o.disclosure_version = 'earlybird-auto-email-v4'))
      AND (
          -- Stopped in the last two days, however old the payment, so a resumed order
          -- that stops again alerts again. Old backlogs never flood the channel.
          (f.status = 'manual_review' AND f.manual_review_at > clock_timestamp() - interval '2 days')
          -- Still not done 30 minutes after a payment from the last two days. An automatic
          -- order can also wait in awaiting_operator when its admission call failed.
          OR (o.paid_at > clock_timestamp() - interval '2 days'
              AND o.paid_at < clock_timestamp() - interval '30 minutes'
              AND (f.status IN ('admission_pending', 'analysis_in_progress', 'retryable_failure')
                   OR (f.status = 'awaiting_operator'
                       AND o.disclosure_version = 'earlybird-auto-email-v4')))
      )
$$;

CREATE FUNCTION public.claim_paid_analysis_alerts_v1(p_limit integer)
RETURNS TABLE (
    id uuid,
    claim_token uuid,
    attempts integer,
    kind text,
    order_ref text,
    plan_id text,
    paid_at timestamptz,
    fulfillment_status text,
    last_error_code text,
    capacity_queued_at timestamptz,
    capacity_first_started_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 THEN
        RAISE EXCEPTION 'PAID_ANALYSIS_ALERT_LIMIT_INVALID';
    END IF;

    -- A claim left in sending for five minutes may or may not have reached Discord.
    UPDATE public.paid_analysis_alert_outbox a
    SET status = 'ambiguous_failed', failure_code = 'CLAIM_EXPIRED_AMBIGUOUS',
        claim_token = NULL, claimed_at = NULL, updated_at = clock_timestamp()
    WHERE a.status = 'sending' AND a.claimed_at < clock_timestamp() - interval '5 minutes';

    INSERT INTO public.paid_analysis_alert_outbox (order_id, kind, episode_at)
    SELECT c.order_id, c.kind, c.episode_at
    FROM public.paid_analysis_alert_candidates_v1() c
    ON CONFLICT ON CONSTRAINT paid_analysis_alert_outbox_episode_key DO NOTHING;

    -- An alert still waiting for its turn (a backlog or a rate-limit retry) is dropped once
    -- its order moved on, so a late send never reports a state the order already left.
    UPDATE public.paid_analysis_alert_outbox a
    SET status = 'superseded', updated_at = clock_timestamp()
    WHERE a.status = 'pending'
      AND NOT EXISTS (
          SELECT FROM public.paid_analysis_alert_candidates_v1() c
          WHERE (c.order_id, c.kind, c.episode_at) = (a.order_id, a.kind, a.episode_at)
      );

    RETURN QUERY
    WITH picked AS (
        SELECT a.id
        FROM public.paid_analysis_alert_outbox a
        WHERE a.status = 'pending' AND a.next_attempt_at <= clock_timestamp()
        ORDER BY a.next_attempt_at, a.created_at
        LIMIT p_limit
        FOR UPDATE SKIP LOCKED
    ), claimed AS (
        UPDATE public.paid_analysis_alert_outbox a
        SET status = 'sending', claim_token = gen_random_uuid(), claimed_at = clock_timestamp(),
            attempts = a.attempts + 1, updated_at = clock_timestamp()
        FROM picked
        WHERE a.id = picked.id
        RETURNING a.id, a.claim_token, a.attempts, a.kind, a.order_id
    )
    SELECT c.id, c.claim_token, c.attempts, c.kind,
           left(o.id::text, 8), o.plan_id, o.paid_at,
           f.status, f.last_error_code::text, f.capacity_queued_at, f.capacity_first_started_at
    FROM claimed c
    JOIN public.earlybird_orders o ON o.id = c.order_id
    JOIN public.earlybird_fulfillments f ON f.order_id = c.order_id;
END;
$$;

CREATE FUNCTION public.complete_paid_analysis_alert_v1(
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
        RAISE EXCEPTION 'PAID_ANALYSIS_ALERT_OUTCOME_INVALID';
    END IF;

    SELECT a.attempts INTO v_attempts
    FROM public.paid_analysis_alert_outbox a
    WHERE a.id = p_id AND a.status = 'sending' AND a.claim_token = p_claim_token
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PAID_ANALYSIS_ALERT_CLAIM_NOT_FOUND';
    END IF;

    UPDATE public.paid_analysis_alert_outbox a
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

REVOKE ALL ON FUNCTION public.paid_analysis_alert_candidates_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_paid_analysis_alerts_v1(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_paid_analysis_alert_v1(uuid, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_paid_analysis_alerts_v1(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_paid_analysis_alert_v1(uuid, uuid, text, text, integer) TO service_role;
