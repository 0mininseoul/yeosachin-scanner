BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.admin_order_precision_reviews (
    order_id UUID PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    reviewed_at TIMESTAMPTZ NOT NULL CHECK (pg_catalog.isfinite(reviewed_at))
);
ALTER TABLE public.admin_order_precision_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_order_precision_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_order_precision_reviews FROM PUBLIC, anon, authenticated, service_role;

-- A hold or a queued retry changes which orders are actionable, not whether
-- the fulfillment was previously assigned for review.
CREATE FUNCTION public.admin_order_has_precision_review_evidence(p_order_id UUID, p_request_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.earlybird_orders AS orders
        JOIN public.analysis_requests AS request
          ON request.id = orders.result_request_id AND request.user_id = orders.user_id
        JOIN public.analysis_v2_failure_receipts AS receipt ON receipt.request_id = request.id
        WHERE orders.id = p_order_id AND request.id = p_request_id
          AND orders.status = 'analysis_in_progress' AND orders.disclosure_version = 'earlybird-auto-email-v4'
          AND orders.payment_id IS NOT NULL AND orders.paid_at IS NOT NULL AND orders.seller_reference_confirmed_at IS NOT NULL
          AND orders.actual_groble_product_id = orders.expected_groble_product_id
          AND orders.actual_amount_krw BETWEEN 1 AND orders.expected_amount_krw
          AND request.pipeline_version = 'v2' AND request.status = 'failed' AND request.current_step = 'failed'
          AND EXISTS (
              SELECT 1 FROM public.earlybird_webhook_events AS payment
              WHERE payment.order_id = orders.id AND payment.payment_id = orders.payment_id
                AND payment.product_id = orders.expected_groble_product_id AND payment.amount_krw = orders.actual_amount_krw
                AND payment.event_type = 'payment.completed' AND payment.disposition = 'accepted'
          )
    );
$$;
REVOKE ALL ON FUNCTION public.admin_order_has_precision_review_evidence(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.record_admin_order_precision_review()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF public.admin_order_has_precision_review_evidence(NEW.order_id, NEW.request_id) THEN
        INSERT INTO public.admin_order_precision_reviews AS existing (order_id, reviewed_at)
        VALUES (NEW.order_id, NEW.manual_review_at)
        ON CONFLICT (order_id) DO UPDATE SET reviewed_at = EXCLUDED.reviewed_at
        WHERE existing.reviewed_at < EXCLUDED.reviewed_at;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.record_admin_order_precision_review() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER record_admin_order_precision_review
AFTER INSERT OR UPDATE OF status, request_id, manual_review_at, last_error_code ON public.earlybird_fulfillments
FOR EACH ROW WHEN (
    NEW.status = 'manual_review' AND NEW.last_error_code = 'ANALYSIS_FAILED'
    AND NEW.request_id IS NOT NULL AND pg_catalog.isfinite(NEW.manual_review_at)
)
EXECUTE FUNCTION public.record_admin_order_precision_review();

INSERT INTO public.admin_order_precision_reviews (order_id, reviewed_at)
SELECT fulfillment.order_id, fulfillment.manual_review_at
FROM public.earlybird_fulfillments AS fulfillment
WHERE fulfillment.status = 'manual_review' AND fulfillment.last_error_code = 'ANALYSIS_FAILED'
  AND fulfillment.request_id IS NOT NULL AND pg_catalog.isfinite(fulfillment.manual_review_at)
  AND public.admin_order_has_precision_review_evidence(fulfillment.order_id, fulfillment.request_id)
ON CONFLICT (order_id) DO NOTHING;

DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef('public.load_admin_order_detail_with_retained_link(uuid,uuid,integer)'::regprocedure);
    timeline_anchor TEXT := $anchor$                    ('precision_review', CASE WHEN orders.status = 'analysis_in_progress'$anchor$;
    timeline_replacement TEXT := $replacement$                    ('precision_review', GREATEST(
                        (SELECT review.reviewed_at FROM public.admin_order_precision_reviews AS review WHERE review.order_id = orders.id),
                        CASE WHEN orders.status = 'analysis_in_progress'$replacement$;
    timeline_end TEXT := $anchor$                        THEN fulfillment.manual_review_at END, 6),$anchor$;
    payload_anchor TEXT := $anchor$                    'extendedTimeline', timeline.extended_events,$anchor$;
    payload_replacement TEXT := $replacement$                    'extendedTimeline', timeline.extended_events,
                    'precisionReviewTimeUnknown', NOT (
                        timeline.extended_events @> '[{"kind":"precision_review"}]'::JSONB
                    ) AND EXISTS (
                        -- These enrollment paths verify manual review but do not store its timestamp.
                        SELECT 1
                        FROM (
                            SELECT source_request_id FROM public.earlybird_basic_private_name_recoveries
                            WHERE order_id = orders.id
                            UNION ALL
                            SELECT source_request_id FROM public.earlybird_standard_narrative_replays
                            WHERE order_id = orders.id
                              AND replay_kind IN ('narrative', 'profile_schema_0109', 'profile_api_2345', 'profile_api_0101')
                            UNION ALL
                            SELECT source_request_id FROM public.earlybird_basic_profile_shortfall_recoveries
                            WHERE order_id = orders.id
                            UNION ALL
                            SELECT source_request_id FROM public.earlybird_relationship_evidence_recoveries
                            WHERE order_id = orders.id
                        ) AS recovery
                        JOIN public.analysis_requests AS source
                          ON source.id = recovery.source_request_id AND source.user_id = orders.user_id
                        JOIN public.analysis_v2_failure_receipts AS receipt ON receipt.request_id = source.id
                        WHERE source.status = 'failed'
                    ),$replacement$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, timeline_anchor, '')) <> pg_catalog.length(timeline_anchor)
        OR pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, timeline_end, '')) <> pg_catalog.length(timeline_end)
        OR pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, payload_anchor, '')) <> pg_catalog.length(payload_anchor) THEN
        RAISE EXCEPTION 'ADMIN_ORDER_PRECISION_TIMELINE_DEFINITION_DRIFT';
    END IF;
    definition := pg_catalog.replace(definition, timeline_end, '                        THEN fulfillment.manual_review_at END), 6),');
    definition := pg_catalog.replace(definition, timeline_anchor, timeline_replacement);
    EXECUTE pg_catalog.replace(definition, payload_anchor, payload_replacement);
END;
$migration$;

COMMIT;
