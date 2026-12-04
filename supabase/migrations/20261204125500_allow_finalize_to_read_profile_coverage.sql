BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Finalization already holds a request-scoped job lease. Permit that lease
-- to read saved profile classifications if the gender counts alone fall short.
DO $migration$
DECLARE
    definition text := pg_get_functiondef(
        'public.analysis_v2_assert_ai_scoring_stage_consumer(public.analysis_pipeline_jobs,text)'::regprocedure
    );
    previous constant text := $old$'coordinator:join:final-score', 'track:narratives:batch:0'
        )
        WHEN 'primary_join'$old$;
    updated constant text := $new$'coordinator:join:final-score', 'track:narratives:batch:0', 'coordinator:finalize'
        )
        WHEN 'primary_join'$new$;
BEGIN
    IF cardinality(string_to_array(definition, previous)) <> 2 THEN
        RAISE EXCEPTION 'PAID_FINALIZER_PROFILE_CONSUMER_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, previous, updated);
END;
$migration$;

COMMIT;
