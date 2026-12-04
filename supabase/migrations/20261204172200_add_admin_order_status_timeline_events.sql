BEGIN;
SET LOCAL lock_timeout = '5s';

-- Read queue and final-review timestamps with the same criteria used for the console status.
CREATE OR REPLACE FUNCTION public.load_admin_order_detail_with_retained_link(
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
                (CASE WHEN orders.disclosure_text = 'retained_order_ledger'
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
                END) || pg_catalog.jsonb_build_object(
                    'timeline', timeline.events,
                    'extendedTimeline', timeline.extended_events,
                    'timelineRequestId', CASE WHEN orders.disclosure_text <> 'retained_order_ledger' THEN analysis.id END
                ) ORDER BY detail.position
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
        LEFT JOIN public.analysis_requests AS analysis
          ON analysis.user_id = orders.user_id AND analysis.id = CASE
              WHEN orders.disclosure_text = 'retained_order_ledger' THEN COALESCE(p_request_id, retained.request_id)
              ELSE COALESCE(p_request_id, orders.result_request_id, CASE
                  WHEN orders.status IN ('completed', 'refunded', 'cancelled') THEN (detail.row_data->>'requestId')::UUID
              END)
          END
        LEFT JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.order_id = orders.id
        LEFT JOIN public.analysis_preflights AS preflight
          ON preflight.id = orders.preflight_id AND orders.disclosure_text <> 'retained_order_ledger'
         AND (preflight.user_id IS NULL OR preflight.user_id = orders.user_id)
        CROSS JOIN LATERAL (
            WITH payment_changes AS (
                SELECT DISTINCT
                    CASE event.disposition
                        WHEN 'cancel_requested' THEN 'cancellation_requested'
                        WHEN 'refunded' THEN 'refund_completed'
                        ELSE 'partial_refund'
                    END AS kind,
                    CASE WHEN event.event_type = 'payment.cancel_requested' THEN event.occurred_at ELSE event.refunded_at END AS at,
                    CASE WHEN event.disposition IN ('partial_refund_recorded', 'refund_unmatched') THEN event.event_id ELSE '' END AS event_key
                FROM public.earlybird_webhook_events AS event
                WHERE event.payment_id = orders.payment_id
                  AND event.product_id = orders.expected_groble_product_id
                  AND event.product_id = orders.actual_groble_product_id
                  AND event.amount_krw = orders.actual_amount_krw
                  AND (
                      (event.order_id = orders.id AND event.event_type = 'payment.cancel_requested'
                       AND event.disposition = 'cancel_requested')
                      OR (event.event_type = 'payment.refunded'
                          AND event.refunded_at <= pg_catalog.now()
                          AND event.refund_amount_krw > 0 AND event.refund_amount_krw <= orders.actual_amount_krw
                          AND (
                              (event.order_id = orders.id AND event.disposition IN ('partial_refund_recorded', 'refunded'))
                              OR (event.order_id IS NULL AND event.disposition = 'refund_unmatched' AND event.partial_refund IS TRUE)
                          ))
                  )
                ORDER BY at DESC NULLS LAST, kind, event_key
                LIMIT 20
            ), milestones AS (
                SELECT milestone.kind, milestone.at, milestone.sequence, '' AS event_key
                FROM (VALUES
                    ('preflight_created', preflight.created_at, 1),
                    ('order_created', orders.created_at, 2),
                    ('payment_completed', orders.paid_at, 3),
                    ('analysis_waiting', COALESCE(fulfillment.created_at, (
                        SELECT pg_catalog.min(accepted.processed_at)
                        FROM public.earlybird_webhook_events AS accepted
                        WHERE accepted.order_id = orders.id AND accepted.payment_id = orders.payment_id
                          AND accepted.event_type = 'payment.completed' AND accepted.disposition = 'accepted'
                          AND accepted.product_id = orders.expected_groble_product_id
                          AND accepted.product_id = orders.actual_groble_product_id
                          AND accepted.amount_krw = orders.actual_amount_krw
                    )), 4),
                    ('analysis_requested', analysis.created_at, 5),
                    ('precision_review', CASE WHEN orders.status = 'analysis_in_progress'
                          AND orders.actual_amount_krw > 0
                          AND fulfillment.request_id = analysis.id
                          AND fulfillment.manual_review_at IS NOT NULL
                          AND EXISTS (
                              SELECT 1 FROM public.load_earlybird_final_analysis_failures(
                                  ARRAY[orders.id], NULL, analysis.id
                              )
                          )
                        THEN fulfillment.manual_review_at END, 6),
                    ('analysis_completed', CASE WHEN analysis.status = 'completed' THEN analysis.completed_at END, 7),
                    ('order_completed', CASE WHEN fulfillment.request_id = analysis.id AND fulfillment.status = 'completed'
                        THEN fulfillment.completed_at END, 8)
                ) AS milestone(kind, at, sequence)
                UNION ALL
                SELECT kind, at, CASE kind
                    WHEN 'cancellation_requested' THEN 9 WHEN 'partial_refund' THEN 10 ELSE 11
                END, event_key FROM payment_changes
            )
            -- Keep the original enum and page limit for consoles already loaded during rollout.
            SELECT COALESCE(pg_catalog.jsonb_agg(event ORDER BY at, sequence, event_key)
                       FILTER (WHERE kind NOT IN ('preflight_created', 'analysis_waiting', 'precision_review')), '[]'::JSONB) AS events,
                   COALESCE(pg_catalog.jsonb_agg(event ORDER BY at, sequence, event_key), '[]'::JSONB) AS extended_events
            FROM milestones
            CROSS JOIN LATERAL (SELECT pg_catalog.jsonb_build_object('kind', kind, 'at', at) AS event) AS entries
            WHERE pg_catalog.isfinite(at)
        ) AS timeline
    );
END;
$$;

COMMIT;
