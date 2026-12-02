-- Filter paid-order lifecycle and dates before cursor pagination.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.load_admin_orders_filtered(
    p_cursor_paid_at TIMESTAMPTZ,
    p_cursor_id UUID,
    p_page_size INTEGER,
    p_status TEXT,
    p_from TIMESTAMPTZ,
    p_to TIMESTAMPTZ,
    p_order_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_rows JSONB;
BEGIN
    IF p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 51
       OR ((p_cursor_paid_at IS NULL) <> (p_cursor_id IS NULL))
       OR (p_from IS NOT NULL AND p_to IS NOT NULL AND p_from >= p_to)
       OR (p_status IS NOT NULL AND p_status NOT IN (
           'paid', 'recovery_waiting', 'analysis_in_progress', 'analysis_delayed',
           'precision_review', 'completed', 'overflow_refund_required', 'cancelled', 'refund_pending', 'refunded'
       )) THEN
        RAISE EXCEPTION 'ADMIN_ORDERS_FILTER_INVALID';
    END IF;

    WITH candidates AS (
        SELECT orders.*,
            CASE WHEN orders.status = 'paid' AND orders.result_request_id IS NULL THEN EXISTS (
                SELECT 1
                FROM public.earlybird_fulfillments AS fulfillment
                JOIN public.analysis_requests AS original
                    ON original.user_id = orders.user_id
                    AND original.idempotency_key = 'earlybird:' || orders.id::TEXT
                    AND original.pipeline_version = 'v2'
                    AND original.status = 'failed'
                JOIN public.analysis_v2_failure_receipts AS receipt
                    ON receipt.request_id = original.id
                    AND receipt.error_code = original.error_message
                WHERE fulfillment.order_id = orders.id
                    AND fulfillment.status IN ('admission_pending', 'retryable_failure')
                    AND fulfillment.request_id IS NULL
            ) ELSE FALSE END AS recovery_waiting,
            CASE WHEN p_status IN ('analysis_in_progress', 'analysis_delayed', 'precision_review')
                AND orders.status = 'analysis_in_progress' AND orders.actual_amount_krw > 0
                THEN EXISTS (
                    SELECT 1 FROM public.load_earlybird_final_analysis_failures(ARRAY[orders.id], NULL, NULL)
                ) ELSE FALSE END AS precision_review
        FROM public.earlybird_orders AS orders
        WHERE orders.paid_at IS NOT NULL
          AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
          AND (p_order_id IS NULL OR orders.id = p_order_id)
          AND (p_from IS NULL OR orders.paid_at >= p_from)
          AND (p_to IS NULL OR orders.paid_at < p_to)
          AND (p_status IS NULL OR orders.status = CASE p_status
              WHEN 'recovery_waiting' THEN 'paid'
              WHEN 'analysis_delayed' THEN 'analysis_in_progress'
              WHEN 'precision_review' THEN 'analysis_in_progress'
              ELSE p_status END)
          AND (
              p_cursor_paid_at IS NULL
              OR (orders.paid_at, orders.id) < (p_cursor_paid_at, p_cursor_id)
          )
    ), page AS (
        SELECT candidate.*,
            CASE WHEN candidate.status = 'completed' AND candidate.payment_id IS NOT NULL
                AND candidate.result_request_id IS NOT NULL
                THEN public.analysis_result_publication_authorized(candidate.result_request_id) IS TRUE
                ELSE FALSE
            END AS result_published
        FROM candidates AS candidate
        WHERE CASE p_status
            WHEN 'paid' THEN NOT candidate.recovery_waiting
            WHEN 'recovery_waiting' THEN candidate.recovery_waiting
            WHEN 'analysis_in_progress' THEN NOT candidate.precision_review
                AND candidate.paid_at > pg_catalog.statement_timestamp() - INTERVAL '24 hours'
            WHEN 'analysis_delayed' THEN NOT candidate.precision_review
                AND candidate.paid_at <= pg_catalog.statement_timestamp() - INTERVAL '24 hours'
            WHEN 'precision_review' THEN candidate.precision_review
            ELSE TRUE END
        ORDER BY candidate.paid_at DESC, candidate.id DESC
        LIMIT p_page_size
    )
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'orderId', page.id,
        'requestId', CASE WHEN page.result_published THEN page.result_request_id
            ELSE COALESCE(bundle.request_id, page.result_request_id) END,
        'orderStatus', page.status,
        'recoveryWaiting', page.recovery_waiting,
        'resultPublished', page.result_published,
        'preflightId', page.preflight_id,
        'preflightScreenArchived', EXISTS (
            SELECT 1 FROM public.admin_preflight_screen_archive AS archive
            WHERE archive.preflight_id = page.preflight_id
        ),
        'planId', page.plan_id,
        'targetInstagramId', page.target_instagram_id,
        'excludedInstagramId', page.excluded_instagram_id,
        'paidAt', page.paid_at,
        'paidAmountKrw', page.actual_amount_krw,
        'userName', account.name,
        'gender', account.gender,
        'birthyear', account.birthyear,
        'attributionLabel', account.signup_attribution_label,
        'deviceLabel', page.client_device_label,
        'bundle', CASE WHEN bundle.request_id IS NULL THEN NULL ELSE pg_catalog.jsonb_build_object(
            'version', bundle.version,
            'completenessStatus', bundle.completeness_status,
            'gapCodes', pg_catalog.to_jsonb(bundle.gap_codes),
            'relationshipCountGapWithinTolerance', CASE
                WHEN page.result_published
                    AND bundle.request_id = page.result_request_id
                    AND (bundle.order_id IS NULL OR bundle.order_id = page.id)
                    AND bundle.completeness_status = 'inconsistent'
                    AND bundle.gap_codes @> ARRAY['RELATIONSHIP_COUNT_GAP']::TEXT[]
                    -- Known non-blocking audit gaps may still be visible as warnings.
                    AND bundle.gap_codes <@ ARRAY[
                        'RELATIONSHIP_COUNT_GAP', 'TAGS_SOURCE_MISSING', 'MENTIONS_SOURCE_MISSING',
                        'COST_SOURCE_MISSING', 'COST_USAGE_UNKNOWN', 'PREFLIGHT_USAGE_UNKNOWN',
                        'PROVIDER_USAGE_UNKNOWN', 'AI_USAGE_UNKNOWN', 'VERTEX_USAGE_GAP'
                    ]::TEXT[]
                    AND bundle.followers_collected BETWEEN 0 AND bundle.followers_declared
                    AND bundle.following_collected BETWEEN 0 AND bundle.following_declared
                    AND bundle.followers_collected::BIGINT * 100 >= bundle.followers_declared::BIGINT * 99
                    AND bundle.following_collected::BIGINT * 100 >= bundle.following_declared::BIGINT * 99
                THEN TRUE
                ELSE FALSE
            END,
            'costStatus', bundle.cost_status,
            'knownUsd', bundle.cost_known_usd,
            'conservativeUsd', bundle.cost_conservative_usd,
            'assembledAt', bundle.assembled_at,
            'retentionState', CASE
                WHEN queue.request_id IS NULL THEN 'unknown'
                WHEN queue.purge_fenced_at IS NOT NULL THEN 'fenced'
                WHEN queue.status = 'completed' THEN 'retained'
                ELSE 'pending'
            END
        ) END,
        'costSnapshot', CASE WHEN snapshot.request_id IS NULL THEN NULL ELSE pg_catalog.jsonb_build_object(
            'knownUsd', CASE WHEN snapshot.usage_unknown THEN NULL ELSE snapshot.total_known_cost_usd END,
            'conservativeUsd', snapshot.total_conservative_cost_usd,
            'complete', snapshot.directly_attributable_cost_complete AND NOT snapshot.usage_unknown,
            'usageUnknown', snapshot.usage_unknown
        ) END,
        'cursorPaidAt', page.paid_at,
        'cursorId', page.id
    ) || CASE WHEN p_order_id IS NOT NULL THEN pg_catalog.jsonb_build_object('userId', page.user_id)
        ELSE '{}'::JSONB END ORDER BY page.paid_at DESC, page.id DESC), '[]'::JSONB)
    INTO v_rows
    FROM page
    LEFT JOIN public.users AS account ON account.id = page.user_id
    LEFT JOIN LATERAL (
        SELECT candidate.*
        FROM public.analysis_order_audit_bundles AS candidate
        WHERE (candidate.order_id = page.id OR candidate.request_id = page.result_request_id)
          AND (NOT page.result_published OR (
              candidate.request_id = page.result_request_id
              AND (candidate.order_id IS NULL OR candidate.order_id = page.id)
          ))
        ORDER BY candidate.version DESC
        LIMIT 1
    ) AS bundle ON TRUE
    LEFT JOIN public.analysis_order_audit_assembly_queue AS queue
        ON queue.request_id = bundle.request_id
    LEFT JOIN public.analysis_v2_cost_rollup_snapshots AS snapshot
        ON snapshot.request_id = page.result_request_id;

    RETURN pg_catalog.jsonb_build_object('rows', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.load_admin_orders_filtered(TIMESTAMPTZ, UUID, INTEGER, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_admin_orders_filtered(TIMESTAMPTZ, UUID, INTEGER, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID)
    TO service_role;

-- Existing callers retain the original signature and projection.
CREATE OR REPLACE FUNCTION public.load_admin_orders(
    p_cursor_paid_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_page_size INTEGER DEFAULT 25
)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT public.load_admin_orders_filtered(p_cursor_paid_at, p_cursor_id, p_page_size, NULL, NULL, NULL, NULL);
$$;

CREATE OR REPLACE FUNCTION public.load_admin_order_customers(p_request_ids UUID[])
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_rows JSONB;
BEGIN
    IF p_request_ids IS NULL OR pg_catalog.cardinality(p_request_ids) > 50 THEN
        RAISE EXCEPTION 'ADMIN_ORDER_CUSTOMER_FILTER_INVALID';
    END IF;
    WITH latest AS (
        SELECT DISTINCT ON (bundle.request_id)
               bundle.request_id, bundle.order_id
        FROM public.analysis_order_audit_bundles AS bundle
        WHERE bundle.request_id = ANY (p_request_ids)
        ORDER BY bundle.request_id, bundle.version DESC
    )
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'requestId', latest.request_id,
        'userId', CASE WHEN pg_catalog.cardinality(p_request_ids) = 1 THEN orders.user_id END,
        'userName', account.name,
        'gender', account.gender,
        'birthyear', account.birthyear,
        'deviceLabel', orders.client_device_label,
        'attributionLabel', account.signup_attribution_label,
        'paidAmountKrw', orders.actual_amount_krw
    )), '[]'::JSONB)
    INTO v_rows
    FROM latest
    LEFT JOIN LATERAL (
        SELECT candidate.*
        FROM public.earlybird_orders AS candidate
        WHERE candidate.id = latest.order_id
           OR (latest.order_id IS NULL AND candidate.result_request_id = latest.request_id)
        ORDER BY candidate.paid_at DESC NULLS LAST, candidate.id DESC
        LIMIT 1
    ) AS orders ON TRUE
    LEFT JOIN public.users AS account ON account.id = orders.user_id;
    RETURN pg_catalog.jsonb_build_object('rows', v_rows);
END;
$$;

COMMIT;
