BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The failed source used verified adoptions for all collection. Its approved
-- replay proof already requires exactly 19 adoptions and zero native runs.
DO $replay$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)'::REGPROCEDURE
    );
    old_test CONSTANT TEXT := $old$          AND (
              EXISTS (
                  SELECT 1 FROM public.analysis_v2_provider_runs AS source_run
                  WHERE source_run.request_id = failed_request.id
              )$old$;
    new_test CONSTANT TEXT := $new$          AND (
              (rearm.rearm_generation = 6
               AND public.paid_coupon_profile_replay_ready(rearm.order_id, rearm.source_request_id))
              OR EXISTS (
                  SELECT 1 FROM public.analysis_v2_provider_runs AS source_run
                  WHERE source_run.request_id = failed_request.id
              )$new$;
BEGIN
    IF length(definition) - length(replace(definition, old_test, '')) <> length(old_test) THEN
        RAISE EXCEPTION 'PAID_COUPON_SAVED_COLLECTION_READY_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, old_test, new_test);
END;
$replay$;

COMMIT;
