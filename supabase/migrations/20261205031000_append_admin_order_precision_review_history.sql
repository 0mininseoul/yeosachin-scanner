BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.admin_order_precision_reviews
    DROP CONSTRAINT admin_order_precision_reviews_pkey,
    ADD CONSTRAINT admin_order_precision_reviews_pkey PRIMARY KEY (order_id, reviewed_at);

CREATE OR REPLACE FUNCTION public.record_admin_order_precision_review()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF public.admin_order_has_precision_review_evidence(NEW.order_id, NEW.request_id) THEN
        INSERT INTO public.admin_order_precision_reviews (order_id, reviewed_at)
        VALUES (NEW.order_id, NEW.manual_review_at)
        ON CONFLICT (order_id, reviewed_at) DO NOTHING;
    END IF;
    RETURN NULL;
END;
$$;

-- Keep the existing timeline milestone for older console builds.
DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef('public.load_admin_order_detail_with_retained_link(uuid,uuid,integer)'::regprocedure);
    review_anchor TEXT := $anchor$(SELECT review.reviewed_at FROM public.admin_order_precision_reviews AS review WHERE review.order_id = orders.id)$anchor$;
    review_latest TEXT := $replacement$(SELECT max(review.reviewed_at) FROM public.admin_order_precision_reviews AS review WHERE review.order_id = orders.id)$replacement$;
    payload_anchor TEXT := $anchor$                    'extendedTimeline', timeline.extended_events,$anchor$;
    payload_with_history TEXT := $replacement$                    'extendedTimeline', timeline.extended_events,
                    'precisionReviewHistory', COALESCE((
                        SELECT pg_catalog.jsonb_agg(review.reviewed_at ORDER BY review.reviewed_at)
                        FROM public.admin_order_precision_reviews AS review
                        WHERE review.order_id = orders.id
                    ), '[]'::JSONB),$replacement$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, review_anchor, '')) <> pg_catalog.length(review_anchor)
       OR pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, payload_anchor, '')) <> pg_catalog.length(payload_anchor) THEN
        RAISE EXCEPTION 'ADMIN_ORDER_PRECISION_HISTORY_DEFINITION_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(pg_catalog.replace(definition, review_anchor, review_latest), payload_anchor, payload_with_history);
END;
$migration$;

COMMIT;
