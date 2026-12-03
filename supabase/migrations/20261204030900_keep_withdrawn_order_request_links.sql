BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.admin_retained_order_request_links (
    request_id UUID NOT NULL,
    order_id UUID NOT NULL REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    PRIMARY KEY (request_id, order_id)
);

CREATE INDEX admin_retained_order_request_links_order_idx
    ON public.admin_retained_order_request_links(order_id);

ALTER TABLE public.admin_retained_order_request_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_retained_order_request_links FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.admin_retained_order_request_links TO service_role;

CREATE FUNCTION public.record_retained_order_request_link()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.admin_retained_order_request_links(request_id, order_id)
    VALUES (OLD.result_request_id, OLD.id)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.record_retained_order_request_link() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER earlybird_order_withdrawal_request_link
    BEFORE UPDATE OF result_request_id ON public.earlybird_orders
    FOR EACH ROW
    WHEN (
        OLD.result_request_id IS NOT NULL
        AND OLD.paid_at IS NOT NULL
        AND NEW.result_request_id IS NULL
        AND NEW.disclosure_text = 'retained_order_ledger'
        AND OLD.disclosure_text IS DISTINCT FROM NEW.disclosure_text
    )
    EXECUTE FUNCTION public.record_retained_order_request_link();

CREATE FUNCTION public.load_admin_order_detail_with_retained_link(
    p_order_id UUID,
    p_request_id UUID,
    p_page_size INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_detail JSONB;
    v_linked_orders UUID[];
BEGIN
    v_detail := public.load_admin_orders_filtered(NULL,NULL,p_page_size,NULL,NULL,NULL,p_order_id,p_request_id);

    IF p_request_id IS NOT NULL AND pg_catalog.jsonb_array_length(v_detail->'rows') = 0 THEN
        SELECT pg_catalog.array_agg(retained.order_id) INTO v_linked_orders
        FROM (
            SELECT link.order_id
            FROM public.admin_retained_order_request_links AS link
            JOIN public.earlybird_orders AS orders ON orders.id = link.order_id
            WHERE link.request_id = p_request_id AND orders.disclosure_text = 'retained_order_ledger'
              AND orders.paid_at IS NOT NULL
              AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
            UNION
            SELECT fulfillment.order_id
            FROM public.earlybird_fulfillments AS fulfillment
            JOIN public.earlybird_orders AS orders ON orders.id = fulfillment.order_id
            JOIN public.analysis_requests AS request
              ON request.id = fulfillment.request_id AND request.user_id = orders.user_id
            WHERE fulfillment.request_id = p_request_id AND fulfillment.status = 'completed'
              AND orders.disclosure_text = 'retained_order_ledger'
              AND orders.paid_at IS NOT NULL
              AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
        ) AS retained;

        IF pg_catalog.cardinality(v_linked_orders) = 1 AND (p_order_id IS NULL OR p_order_id = v_linked_orders[1]) THEN
            v_detail := public.load_admin_orders_filtered(NULL,NULL,p_page_size,NULL,NULL,NULL,v_linked_orders[1],NULL);
        END IF;
    END IF;

    -- Retained links open the transaction record without attaching an old report or preflight screen.
    RETURN (
        SELECT pg_catalog.jsonb_build_object(
            'rows',
            COALESCE(pg_catalog.jsonb_agg(
                CASE WHEN orders.disclosure_text = 'retained_order_ledger'
                    THEN detail.row_data || pg_catalog.jsonb_build_object(
                        'retainedOrder', TRUE,
                        'requestId', NULL, 'bundle', NULL, 'resultPublished', FALSE,
                        'preflightId', NULL, 'preflightScreenArchived', FALSE,
                        'costSnapshot', CASE
                            WHEN cost.bundle IS NOT NULL THEN pg_catalog.jsonb_build_object(
                                'knownUsd', cost.bundle->'knownUsd',
                                'conservativeUsd', cost.bundle->'conservativeUsd',
                                'complete', cost.bundle->>'costStatus' = 'complete',
                                'usageUnknown', cost.bundle->>'costStatus' = 'unknown',
                                'costStatus', cost.bundle->>'costStatus'
                            )
                            WHEN snapshot.request_id IS NOT NULL THEN pg_catalog.jsonb_build_object(
                                'knownUsd', CASE WHEN snapshot.usage_unknown THEN NULL ELSE snapshot.total_known_cost_usd END,
                                'conservativeUsd', snapshot.total_conservative_cost_usd,
                                'complete', snapshot.directly_attributable_cost_complete AND NOT snapshot.usage_unknown,
                                'usageUnknown', snapshot.usage_unknown
                            )
                            ELSE detail.row_data->'costSnapshot'
                        END
                    )
                    ELSE detail.row_data
                END ORDER BY detail.position
            ), '[]'::JSONB)
        )
        FROM pg_catalog.jsonb_array_elements(v_detail->'rows') WITH ORDINALITY AS detail(row_data, position)
        LEFT JOIN public.earlybird_orders AS orders ON orders.id = (detail.row_data->>'orderId')::UUID
        LEFT JOIN LATERAL (
            SELECT COALESCE(
                (SELECT (pg_catalog.array_agg(link.request_id))[1]
                 FROM public.admin_retained_order_request_links AS link
                 WHERE link.order_id = orders.id HAVING count(*) = 1),
                (SELECT fulfillment.request_id
                 FROM public.earlybird_fulfillments AS fulfillment
                 JOIN public.analysis_requests AS request
                   ON request.id = fulfillment.request_id AND request.user_id = orders.user_id
                 WHERE fulfillment.order_id = orders.id AND fulfillment.status = 'completed'),
                p_request_id
            ) AS request_id
            WHERE orders.disclosure_text = 'retained_order_ledger'
        ) AS retained ON TRUE
        LEFT JOIN LATERAL (
            SELECT pg_catalog.jsonb_build_object(
                'knownUsd', bundle.cost_known_usd,
                'conservativeUsd', bundle.cost_conservative_usd,
                'costStatus', bundle.cost_status
            ) AS bundle_cost
            FROM public.analysis_order_audit_bundles AS bundle
            WHERE bundle.request_id = retained.request_id AND (bundle.order_id IS NULL OR bundle.order_id = orders.id)
            ORDER BY bundle.version DESC
            LIMIT 1
        ) AS retained_bundle ON TRUE
        CROSS JOIN LATERAL (
            SELECT CASE WHEN retained.request_id IS NULL THEN NULLIF(detail.row_data->'bundle', 'null'::JSONB)
                        ELSE retained_bundle.bundle_cost END AS bundle
        ) AS cost
        LEFT JOIN public.analysis_v2_cost_rollup_snapshots AS snapshot
          ON snapshot.request_id = retained.request_id AND (snapshot.order_id IS NULL OR snapshot.order_id = orders.id)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.load_admin_order_detail_with_retained_link(UUID, UUID, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_admin_order_detail_with_retained_link(UUID, UUID, INTEGER)
    TO service_role;

CREATE TABLE public.admin_retained_withdrawal_demographics (
    account_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
    gender TEXT CHECK (gender IN ('male', 'female')),
    birthyear TEXT CHECK (birthyear ~ '^[0-9]{4}$'),
    CHECK (gender IS NOT NULL OR birthyear IS NOT NULL)
);

ALTER TABLE public.admin_retained_withdrawal_demographics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_retained_withdrawal_demographics FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, DELETE ON TABLE public.admin_retained_withdrawal_demographics TO service_role;

CREATE FUNCTION public.record_retained_withdrawal_demographics()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_gender TEXT := CASE
        WHEN OLD.gender IN ('male', '남성') THEN 'male'
        WHEN OLD.gender IN ('female', '여성') THEN 'female'
    END;
    v_birthyear TEXT := CASE WHEN OLD.birthyear ~ '^[0-9]{4}$' THEN OLD.birthyear END;
BEGIN
    IF (v_gender IS NOT NULL OR v_birthyear IS NOT NULL) AND EXISTS (
        SELECT 1 FROM public.account_deletion_jobs AS job
        WHERE job.account_id = OLD.id AND job.state = 'objects_purged'
    ) THEN
        INSERT INTO public.admin_retained_withdrawal_demographics(account_id, gender, birthyear)
        VALUES (OLD.id, v_gender, v_birthyear)
        ON CONFLICT (account_id) DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.record_retained_withdrawal_demographics() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER account_withdrawal_retain_demographics
    AFTER UPDATE OF provider ON public.users
    FOR EACH ROW
    WHEN (
        NEW.lifecycle = 'retired' AND NEW.provider = 'retired'
        AND OLD.provider IS DISTINCT FROM NEW.provider
    )
    EXECUTE FUNCTION public.record_retained_withdrawal_demographics();

CREATE OR REPLACE FUNCTION public.load_admin_users_with_withdrawal(
    p_user_id UUID,
    p_search TEXT,
    p_cursor_created_at TIMESTAMPTZ,
    p_cursor_id UUID,
    p_page_size INTEGER
)
RETURNS JSONB
LANGUAGE SQL STABLE SET search_path = ''
AS $$
    SELECT pg_catalog.jsonb_build_object(
        'rows',
        COALESCE(pg_catalog.jsonb_agg(
            account.row_data || CASE WHEN job.account_id IS NOT NULL THEN
                pg_catalog.jsonb_build_object(
                    'withdrawal_state', CASE WHEN job.state IN ('completed', 'database_purged') THEN job.state ELSE 'in_progress' END,
                    'withdrawn_at', job.completed_at
                )
            ELSE '{}'::JSONB END || CASE WHEN demographics.account_id IS NOT NULL THEN
                pg_catalog.jsonb_build_object(
                    'gender', demographics.gender, 'birthyear', demographics.birthyear,
                    'retained_demographics', TRUE
                )
            ELSE '{}'::JSONB END
            ORDER BY account.position
        ), '[]'::JSONB)
    )
    FROM pg_catalog.jsonb_array_elements(
        public.load_admin_users_filtered(p_user_id, p_search, p_cursor_created_at, p_cursor_id, p_page_size)->'rows'
    ) WITH ORDINALITY AS account(row_data, position)
    LEFT JOIN public.account_deletion_jobs AS job
      ON job.account_id = (account.row_data->>'id')::UUID
     AND account.row_data->>'lifecycle' = 'retired'
    LEFT JOIN public.admin_retained_withdrawal_demographics AS demographics
      ON demographics.account_id = job.account_id
     AND job.state IN ('database_purged', 'completed');
$$;

COMMIT;
