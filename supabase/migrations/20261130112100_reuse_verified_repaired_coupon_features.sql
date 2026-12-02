BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Retain the original rejection and metered settlement. The verified
-- deterministic replacement is reusable when its exact result hash matches.
DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.paid_coupon_ai_reusable_operation(uuid,uuid,text,text,text)'::regprocedure
    );
    previous CONSTANT TEXT := $old$      AND attempt.status = 'success' AND attempt.finish_reason = 'STOP' AND attempt.usage_complete$old$;
BEGIN
    IF length(definition) - length(replace(definition, previous, '')) <> length(previous) THEN
        RAISE EXCEPTION 'PAID_COUPON_REPAIRED_RESULT_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, previous, $new$      AND attempt.finish_reason = 'STOP' AND attempt.usage_complete
      AND (
          attempt.status = 'success'
          OR (
              attempt.status = 'response_rejected'
              AND scheduler.stage = 'featureAnalysis'
              AND public.analysis_v2_has_repaired_feature_lineage_v1(
                  scheduler.request_id, scheduler.job_key, scheduler.operation_key,
                  scheduler.result_json->>'resultHash'
              )
          )
      )$new$);
END;
$migration$;

COMMIT;
