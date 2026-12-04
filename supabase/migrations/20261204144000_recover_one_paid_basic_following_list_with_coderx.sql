BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_paid_basic_coderx_following_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(o.result_request_id,o.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
      AND o.paid_at>=timestamptz '2026-12-02 17:00:53+09'
      AND o.paid_at<timestamptz '2026-12-02 17:00:54+09'
      AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,331,358);
$$;

CREATE FUNCTION public.earlybird_paid_basic_coderx_following_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.users u ON (u.id,u.lifecycle)=(o.user_id,'active')
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
        JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
        JOIN public.analysis_requests req ON req.id=o.result_request_id
        JOIN public.analysis_preflights p ON (p.id,p.user_id,p.consumed_request_id)=(req.preflight_id,o.user_id,req.id)
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status)
            =(req.id,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_target_evidence_manifests m ON (m.request_id,m.job_key)=(j.request_id,j.job_key)
        JOIN public.analysis_v2_profile_fetch_outcomes target ON (target.request_id,target.job_key,target.status,target.source)
            =(req.id,j.job_key,'success','apify')
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(o.target_instagram_id),'followers',331,'basic',NULL) follower_key
        JOIN public.analysis_v2_relationship_sides followers ON
            (followers.request_id,followers.job_key,followers.side,followers.provider_operation_key,followers.input_hash)
            =(req.id,'track:relationships:collect','followers',follower_key.operation_key,follower_key.input_hash)
        JOIN public.analysis_v2_provider_runs followed ON
            (followed.request_id,followed.job_key,followed.operation_key,followed.input_hash,followed.run_id)
            =(scope.source_request_id,followers.job_key,followers.provider_operation_key,followers.input_hash,followers.provider_run_id)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(o.target_instagram_id),'following',358,'basic','relationship-coregent-following-v1') coregent_key
        JOIN public.analysis_v2_provider_runs coregent ON
            (coregent.request_id,coregent.job_key,coregent.operation_key,coregent.input_hash)
            =(req.id,followers.job_key,coregent_key.operation_key,coregent_key.input_hash)
        WHERE o.id=public.earlybird_paid_basic_coderx_following_order(p_request)
          AND scope.following_completion AND NOT scope.follower_completion
          AND public.earlybird_relationship_evidence_recovery_ready(o.id,scope.source_request_id)
          AND o.status='analysis_in_progress' AND o.concierge_apify_credential_slot='secondary'
          AND (req.pipeline_version,req.plan_access_mode_snapshot,req.selected_plan_id_snapshot)=('v2','production','basic')
          AND (p.status,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              =('consumed','ready',331,358)
          AND lower(m.target_username)=lower(o.target_instagram_id) AND m.frozen_at IS NOT NULL
          AND lower(target.profile_snapshot->>'username')=lower(o.target_instagram_id)
          AND (target.profile_snapshot->'followersCount',target.profile_snapshot->'followingCount',target.profile_snapshot->'isPrivate')
              =('331'::jsonb,'358'::jsonb,'false'::jsonb)
          AND (followers.source_status,followers.provider,followers.provider_credential_slot,
              followers.declared_count,followers.collected_count)=('collected','apify','secondary',331,329)
          AND followers.coverage_bps>=9900 AND followers.completed_at IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows x
              WHERE (x.request_id,x.job_key,x.side)=(req.id,followers.job_key,'followers'))=329
          AND (followed.actor_id,followed.logical_provider,followed.credential_slot,followed.status,followed.actual_usage_usd)
              =('scraping_solutions/instagram-scraper-followers-following-no-cookies','apify','secondary','succeeded',0.23030)
          AND followed.terminalized_at IS NOT NULL AND followed.usage_reconciled_at IS NOT NULL
          AND (coregent.actor_id,coregent.logical_provider,coregent.credential_slot,coregent.status,
               coregent.max_charge_usd,coregent.actual_usage_usd)
              =('coregent/instagram-followers-following-scraper','apify','secondary','succeeded',0.54750,0.24700)
          AND coregent.run_id IS NOT NULL AND coregent.terminalized_at IS NOT NULL AND coregent.usage_reconciled_at IS NOT NULL
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_paid_basic_coderx_following_order(uuid),
    public.earlybird_paid_basic_coderx_following_ready(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    context constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context,$old$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_exhausted_basic_follower_pair_order(p_request_id) IS NOT NULL$old$,
          $new$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidBasicCoderXFollowing',
                CASE WHEN public.earlybird_paid_basic_coderx_following_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_exhausted_basic_follower_pair_order(p_request_id) IS NOT NULL$new$),
        (reserve,$old$DECLARE v_exhausted_follower_pair_replay BOOLEAN := FALSE;$old$,
          $new$DECLARE v_exhausted_follower_pair_replay BOOLEAN := FALSE;
DECLARE v_coderx_following BOOLEAN := FALSE;$new$),
        (reserve,$old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
          $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL THEN
        SELECT EXISTS (
            SELECT FROM public.earlybird_orders o
            JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request_id)
            JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.lease_token)
                =(p_request_id,p_job_key,p_claim_token)
            CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                lower(o.target_instagram_id),'following',358,'basic','relationship-paid-coderx-following-v1') binding
            WHERE o.id=public.earlybird_paid_basic_coderx_following_order(p_request_id)
              AND public.earlybird_paid_basic_coderx_following_ready(p_request_id)
              AND p_job_key='track:relationships:collect' AND v_request.status='processing'
              AND (p_operation_key,p_input_hash)=(binding.operation_key,binding.input_hash)
              AND (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
                  =('apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.46740)
              AND f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
              AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
              AND j.dispatch_generation>=2 AND j.lease_expires_at>clock_timestamp()
        ) INTO v_coderx_following;
        IF NOT v_coderx_following THEN RAISE EXCEPTION 'PAID_BASIC_CODERX_FOLLOWING_RESERVATION_FORBIDDEN'; END IF;
    END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$),
        (reserve,$old$OR (p_job_key = 'track:relationships:collect' AND NOT EXISTS (
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    paid.target_instagram_id,'following',paid.target_following_count,paid.plan_id,
                    'relationship-coregent-following-v1') binding$old$,
          $new$OR (p_job_key = 'track:relationships:collect' AND NOT v_coderx_following AND NOT EXISTS (
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    paid.target_instagram_id,'following',paid.target_following_count,paid.plan_id,
                    'relationship-coregent-following-v1') binding$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_CODERX_FOLLOWING_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
