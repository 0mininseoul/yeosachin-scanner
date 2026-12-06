BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- The expanded paid route now admits Basic. Its two wrappers must reach the
-- shared dispatch, attempt, and budget guards that already seal the two
-- narrative keys for this successor. The wrappers still enforce paid approval.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.authorize_paid_standard_vertex_dispatch_v1(uuid,text,uuid,text)',
         $old$    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN FALSE; END IF;
$old$,
         'public.authorize_analysis_v2_vertex_dispatch_v1(p_request_id,p_job_key,p_claim_token,p_job_input_hash)'),
        ('public.reserve_paid_standard_ai_attempt_v1(uuid,text,uuid,text,smallint,uuid,jsonb,text)',
         $old$    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN';
    END IF;
$old$,
         'public.reserve_analysis_v2_ai_attempt(p_request_id,p_job_key,p_claim_token,p_operation_key,')
    ) AS changes(signature,old_guard,shared_guard) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.old_guard)) <> 2
           OR cardinality(string_to_array(definition,patch.shared_guard)) <> 2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_EXPANDED_NARRATIVE_GUARD_DRIFT';
        END IF;
        EXECUTE replace(definition,patch.old_guard,'');
    END LOOP;
END;
$migration$;

COMMIT;
