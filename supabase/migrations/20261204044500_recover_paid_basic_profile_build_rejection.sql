BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- The original receipt stays in place. Authorize the newer build only after
-- that exact candidate's old build was rejected before it started or cost money.
CREATE FUNCTION public.earlybird_basic_old_profile_build_rejected(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_final_profile_repairs scope
        JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id)=(scope.order_id,scope.request_id)
        JOIN public.analysis_pipeline_jobs job ON job.request_id=scope.request_id
          AND job.job_key='track:profiles:batch:2' AND job.input_hash=scope.job_input_hash
        CROSS JOIN LATERAL (SELECT public.earlybird_basic_final_profile_missing(scope.request_id) AS username) candidate
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-repair',ARRAY[
            'profile-repair-v1','apify/instagram-scraper','0.0.692',candidate.username]) key
        JOIN public.analysis_v2_provider_runs rejected ON (rejected.request_id,rejected.job_key,rejected.operation_key,rejected.input_hash)=
            (scope.request_id,job.job_key,key.operation_key,key.input_hash)
        JOIN public.analysis_provider_admission_leases admission ON (admission.request_id,admission.job_key,admission.operation_key)=
            (rejected.request_id,rejected.job_key,rejected.operation_key)
        WHERE scope.request_id=p_request AND candidate.username IS NOT NULL
          AND paid.paid_at>=timestamptz '2026-12-02 23:34:00+09' AND paid.paid_at<timestamptz '2026-12-02 23:34:01+09'
          AND paid.plan_id='basic' AND paid.actual_amount_krw=3900
          AND (rejected.logical_provider,rejected.actor_id,rejected.credential_slot,rejected.max_charge_usd)=
              ('apify','apify/instagram-scraper','secondary',0.0027)
          AND rejected.reserved_at>=scope.enrolled_at AND rejected.status='rejected'
          AND rejected.run_id IS NULL AND rejected.run_started_at IS NULL AND rejected.terminalized_at IS NOT NULL
          AND rejected.actual_usage_usd=0 AND rejected.usage_reconciled_at IS NOT NULL
          AND (admission.state,admission.release_reason)=('released','prestart_rejected')
          AND (SELECT sum(topology.item_count) FROM public.analysis_v2_dag_batch_topology topology
               WHERE topology.request_id=p_request AND topology.topology_kind='profile')=64
          AND (SELECT count(DISTINCT lower(outcome.username))
               FROM public.analysis_v2_profile_fetch_outcomes outcome
               JOIN public.analysis_v2_profile_fetch_batches batch
                 ON (batch.request_id,batch.job_key)=(outcome.request_id,outcome.job_key)
               WHERE outcome.request_id=p_request AND outcome.job_key LIKE 'track:profiles:batch:%'
                 AND outcome.status='success' AND outcome.profile_snapshot IS NOT NULL
                 AND outcome.username=ANY(batch.requested_usernames))=63
          AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_outcomes outcome
              WHERE outcome.request_id=p_request AND outcome.job_key LIKE 'track:profiles:batch:%'
                AND outcome.status='success' AND outcome.username=candidate.username)
    );
$$;
REVOKE ALL ON FUNCTION public.earlybird_basic_old_profile_build_rejected(uuid)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$|| CASE WHEN p_job_key='track:profiles:batch:2' AND EXISTS (
            SELECT FROM public.earlybird_basic_final_profile_repairs scope$old$,
         $new$|| CASE WHEN p_job_key='track:profiles:batch:2' AND EXISTS (
            SELECT FROM public.analysis_pipeline_jobs job
            WHERE job.request_id=p_request_id AND job.job_key=p_job_key AND job.input_hash=p_job_input_hash
              AND job.dispatch_generation>=3
        ) AND public.earlybird_basic_old_profile_build_rejected(p_request_id)
            THEN '{"paidBasicProfileBuildRecovery":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN p_job_key='track:profiles:batch:2' AND EXISTS (
            SELECT FROM public.earlybird_basic_final_profile_repairs scope$new$),
        ('public.earlybird_basic_final_profile_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$'profile-repair-v1','apify/instagram-scraper','0.0.692',candidate.username]) key$old$,
         $new$'profile-repair-v1','apify/instagram-scraper',
            CASE WHEN j.dispatch_generation>=3 THEN '0.0.888' ELSE '0.0.692' END,candidate.username]) key$new$),
        ('public.earlybird_basic_final_profile_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid'$old$,
         $new$j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid'
          AND (j.dispatch_generation=2 OR public.earlybird_basic_old_profile_build_rejected(p_request))$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_BUILD_RECOVERY_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
