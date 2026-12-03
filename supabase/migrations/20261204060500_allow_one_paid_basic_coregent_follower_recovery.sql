BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_paid_basic_coregent_followers_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
        JOIN public.analysis_requests request ON (request.id,request.user_id)=(paid.result_request_id,paid.user_id)
        JOIN public.earlybird_paid_checkpoint_recovery_enrollments e ON e.order_id=paid.id
        JOIN public.earlybird_relationship_evidence_recoveries scope
            ON (scope.order_id,scope.source_request_id,scope.queued_at)=(e.order_id,e.source_request_id,e.queued_at)
        JOIN public.analysis_preflights preflight ON preflight.id=request.preflight_id
            AND preflight.consumed_request_id=request.id AND preflight.user_id=paid.user_id
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'following',263,'basic',NULL) following_key
        JOIN public.analysis_v2_relationship_sides following ON
            (following.request_id,following.job_key,following.side,following.provider_operation_key,following.input_hash)
            =(request.id,'track:relationships:collect','following',following_key.operation_key,following_key.input_hash)
        JOIN public.analysis_v2_provider_runs following_run ON
            (following_run.request_id,following_run.job_key,following_run.operation_key,following_run.run_id)
            =(e.source_request_id,following.job_key,following.provider_operation_key,following.provider_run_id)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'followers',363,'basic','relationship-paid-follower-standalone-v1') nologin_key
        JOIN public.analysis_v2_provider_runs nologin ON
            (nologin.request_id,nologin.job_key,nologin.operation_key,nologin.input_hash)
            =(request.id,'track:relationships:collect',nologin_key.operation_key,nologin_key.input_hash)
        WHERE request.id=p_request
          AND paid.paid_at>=timestamptz '2026-12-03 00:43:42+09'
          AND paid.paid_at<timestamptz '2026-12-03 00:43:43+09'
          AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
              =('basic',3900,363,263)
          AND paid.status='analysis_in_progress' AND paid.concierge_apify_credential_slot='secondary'
          AND request.idempotency_key='earlybird:'||paid.id::text||'.r1'
          AND request.pipeline_version='v2' AND request.plan_access_mode_snapshot='production'
          AND request.selected_plan_id_snapshot='basic' AND paid.preflight_id=request.preflight_id
          AND preflight.status='consumed' AND preflight.admission_status='ready'
          AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(363,263)
          AND scope.follower_completion AND NOT scope.following_completion
          AND public.earlybird_relationship_evidence_recovery_ready(paid.id,e.source_request_id)
          AND (following.source_status,following.provider,following.provider_credential_slot,
              following.declared_count,following.collected_count)=('collected','apify','secondary',263,261)
          AND following.coverage_bps>=9900 AND following.completed_at IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows row_data
              WHERE (row_data.request_id,row_data.job_key,row_data.side)
                    =(request.id,following.job_key,following.side))=261
          AND (following_run.actor_id,following_run.status,following_run.logical_provider,following_run.credential_slot)
              =('scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded','apify','secondary')
          AND following_run.actual_usage_usd IS NOT NULL AND following_run.usage_reconciled_at IS NOT NULL
          AND (nologin.actor_id,nologin.status,nologin.logical_provider,nologin.credential_slot,nologin.max_charge_usd)
              =('nologin/instagram-followers-scraper','succeeded','apify','secondary',0.47490)
          AND nologin.run_id IS NOT NULL AND nologin.terminalized_at IS NOT NULL
          AND nologin.actual_usage_usd IS NOT NULL AND nologin.usage_reconciled_at IS NOT NULL
          AND (SELECT count(*) FROM (VALUES
                  (NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
                  ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper')
              ) expected(variant,actor)
              CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                  lower(paid.target_instagram_id),'followers',363,'basic',expected.variant) follower_key
              JOIN public.analysis_v2_recovery_provider_run_adoptions a ON
                  (a.request_id,a.job_key,a.operation_key,a.destination_input_hash,a.source_request_id)
                  =(request.id,'track:relationships:collect',follower_key.operation_key,follower_key.input_hash,e.source_request_id)
              JOIN public.analysis_v2_provider_runs r ON (r.request_id,r.job_key,r.operation_key,r.run_id)
                  =(a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id)
              WHERE (r.status,r.logical_provider,r.actor_id,r.credential_slot)
                    =('succeeded','apify',expected.actor,'secondary')
                AND r.terminalized_at IS NOT NULL AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL
          )=2
          AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j
              JOIN public.analysis_v2_target_evidence_manifests m ON (m.request_id,m.job_key)=(j.request_id,j.job_key)
              WHERE (j.request_id,j.job_key,j.status)=(request.id,'track:target-evidence:collect','completed')
                AND m.frozen_at IS NOT NULL)
    );
$$;

CREATE FUNCTION public.earlybird_paid_basic_coregent_followers_allows_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql VOLATILE SET search_path = '' AS $$
    SELECT p_job='track:relationships:collect'
       AND (p_provider,p_actor,p_slot,p_usd)=('apify','coregent/instagram-followers-following-scraper','secondary',0.55375)
       AND public.earlybird_paid_basic_coregent_followers_ready(p_request)
       AND EXISTS (
           SELECT FROM public.earlybird_orders paid
           JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
           JOIN public.analysis_requests r ON r.id=paid.result_request_id
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.lease_token)=(r.id,p_job,p_claim)
           CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
               lower(paid.target_instagram_id),'followers',363,'basic','relationship-coregent-followers-v1') binding
           WHERE r.id=p_request AND r.status='processing'
             AND f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
             AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
             AND j.dispatch_generation>=2 AND j.lease_expires_at>clock_timestamp()
             AND (p_key,p_hash)=(binding.operation_key,binding.input_hash)
       );
$$;
REVOKE ALL ON FUNCTION public.earlybird_paid_basic_coregent_followers_ready(uuid),
    public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END$old$,
         $new$THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coregent_followers_ready(p_request_id)
          THEN '{"paidBasicCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$DECLARE v_coupon_source UUID;$old$,
         $new$DECLARE v_coupon_source UUID;
DECLARE v_coregent_follower_allowed BOOLEAN := FALSE;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
         $new$    IF p_actor_id='coregent/instagram-followers-following-scraper'
       AND p_operation_key LIKE 'relationship-followers:%' THEN
        v_coregent_follower_allowed := coalesce(public.earlybird_paid_basic_coregent_followers_allows_charge(
            p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
            p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd),false);
        IF NOT v_coregent_follower_allowed
        THEN RAISE EXCEPTION 'PAID_COREGENT_FOLLOWERS_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;
    END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$              AND NOT public.earlybird_paid_basic_follower_pair_allows_charge(
                  p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
                  p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
              AND NOT EXISTS ($old$,
         $new$              AND NOT public.earlybird_paid_basic_follower_pair_allows_charge(
                  p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
                  p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
              AND NOT v_coregent_follower_allowed
              AND NOT EXISTS ($new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_COREGENT_FOLLOWERS_RECOVERY_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
