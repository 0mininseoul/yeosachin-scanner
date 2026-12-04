BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_1920_following_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(o.result_request_id,o.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||o.id::text||'.r2'
      AND encode(sha256(convert_to(r.id::text,'UTF8')),'hex')
          ='344f4c045d50da5e80ded5d548a1851ac2bd8784a7ef0044da7ebb1f86b31eea'
      AND o.paid_at>=timestamptz '2026-12-02 19:20:50+09'
      AND o.paid_at<timestamptz '2026-12-02 19:20:51+09'
      AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.target_followers_count,o.target_following_count)
          =('basic',3900,3900,267,267);
$$;

CREATE FUNCTION public.earlybird_basic_1920_following_retained(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
        JOIN public.analysis_requests r ON r.id=o.result_request_id
        JOIN public.analysis_preflights p ON (p.id,p.user_id,p.consumed_request_id)=(r.preflight_id,o.user_id,r.id)
        JOIN public.analysis_pipeline_jobs source_job
          ON (source_job.request_id,source_job.job_key)=(scope.source_request_id,'track:target-evidence:collect')
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'target-profile',ARRAY['target-profile-fresh-v1',source_job.input_hash,o.target_instagram_id]) target_key
        JOIN public.analysis_v2_provider_runs source_target
          ON (source_target.request_id,source_target.job_key,source_target.operation_key,source_target.input_hash)
             =(source_job.request_id,source_job.job_key,target_key.operation_key,target_key.input_hash)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
             o.target_instagram_id,'followers',267,'basic',NULL) follower_key
        JOIN public.analysis_v2_relationship_sides followers ON
            (followers.request_id,followers.job_key,followers.side,followers.provider_operation_key,followers.input_hash)
            =(r.id,'track:relationships:collect','followers',follower_key.operation_key,follower_key.input_hash)
        JOIN public.analysis_v2_provider_runs source_followers ON
            (source_followers.request_id,source_followers.job_key,source_followers.operation_key,source_followers.input_hash,
             source_followers.run_id)
            =(scope.source_request_id,followers.job_key,followers.provider_operation_key,followers.input_hash,followers.provider_run_id)
        WHERE o.id=public.earlybird_basic_1920_following_order(p_request)
          AND scope.following_completion AND NOT scope.follower_completion
          AND encode(sha256(convert_to(scope.source_request_id::text,'UTF8')),'hex')
              ='537144b1c35d5a3240f171caecac18122e8cf66975bb7d46103db5da49ca9f8c'
          AND public.earlybird_relationship_evidence_recovery_ready(o.id,scope.source_request_id)
          AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','basic')
          AND (p.status,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              =('consumed','ready',267,267)
          AND p.pii_scrubbed_at IS NULL AND o.concierge_apify_credential_slot='secondary'
          AND (followers.source_status,followers.provider,followers.provider_credential_slot,
               followers.declared_count,followers.collected_count,followers.coverage_bps)
              =('collected','apify','secondary',267,267,10000)
          AND followers.completed_at IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows x
               WHERE (x.request_id,x.job_key,x.side)=(r.id,followers.job_key,'followers'))=267
          AND (source_followers.actor_id,source_followers.logical_provider,source_followers.credential_slot,
               source_followers.status,source_followers.actual_usage_usd)
              =('scraping_solutions/instagram-scraper-followers-following-no-cookies','apify','secondary','succeeded',0.17355)
          AND encode(sha256(convert_to(source_followers.run_id,'UTF8')),'hex')
              ='d484dd04f80dd10ca99b8db4a734b1605a7e49978928838c0e3d8c309f901649'
          AND source_followers.terminalized_at IS NOT NULL AND source_followers.usage_reconciled_at IS NOT NULL
          AND source_job.status IN ('completed','cancelled')
          AND (source_target.actor_id,source_target.logical_provider,source_target.credential_slot,
               source_target.status,source_target.max_charge_usd,source_target.actual_usage_usd)
              =('apify/instagram-profile-scraper','apify','secondary','succeeded',0.00260,0.00200)
          AND encode(sha256(convert_to(source_target.run_id,'UTF8')),'hex')
              ='737bcf5d29ee5ccde9f7d4389a5ec84bd393b63a46f2555faa9ee3996db8c42f'
          AND source_target.run_started_at IS NOT NULL AND source_target.terminalized_at IS NOT NULL
          AND source_target.usage_reconciled_at IS NOT NULL
    );
$$;

