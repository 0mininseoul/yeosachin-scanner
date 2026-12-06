BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

DO $migration$
DECLARE
    routine constant regprocedure := 'public.paid_coupon_profile_replay_load_adoption(uuid,text,uuid,text,text)';
    definition text := pg_get_functiondef(routine);
    previous constant text := '    IF public.paid_coupon_profile_replay_source(p_request_id) IS NULL';
    replacement constant text := $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        SELECT adoption.source_run_id INTO v_run_id
        FROM public.paid_basic_204532_archive_scope_v1(p_request_id) scope
        JOIN public.analysis_v2_recovery_provider_run_adoptions adoption
          ON (adoption.request_id,adoption.job_key,adoption.operation_key,adoption.destination_input_hash,
              adoption.source_request_id,adoption.source_job_key)
           =(p_request_id,p_job_key,p_operation_key,p_provider_input_hash,scope.source_request_id,p_job_key)
        JOIN public.analysis_pipeline_jobs job
          ON (job.request_id,job.job_key,job.status,job.lease_token,job.claim_workload_role,job.claim_contract_version)
           =(p_request_id,p_job_key,'processing',p_claim_token,'paid',2)
        JOIN LATERAL public.paid_basic_204532_provider_sources_v1(scope.original_request_id,scope.source_request_id) receipt
          ON (receipt.request_id,receipt.job_key,receipt.operation_key,receipt.run_id,receipt.credential_slot)
           =(adoption.source_request_id,adoption.source_job_key,adoption.source_operation_key,adoption.source_run_id,'secondary')
        WHERE job.lease_expires_at>clock_timestamp()
          AND (p_job_key='track:target-evidence:collect' OR p_job_key~'^track:profiles:batch:[0-5]$');
        IF NOT FOUND THEN RETURN NULL; END IF;
        RETURN public.analysis_v2_load_provider_evidence_source(
            p_request_id,p_job_key,p_claim_token,p_operation_key,p_provider_input_hash,'apify',v_run_id,'secondary');
    END IF;
    IF public.paid_coupon_profile_replay_source(p_request_id) IS NULL$new$;
BEGIN
    IF cardinality(string_to_array(definition,previous))<>2 THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_EVIDENCE_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition,previous,replacement);
END;
$migration$;

COMMIT;
