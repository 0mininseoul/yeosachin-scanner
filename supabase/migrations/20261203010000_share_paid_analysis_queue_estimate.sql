BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.paid_analysis_queue_numbers_v1(
    p_order_id UUID, p_queued_at TIMESTAMPTZ, p_limit INTEGER
)
RETURNS JSONB
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT pg_catalog.jsonb_build_object(
        'queuePosition', pg_catalog.count(*) + 1,
        'peopleAhead', pg_catalog.count(*) + p_limit - public.paid_analysis_capacity_available_v1(p_limit)
    )
    FROM public.earlybird_fulfillments f
    JOIN public.earlybird_orders o ON o.id = f.order_id
    WHERE o.status = 'paid' AND f.status IN ('awaiting_operator','admission_pending','retryable_failure')
      AND f.capacity_acquired_at IS NULL AND f.next_attempt_at <= pg_catalog.statement_timestamp()
      AND (f.capacity_queued_at, f.order_id) < (p_queued_at, p_order_id);
$$;

CREATE OR REPLACE FUNCTION public.load_paid_analysis_capacity_v1(p_order_id UUID, p_user_id UUID)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    WITH owner_capacity AS (
        SELECT f.order_id, f.capacity_queued_at, f.next_attempt_at, p.max_active,
            o.status = 'paid' AND f.status IN ('awaiting_operator','admission_pending','retryable_failure')
                AND f.capacity_acquired_at IS NULL AND p.max_active IS NOT NULL
                AND (f.capacity_waited OR NOT public.paid_analysis_capacity_has_room_v1(
                    f.order_id, f.capacity_queued_at, p.max_active
                )) AS waiting,
            f.capacity_first_started_at, f.capacity_expected_minutes
        FROM public.earlybird_fulfillments f
        JOIN public.earlybird_orders o ON o.id = f.order_id
        JOIN public.paid_analysis_capacity_policy p ON p.singleton
        WHERE o.id = p_order_id AND o.user_id = p_user_id AND f.capacity_queued_at IS NOT NULL
    )
    SELECT pg_catalog.jsonb_build_object(
        'waiting', owner.waiting,
        'startedAt', owner.capacity_first_started_at,
        'expectedMaxMinutes', owner.capacity_expected_minutes
    ) || CASE WHEN owner.waiting AND owner.next_attempt_at <= pg_catalog.statement_timestamp()
        THEN public.paid_analysis_queue_numbers_v1(owner.order_id, owner.capacity_queued_at, owner.max_active)
        ELSE '{"queuePosition":null,"peopleAhead":null}'::JSONB END
    FROM owner_capacity owner;
$$;

CREATE FUNCTION public.load_admin_paid_analysis_queue_v1()
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    -- Project a new payment at the end of the queue as of this statement.
    WITH arrival AS (
        SELECT pg_catalog.statement_timestamp() AS queued_at,
               'ffffffff-ffff-ffff-ffff-ffffffffffff'::UUID AS order_id
    )
    SELECT CASE WHEN p.max_active IS NOT NULL
        AND NOT public.paid_analysis_capacity_has_room_v1(arrival.order_id, arrival.queued_at, p.max_active)
        THEN '{"waiting":true}'::JSONB || public.paid_analysis_queue_numbers_v1(arrival.order_id, arrival.queued_at, p.max_active)
        ELSE '{"waiting":false}'::JSONB END
    FROM public.paid_analysis_capacity_policy p CROSS JOIN arrival
    WHERE p.singleton;
$$;

REVOKE ALL ON FUNCTION public.paid_analysis_queue_numbers_v1(UUID, TIMESTAMPTZ, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.load_admin_paid_analysis_queue_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_admin_paid_analysis_queue_v1() TO service_role;

COMMIT;
