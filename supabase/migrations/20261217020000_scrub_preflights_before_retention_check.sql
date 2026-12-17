BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

-- scrub_terminal_analysis_v2_preflights runs on every preflight retention call
-- (about 1,150 a day). The planner applied its per-request recovery retention
-- check (about 5 ms each) while scanning analysis_requests, so the check ran on
-- every completed or failed v2 request before the join to preflights: about
-- 2.2 s a call with 400 such requests and nothing to scrub, growing with each
-- new request.
--
-- Narrow to unscrubbed consumed preflights first, then run the retention check
-- only on those. The scrubbed rows, their order, the limit, the row lock and
-- the scrubbed values are unchanged. The locked row's own conditions are
-- checked again so a concurrent scrub or change is never overwritten.
DO $scrub_retention_order$
DECLARE
    routine CONSTANT regprocedure :=
        'public.scrub_terminal_analysis_v2_preflights(integer)'::regprocedure;
    old_cte CONSTANT text := $old$    WITH terminal AS (
        SELECT preflight.id
        FROM public.analysis_preflights AS preflight
        JOIN public.analysis_requests AS analysis_request
          ON analysis_request.id = preflight.consumed_request_id
        WHERE preflight.status = 'consumed'
          AND analysis_request.pipeline_version = 'v2'
          AND analysis_request.status IN ('completed', 'failed')
          AND preflight.pii_scrubbed_at IS NULL
          AND public.analysis_v2_recovery_retention_until(analysis_request.id) IS NULL
        ORDER BY analysis_request.completed_at NULLS LAST, preflight.id
        LIMIT p_limit
        FOR UPDATE OF preflight SKIP LOCKED
    )
$old$;
    new_cte CONSTANT text := $new$    -- Narrow to unscrubbed consumed preflights before the per-request
    -- retention check, which is too costly to run on every terminal request.
    WITH unscrubbed AS MATERIALIZED (
        SELECT preflight.id,
               analysis_request.id AS request_id,
               analysis_request.completed_at
        FROM public.analysis_preflights AS preflight
        JOIN public.analysis_requests AS analysis_request
          ON analysis_request.id = preflight.consumed_request_id
        WHERE preflight.status = 'consumed'
          AND analysis_request.pipeline_version = 'v2'
          AND analysis_request.status IN ('completed', 'failed')
          AND preflight.pii_scrubbed_at IS NULL
    ), terminal AS (
        SELECT preflight.id
        FROM unscrubbed
        JOIN public.analysis_preflights AS preflight
          ON preflight.id = unscrubbed.id
        WHERE preflight.status = 'consumed'
          AND preflight.consumed_request_id = unscrubbed.request_id
          AND preflight.pii_scrubbed_at IS NULL
          AND public.analysis_v2_recovery_retention_until(unscrubbed.request_id) IS NULL
        ORDER BY unscrubbed.completed_at NULLS LAST, preflight.id
        LIMIT p_limit
        FOR UPDATE OF preflight SKIP LOCKED
    )
$new$;
    definition text := pg_get_functiondef(routine);
BEGIN
    IF cardinality(string_to_array(definition, old_cte)) <> 2
       OR strpos(definition, 'SECURITY DEFINER') = 0
       OR strpos(definition, 'pii_scrubbed_at = clock_timestamp()') = 0 THEN
        RAISE EXCEPTION 'SCRUB_TERMINAL_PREFLIGHT_DEFINITION_DRIFT';
    END IF;
    EXECUTE replace(definition, old_cte, new_cte);
END;
$scrub_retention_order$;

COMMIT;
