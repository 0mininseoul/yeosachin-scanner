-- One owner-approved exception to the saved gender review floor.
-- Order 498cc6 (Basic, rerun through the Apify re-import, PR #1042/#1050) failed the paid gender
-- coverage gate twice. Its saved console review settles 66 of 178 profiles, below the 55% floor of 98.
-- The owner approved finishing it at that count on 2026-12-06: most unsettled accounts are new
-- accounts with nothing to judge. The exception is keyed to this one order and request; every other
-- resumed review keeps ceil(roster * 0.55). The worker's gate reads the applied minimum.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_gender_review_floor_exceptions (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    minimum_determined integer NOT NULL CHECK (minimum_determined BETWEEN 1 AND 900),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200),
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.paid_gender_review_floor_exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_gender_review_floor_exceptions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_gender_review_floor_exceptions FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    target constant text := '6e16b8e6e698058b0308705b429be169c5a96de0f575647cd41f6d3d459c35c1';
BEGIN
    -- A database without this order (a local reset) records nothing.
    IF NOT EXISTS (SELECT FROM public.earlybird_orders o
                   WHERE encode(sha256(convert_to(o.id::text, 'UTF8')), 'hex') = target) THEN
        RETURN;
    END IF;
    INSERT INTO public.paid_gender_review_floor_exceptions(request_id, order_id, minimum_determined, reason)
    SELECT o.result_request_id, o.id, 66, 'owner approved 66 of 178: most unsettled accounts are new accounts'
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id = o.result_request_id
    WHERE encode(sha256(convert_to(o.id::text, 'UTF8')), 'hex') = target
      AND o.plan_id = 'basic' AND o.status = 'analysis_in_progress'
      AND (r.status, r.error_message) = ('failed', 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
      AND public.paid_purged_apify_reimport_reopened_v1(o.result_request_id)
      AND (SELECT sum(d.item_count) FROM public.analysis_v2_dag_batch_topology d
           WHERE (d.request_id, d.topology_kind) = (o.result_request_id, 'profile')) = 178;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PAID_GENDER_REVIEW_FLOOR_EXCEPTION_TARGET_DRIFT';
    END IF;
END;
$migration$;

DO $migration$
DECLARE
    definition text;
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$review_floor := ceil(roster * 0.55)::integer;$old$,
         $new$review_floor := coalesce((SELECT e.minimum_determined FROM public.paid_gender_review_floor_exceptions e
            WHERE (e.request_id, e.order_id) = (request_row.id, paid.id)), ceil(roster * 0.55)::integer);$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$THEN ceil(selected * 0.55)::integer$old$,
         $new$THEN coalesce((SELECT e.minimum_determined FROM public.paid_gender_review_floor_exceptions e
            WHERE e.request_id = p_request_id), ceil(selected * 0.55)::integer)$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_GENDER_REVIEW_FLOOR_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
