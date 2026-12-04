BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_standard_1053_coderx_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
        JOIN public.analysis_pipeline_jobs j
          ON (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
        WHERE (scope.admitted_followers,scope.declared_following,scope.stored_following)=(694,318,315)
          AND j.dispatch_generation>=3
    );
$$;

CREATE FUNCTION public.earlybird_standard_1053_coderx_binding(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT binding.operation_key,binding.input_hash
    FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
    JOIN public.earlybird_orders o ON o.id=scope.order_id
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,'followers',694,'standard','relationship-paid-standard-1053-coderx-followers-v1'
    ) binding
    WHERE (scope.admitted_followers,scope.declared_following,scope.stored_following)=(694,318,315);
$$;

CREATE FUNCTION public.earlybird_standard_1053_coderx_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_standard_1053_coderx_required(p_request)
       AND public.earlybird_paid_standard_coregent_followers_ready(p_request)
       AND EXISTS (
        SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(scope.order_id,p_request)
        JOIN public.analysis_requests r ON r.id=f.request_id
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
        JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side)=(r.id,j.job_key,'following')
        JOIN public.analysis_v2_target_evidence_manifests target
          ON (target.request_id,target.job_key)=(r.id,'track:target-evidence:collect')
        JOIN public.maintenance_jobs m ON (m.kind,m.state,m.target_key_hash)=(
            'rearm','succeeded',encode(sha256(convert_to('standard_1053_coderx_followers:'||r.id::text,'UTF8')),'hex')
        )
        WHERE f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
          AND r.status='processing' AND r.relationship_coverage_policy='allow_missing_10_v1'
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(3,'paid',2)
          AND m.payload->>'archive_operation'='standard_1053_coderx_followers'
          AND m.payload->>'old_generation'='2'
          AND m.payload->>'old_task_sha256'='1d765e4abcbd8fe3b0e14d1fa2e2a950d5d4bc3edf65ec9aa810343e5a2b1d99'
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
          AND (s.declared_count,s.collected_count,s.result_hash,s.relationship_coverage_policy)=(
              318,315,'3593997124a951bf9089d994883f431aa4da32ba78acc1a61ba6f3a9ccd0df90','allow_missing_10_v1'
          )
          AND public.earlybird_basic_retained_tolerance_membership(p_request,'following')=
              '3ae83d35ca25db524d7ff8b3aba75684caf5aae745be399e376bf9a64f7bb2ff'
          AND target.result_hash='3d4299a2b204ce4bb378e5e0629cf4df5f4ccfa682a940fbd8f9b13376d17fc6'
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e
                      WHERE e.order_id=f.order_id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=f.order_id OR e.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=r.id)
       )
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs d
            WHERE d.request_id=p_request AND d.actor_id<>'coderx/instagram-followers-following-scraper-no-cookies-login')=7
       AND (SELECT encode(sha256(convert_to(string_agg(h.sha,chr(10) ORDER BY h.sha),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                    d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                  FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
                    AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                    AND d.actor_id<>'coderx/instagram-followers-following-scraper-no-cookies-login'
                    AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                    AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) h)
             ='a92bf4843edd380556a4418cdaf9cfe700828b6791759c9b17acdeb21122bd04'
       AND NOT EXISTS (
           SELECT FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
             AND d.actor_id='coderx/instagram-followers-following-scraper-no-cookies-login'
             AND NOT EXISTS (
                 SELECT FROM public.earlybird_standard_1053_coderx_binding(p_request) key
                 WHERE (d.job_key,d.operation_key,d.input_hash,d.logical_provider,d.credential_slot,d.max_charge_usd)
                       =('track:relationships:collect',key.operation_key,key.input_hash,'apify','secondary',0.90420)
             )
       );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_1053_coderx_required(uuid),
    public.earlybird_standard_1053_coderx_binding(uuid),public.earlybird_standard_1053_coderx_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
    context_call constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    freeze_call constant text := 'public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context_call,
         $old$        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_standard_coregent_followers_ready(p_request_id)$old$,
         $new$        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_1053_coderx_required(p_request_id)
            THEN jsonb_build_object('paidStandard1053CoderXFollowers',
                CASE WHEN public.earlybird_standard_1053_coderx_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND NOT public.earlybird_standard_1053_coderx_required(p_request_id)
            AND public.earlybird_paid_standard_coregent_followers_ready(p_request_id)$new$),
        (reserve_call,
         $old$    IF p_job_key='track:relationships:collect' AND v_request.selected_plan_id_snapshot IN ('standard','plus')
       AND NOT v_coregent_follower_allowed
       AND EXISTS (SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request_id)) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_1053_coderx_required(p_request_id) THEN
        IF p_job_key IS DISTINCT FROM 'track:relationships:collect'
           OR NOT public.earlybird_standard_1053_coderx_ready(p_request_id)
           OR (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) IS DISTINCT FROM
               ('apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.90420)
           OR NOT EXISTS (
               SELECT FROM public.earlybird_standard_1053_coderx_binding(p_request_id) key
               JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.lease_token)
                   =(p_request_id,p_job_key,p_claim_token)
               WHERE (key.operation_key,key.input_hash)=(p_operation_key,p_input_hash)
                 AND (j.status,j.claim_workload_role,j.claim_contract_version,j.dispatch_generation)
                     =('processing','paid',2,3) AND j.lease_expires_at>clock_timestamp()
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_1053_CODERX_RESERVATION_FORBIDDEN'; END IF;
    ELSIF p_job_key='track:relationships:collect' AND v_request.selected_plan_id_snapshot IN ('standard','plus')
       AND NOT v_coregent_follower_allowed
       AND EXISTS (SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request_id)) THEN$new$),
        (freeze_call,
         $old$    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy$old$,
         $new$    IF public.earlybird_standard_1053_coderx_required(p_request_id) THEN
        IF NOT public.earlybird_standard_1053_coderx_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR NOT EXISTS (
               SELECT FROM public.earlybird_standard_1053_coderx_binding(p_request_id) key
               JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.input_hash,d.run_id)
                   =(p_request_id,p_job_key,key.operation_key,key.input_hash,v_followers.provider_run_id)
               WHERE (v_followers.provider_operation_key,v_followers.input_hash,v_followers.job_claim_token)
                    =(key.operation_key,key.input_hash,p_claim_token)
                 AND (v_followers.declared_count,v_followers.source_status,v_followers.provider,v_followers.provider_credential_slot)
                    =(694,'collected','apify','secondary')
                 AND v_followers.collected_count BETWEEN 684 AND 694 AND v_followers.completed_at IS NOT NULL
                 AND (d.status,d.logical_provider,d.actor_id,d.credential_slot,d.max_charge_usd)
                     =('succeeded','apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.90420)
                 AND d.actual_usage_usd BETWEEN 0 AND d.max_charge_usd AND d.usage_reconciled_at IS NOT NULL
                 AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_1053_CODERX_PAIR_NOT_VERIFIED'; END IF;
    END IF;

    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_1053_CODERX_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