CREATE FUNCTION public.earlybird_basic_1920_following_state(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE
        WHEN NOT public.earlybird_basic_1920_following_retained(p_request)
          OR (o.status,r.status,f.status,f.request_id) IS DISTINCT FROM ('analysis_in_progress','processing','analysis_in_progress',r.id)
          OR f.capacity_acquired_at IS NULL
          OR NOT EXISTS (
              SELECT FROM public.maintenance_jobs m
              JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.dispatch_workload_role,j.dispatch_contract_version)
                =(r.id,'track:relationships:collect','paid',2)
              WHERE (m.kind,m.state)=('rearm','succeeded') AND j.dispatch_generation>=2
                AND m.target_key_hash=encode(sha256(convert_to('basic_1920_coderx_following:'||r.id::text,'UTF8')),'hex')
                AND m.payload->>'archive_operation'='basic_1920_coderx_following'
                AND m.payload->>'old_relationship_task_sha256'='39dca2e11492e35830659258412eb2c1e50b277d295142ac35409cc5798a69ed'
                AND m.payload->>'old_target_task_sha256'='732215aac4e94708b8521ebecf391ea7da1037ef3306d1a5bf8f4b99c6f2b328'
                AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
          ) THEN 'blocked'
        WHEN NOT EXISTS (
              SELECT FROM public.analysis_pipeline_jobs j
              JOIN public.analysis_v2_target_evidence_manifests m USING (request_id,job_key)
              JOIN public.analysis_v2_profile_fetch_outcomes profile USING (request_id,job_key)
              JOIN public.analysis_v2_recovery_provider_run_adoptions a USING (request_id,job_key)
              CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
                  'target-profile',ARRAY['target-profile-fresh-v1',j.input_hash,o.target_instagram_id]) destination
              WHERE (j.request_id,j.job_key,j.status)=(r.id,'track:target-evidence:collect','completed')
                AND m.frozen_at IS NOT NULL AND m.target_username=o.target_instagram_id
                AND (m.comment_source->>'status',m.liker_source->>'status',m.comment_count,m.liker_count,m.interactor_count)
                    =('not_applicable','not_applicable',0,0,0)
                AND (profile.status,profile.source,profile.attempt,profile.ordinal)=('success','apify','fresh_apify',1)
                AND lower(profile.profile_snapshot->>'username')=o.target_instagram_id
                AND (profile.profile_snapshot->'followersCount',profile.profile_snapshot->'followingCount',
                     profile.profile_snapshot->'isPrivate',profile.profile_snapshot->'postsCount')
                    =('267'::jsonb,'267'::jsonb,'false'::jsonb,'0'::jsonb)
                AND (a.operation_key,a.destination_input_hash,a.source_request_id,a.source_job_key)
                    =(destination.operation_key,destination.input_hash,scope.source_request_id,j.job_key)
                AND encode(sha256(convert_to(a.source_run_id,'UTF8')),'hex')
                    ='737bcf5d29ee5ccde9f7d4389a5ec84bd393b63a46f2555faa9ee3996db8c42f'
          ) THEN CASE WHEN EXISTS (
              SELECT FROM public.analysis_pipeline_jobs j
              WHERE (j.request_id,j.job_key)=(r.id,'track:target-evidence:collect')
                AND j.status IN ('pending','processing')
          ) THEN 'waiting_target' ELSE 'blocked' END
        ELSE 'ready' END
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id=o.result_request_id
    JOIN public.earlybird_fulfillments f ON f.order_id=o.id
    JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
    WHERE o.id=public.earlybird_basic_1920_following_order(p_request);
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_1920_following_order(uuid),
    public.earlybird_basic_1920_following_retained(uuid),public.earlybird_basic_1920_following_state(uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    ctx constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (ctx,$old$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL$old$,
          $new$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_1920_following_order(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidBasic1920FollowingRecovery',
                coalesce(public.earlybird_basic_1920_following_state(p_request_id),'blocked'))
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL$new$),
        (reserve,$old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
          $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_1920_following_order(p_request_id) IS NOT NULL THEN
        SELECT EXISTS (
            SELECT FROM public.earlybird_orders o
            JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.lease_token)
                =(p_request_id,p_job_key,p_claim_token)
            CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                o.target_instagram_id,'following',267,'basic','relationship-paid-coderx-following-1920-v1') binding
            WHERE o.id=public.earlybird_basic_1920_following_order(p_request_id)
              AND public.earlybird_basic_1920_following_state(p_request_id)='ready'
              AND p_job_key='track:relationships:collect' AND v_request.status='processing'
              AND (p_operation_key,p_input_hash)=(binding.operation_key,binding.input_hash)
              AND (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
                  =('apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.34910)
              AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
              AND j.dispatch_generation>=2 AND j.lease_expires_at>clock_timestamp()
        ) INTO v_coderx_following;
        IF NOT v_coderx_following THEN RAISE EXCEPTION 'PAID_BASIC_1920_FOLLOWING_RESERVATION_FORBIDDEN'; END IF;
    END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$)
    ) AS patches(signature,old_body,new_body) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.old_body))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1920_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(body,patch.old_body,patch.new_body);
    END LOOP;
END;
$migration$;

COMMIT;
