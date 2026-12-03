BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- This scoped proof authorizes a first use of the existing current-run ledger.
-- Entering the legacy resolver first acquires locks for a source known absent.
DO $migration$
DECLARE
    routine constant regprocedure :=
        'public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)';
    definition text := pg_get_functiondef(routine);
    old_call constant text := $old$    BEGIN
        RETURN public.resolve_analysis_v2_recovery_provider_run_pre_pfe3($old$;
    new_call constant text := $new$    IF p_logical_provider = 'apify'
       AND public.earlybird_basic_first_collections_ready(
           p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
           p_actor_id, p_credential_slot, p_max_charge_usd
       ) THEN
        RETURN NULL;
    END IF;

    BEGIN
        RETURN public.resolve_analysis_v2_recovery_provider_run_pre_pfe3($new$;
    old_exception constant text := $old$           OR NOT (
               public.earlybird_vertex_daily_incident_fresh_operation_v1(
                   p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
                   p_actor_id, p_credential_slot, p_max_charge_usd
               ) OR public.earlybird_basic_first_collections_ready(
                   p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
                   p_actor_id, p_credential_slot, p_max_charge_usd
               )
           ) THEN$old$;
    new_exception constant text := $new$           OR NOT public.earlybird_vertex_daily_incident_fresh_operation_v1(
               p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
               p_actor_id, p_credential_slot, p_max_charge_usd
           ) THEN$new$;
BEGIN
    IF cardinality(string_to_array(definition,old_call)) <> 2
        OR cardinality(string_to_array(definition,old_exception)) <> 2
    THEN RAISE EXCEPTION 'PAID_BASIC_ADOPTION_LOCK_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(replace(definition,old_call,new_call),old_exception,new_exception);
END;
$migration$;

COMMIT;
