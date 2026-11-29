BEGIN;

CREATE OR REPLACE FUNCTION public.load_paid_analysis_capacity_v1(p_order_id uuid, p_user_id uuid) RETURNS jsonb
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
    SELECT jsonb_build_object(
        'waiting', owner.waiting,
        'startedAt', owner.capacity_first_started_at,
        'expectedMaxMinutes', owner.capacity_expected_minutes,
        'queuePosition', CASE WHEN owner.waiting AND owner.next_attempt_at <= pg_catalog.statement_timestamp()
            THEN preceding.orders + 1 END,
        'peopleAhead', CASE WHEN owner.waiting AND owner.next_attempt_at <= pg_catalog.statement_timestamp()
            THEN preceding.orders + owner.max_active
                - public.paid_analysis_capacity_available_v1(owner.max_active) END
    )
    FROM owner_capacity owner
    CROSS JOIN LATERAL (
        SELECT count(*) AS orders
        FROM public.earlybird_fulfillments f
        JOIN public.earlybird_orders o ON o.id = f.order_id
        WHERE owner.waiting AND owner.next_attempt_at <= pg_catalog.statement_timestamp()
          AND o.status = 'paid' AND f.status IN ('awaiting_operator','admission_pending','retryable_failure')
          AND f.capacity_acquired_at IS NULL AND f.next_attempt_at <= pg_catalog.statement_timestamp()
          AND (f.capacity_queued_at, f.order_id) < (owner.capacity_queued_at, owner.order_id)
    ) preceding;
$$;

CREATE OR REPLACE FUNCTION public.load_paid_analysis_capacity_by_request_v1(p_request_id uuid, p_user_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT public.load_paid_analysis_capacity_v1(f.order_id, p_user_id)
        - ARRAY['queuePosition','peopleAhead']
    FROM public.earlybird_fulfillments f JOIN public.analysis_requests r ON r.id = f.request_id
    WHERE r.id = p_request_id AND r.user_id = p_user_id;
$$;

REVOKE ALL ON FUNCTION public.load_paid_analysis_capacity_v1(uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_analysis_capacity_v1(uuid,uuid) TO service_role;

COMMIT;
