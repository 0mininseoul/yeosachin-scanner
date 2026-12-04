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

CREATE FUNCTION public.record_admin_order_precision_review()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.load_earlybird_final_analysis_failures(ARRAY[NEW.order_id], NULL, NEW.request_id)
        WHERE outcome = 'refund_required'
    ) THEN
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
  AND EXISTS (
      SELECT 1 FROM public.load_earlybird_final_analysis_failures(
          ARRAY[fulfillment.order_id], NULL, fulfillment.request_id
      ) WHERE outcome = 'refund_required'
  )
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
                        -- This legacy recovery path required manual review and a verified failed request,
                        -- but its enrollment stored only the time the recovery was queued.
                        SELECT 1
                        FROM public.earlybird_basic_private_name_recoveries AS recovery
                        JOIN public.analysis_requests AS source
                          ON source.id = recovery.source_request_id AND source.user_id = orders.user_id
                        JOIN public.analysis_v2_failure_receipts AS receipt ON receipt.request_id = source.id
                        WHERE recovery.order_id = orders.id AND source.status = 'failed'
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
