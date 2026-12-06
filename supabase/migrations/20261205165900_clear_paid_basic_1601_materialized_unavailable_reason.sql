BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- The unavailable-reason trigger only runs on INSERT. Clear the working
-- row's stale reason when adopting the exact sealed feature evidence.
DO $migration$
DECLARE
    definition text := pg_get_functiondef('public.materialize_paid_basic_1601_feature_replay(uuid,integer,integer)'::regprocedure);
    transition constant text := 'SET terminal_classification=''verified_female'',classification_source=''manual_review'',';
    old_source constant text := '      AND f.feature_operation_key IS NULL AND f.feature_result_hash IS NULL AND f.pre_feature_admission IS NULL;';
BEGIN
    IF cardinality(string_to_array(definition,transition))<>2
       OR cardinality(string_to_array(definition,old_source))<>2 THEN
        RAISE EXCEPTION 'PAID_BASIC_1601_MATERIALIZATION_ROUTINE_DRIFT';
    END IF;
    definition := replace(definition,transition,transition||'unavailable_reason=NULL,');
    EXECUTE replace(definition,old_source,'      AND f.unavailable_reason=''ai_response'''||chr(10)||old_source);
END;
$migration$;

COMMIT;
