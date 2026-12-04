BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- Only the exact scrubbed source with independently verified, retained receipts.
CREATE FUNCTION public.earlybird_basic_coregent_dual_source_proven(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_relationship_evidence_recoveries scope
        JOIN public.earlybird_orders o ON o.id=scope.order_id
        JOIN public.users buyer ON (buyer.id,buyer.lifecycle)=(o.user_id,'active')
        JOIN public.analysis_requests r ON (r.id,r.user_id)=(scope.source_request_id,o.user_id)
        JOIN public.analysis_preflights p ON (p.id,p.user_id,p.consumed_request_id)=(r.preflight_id,o.user_id,r.id)
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status)
            =(r.id,'track:relationships:collect','failed')
        JOIN public.analysis_pipeline_jobs t ON (t.request_id,t.job_key,t.status)
            =(r.id,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_failure_receipts b ON
            (b.request_id,b.failed_job_key,b.failed_job_input_hash,b.error_code)
              =(r.id,j.job_key,j.input_hash,'SCRAPING_INCOMPLETE_ERROR')
        JOIN public.analysis_v2_provider_cleanup_intents cleanup ON
            (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
              =(b.request_id,b.failed_job_key,b.failed_job_input_hash,b.failed_claim_token,b.error_code)
        WHERE (scope.order_id,scope.source_request_id)=(p_order,p_source)
          AND NOT scope.following_completion AND NOT scope.follower_completion
          AND o.paid_at>=timestamptz '2026-12-02 17:46:48+09' AND o.paid_at<timestamptz '2026-12-02 17:46:49+09'
          AND (o.plan_id,o.actual_amount_krw,o.expected_amount_krw,o.concierge_apify_credential_slot,
               o.target_followers_count,o.target_following_count)=('basic',3900,3900,'secondary',113,295)
          AND o.seller_reference_confirmed_at IS NOT NULL AND o.payment_id IS NOT NULL
          AND o.actual_groble_product_id=o.expected_groble_product_id
          AND (o.exclusion_decision,o.status) IN (('exclude','analysis_in_progress'),('exclude','paid'))
          AND o.excluded_instagram_id IS NOT NULL
          AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot,r.status,r.error_message)
              =('v2','production','basic','failed','SCRAPING_INCOMPLETE_ERROR')
          AND r.idempotency_key='earlybird:'||o.id::text
          AND r.target_instagram_id='retained.'||substr(replace(r.id::text,'-',''),1,20)
          AND r.excluded_instagram_id IS NULL AND r.processing_lease_token IS NULL AND r.processing_lease_expires_at IS NULL
          AND (p.status,p.admission_status,p.admission_selected_plan_id)=('consumed','ready','basic')
          AND (p.admission_target_followers_count,p.admission_target_following_count)=(113,295)
          AND p.pii_scrubbed_at IS NOT NULL AND p.target_input_hash IS NULL
          AND (j.dispatch_generation,j.attempt_count,j.dispatch_state,j.last_error_code)
              =(1,3,'delivered','SCRAPING_INCOMPLETE_ERROR')
          AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
          AND b.created_at>=timestamptz '2026-12-02 18:42:50+09' AND b.created_at<timestamptz '2026-12-02 18:42:51+09'
          AND cleanup.completed_at IS NOT NULL
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id=r.id::text)
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=r.id)=7
          AND 7=(SELECT count(DISTINCT expected.witness)
              FROM public.analysis_v2_provider_runs d
              JOIN (VALUES
                  ('track:relationships:collect','7b868615466df4ef6f2287a34f7a60ee9a4cc5995d63b25e6cd9fca311ad9f44'),
                  ('track:relationships:collect','133cbe885aec0c6074177934e72287e3d0810409c4ad4e577d7b52e63c71bf4e'),
                  ('track:relationships:collect','6e59f80c0f1708a7c9a6a3b0eb2df34382c137d25e9c959285421dff8a5499ca'),
                  ('track:relationships:collect','c929706831919942c855eae0218f2ec2f8e21c80814eb1e5eb026552cfd2a832'),
                  ('track:target-evidence:collect','72290388fd98c550e31fe6c62067e0d87910a2071cdcc8270f525578a90ca9d0'),
                  ('track:target-evidence:collect','142639b744aaf01644a43a957a9a39df6e90c3d9f8b5f8a40779f63dafddb45d'),
                  ('track:target-evidence:collect','73afb690a5f01ef978d0b4a8e1896606884cd09a0c88ad1ede66abd37842bcd0')
              ) expected(job_key,witness) ON d.job_key=expected.job_key
                AND expected.witness=encode(sha256(convert_to(jsonb_build_array(
                    d.operation_key,d.input_hash,d.actor_id,d.logical_provider,d.credential_slot,d.run_id,
                    d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex')
              WHERE d.request_id=r.id AND d.logical_provider='apify' AND d.credential_slot='secondary'
                AND d.status='succeeded' AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL
                AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL)
    );
$$;

-- Scope identity remains known even when evidence is unavailable so a failure
-- cannot enter the ordinary collection path or reserve a replacement run.
CREATE FUNCTION public.earlybird_basic_coregent_dual_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(o.result_request_id,o.user_id)
    JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
      AND o.paid_at>=timestamptz '2026-12-02 17:46:48+09' AND o.paid_at<timestamptz '2026-12-02 17:46:49+09'
      AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,113,295);
$$;

CREATE FUNCTION public.earlybird_basic_coregent_dual_state(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE
        WHEN NOT public.earlybird_basic_coregent_dual_source_proven(o.id,scope.source_request_id)
          OR (r.target_instagram_id,r.excluded_instagram_id,r.exclusion_decision_snapshot)
              IS DISTINCT FROM (o.target_instagram_id,o.excluded_instagram_id,o.exclusion_decision)
          OR r.status <> 'processing' OR o.status <> 'analysis_in_progress' OR f.status <> 'analysis_in_progress'
          OR f.capacity_acquired_at IS NULL OR f.request_id IS DISTINCT FROM r.id
          OR (p.user_id,p.consumed_request_id,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              IS DISTINCT FROM (o.user_id,r.id,'ready',113,295)
        THEN 'blocked'
        WHEN NOT EXISTS (
            SELECT FROM public.analysis_pipeline_jobs j
            JOIN public.analysis_v2_target_evidence_manifests manifest ON
                (manifest.request_id,manifest.job_key)=(j.request_id,j.job_key)
            JOIN public.analysis_v2_profile_fetch_outcomes target ON
                (target.request_id,target.job_key,target.status,target.source)=(j.request_id,j.job_key,'success','apify')
            WHERE (j.request_id,j.job_key,j.status)=(p_request,'track:target-evidence:collect','completed')
              AND manifest.frozen_at IS NOT NULL
              AND (manifest.target_username,manifest.excluded_username)=(o.target_instagram_id,o.excluded_instagram_id)
              AND lower(target.profile_snapshot->>'username')=o.target_instagram_id
              AND (target.profile_snapshot->'followersCount',target.profile_snapshot->'followingCount',target.profile_snapshot->'isPrivate')
                  =('113'::jsonb,'295'::jsonb,'false'::jsonb)
              AND 3=(SELECT count(DISTINCT split_part(d.operation_key,':',1))
                  FROM public.analysis_v2_recovery_provider_run_adoptions a
                  JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.run_id)
                      =(a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id)
                  WHERE (a.request_id,a.job_key,a.source_request_id,a.source_job_key)
                      =(p_request,j.job_key,scope.source_request_id,j.job_key)
                    AND split_part(d.operation_key,':',1) IN ('target-profile','target-likers','target-comments'))
        ) THEN 'waiting_target'
        ELSE 'ready' END
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id=o.result_request_id
    JOIN public.earlybird_fulfillments f ON f.order_id=o.id
    JOIN public.analysis_preflights p ON p.id=o.preflight_id
    JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
    WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request);
$$;

CREATE FUNCTION public.earlybird_basic_coregent_dual_bindings(p_request uuid)
RETURNS TABLE(side text, declared integer, minimum integer, charge_cap numeric,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT spec.*, binding.operation_key,binding.input_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES ('followers',113,112,0.24125),('following',295,293,0.46875))
        spec(side,declared,minimum,charge_cap)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,spec.side,spec.declared,'basic','relationship-coregent-'||spec.side||'-v1') binding
    WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request);
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_coregent_dual_source_proven(uuid,uuid),
    public.earlybird_basic_coregent_dual_order(uuid),public.earlybird_basic_coregent_dual_state(uuid),
    public.earlybird_basic_coregent_dual_bindings(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    context constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    adoption constant text:='public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)';
    freeze_signature constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_checkpoint_recovery_proven(uuid,uuid)',
         $old$SELECT public.earlybird_vertex_daily_incident_source_v1($1,$2)$old$,
         $new$SELECT public.earlybird_basic_coregent_dual_source_proven($1,$2)
        OR public.earlybird_vertex_daily_incident_source_v1($1,$2)$new$),
        (context,$old$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL$old$,
         $new$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidBasicCoregentDual',
                coalesce(public.earlybird_basic_coregent_dual_state(p_request_id),'blocked'))
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL$new$),
        (adoption,$old$    -- Target-profile operation hashes include the request-specific job input.$old$,
         $new$    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL
       AND (p_job_key='track:relationships:collect' OR
            (p_job_key='track:target-evidence:collect'
             AND split_part(p_operation_key,':',1) NOT IN ('target-profile','target-likers','target-comments')))
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;

    -- Target-profile operation hashes include the request-specific job input.$new$),
        (reserve,$old$DECLARE v_coregent_follower_allowed BOOLEAN := FALSE;$old$,
         $new$DECLARE v_coregent_follower_allowed BOOLEAN := FALSE;
DECLARE v_basic_coregent_dual_allowed BOOLEAN := FALSE;$new$),
        (reserve,$old$    IF p_actor_id='coregent/instagram-followers-following-scraper'
       AND p_operation_key LIKE 'relationship-followers:%' THEN
        v_coregent_follower_allowed := coalesce($old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN
        SELECT EXISTS (
            SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request_id) binding
            JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.lease_token)
                =(p_request_id,p_job_key,p_claim_token)
            WHERE public.earlybird_basic_coregent_dual_state(p_request_id)='ready'
              AND p_job_key='track:relationships:collect'
              AND (p_operation_key,p_input_hash,p_max_charge_usd)
                  =(binding.operation_key,binding.input_hash,binding.charge_cap)
              AND (p_logical_provider,p_actor_id,p_credential_slot)
                  =('apify','coregent/instagram-followers-following-scraper','secondary')
              AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
              AND j.dispatch_generation>=1 AND j.lease_expires_at>clock_timestamp()
        ) INTO v_basic_coregent_dual_allowed;
        IF NOT v_basic_coregent_dual_allowed
        THEN RAISE EXCEPTION 'PAID_BASIC_COREGENT_DUAL_RESERVATION_FORBIDDEN'; END IF;
    END IF;
    IF p_actor_id='coregent/instagram-followers-following-scraper'
       AND p_operation_key LIKE 'relationship-followers:%' THEN
        v_coregent_follower_allowed := v_basic_coregent_dual_allowed OR coalesce($new$),
        (freeze_signature,$old$    v_excluded_username := v_request.excluded_instagram_id;$old$,
         $new$    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND (
        public.earlybird_basic_coregent_dual_state(p_request_id) IS DISTINCT FROM 'ready'
        OR 2<>(
            SELECT count(*) FROM public.earlybird_basic_coregent_dual_bindings(p_request_id) binding
            JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash)
                =(p_request_id,p_job_key,binding.side,binding.operation_key,binding.input_hash)
            JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.input_hash,d.run_id)
                =(s.request_id,s.job_key,s.provider_operation_key,s.input_hash,s.provider_run_id)
            WHERE s.declared_count=binding.declared AND s.collected_count>=binding.minimum
              AND s.source_status='collected' AND s.completed_at IS NOT NULL
              AND (d.logical_provider,d.actor_id,d.credential_slot,d.status,d.max_charge_usd)
                  =('apify','coregent/instagram-followers-following-scraper','secondary','succeeded',binding.charge_cap)
              AND d.actual_usage_usd BETWEEN 0 AND binding.charge_cap AND d.usage_reconciled_at IS NOT NULL
        )
    ) THEN RAISE EXCEPTION 'PAID_BASIC_COREGENT_DUAL_NOT_VERIFIED'; END IF;
    v_excluded_username := v_request.excluded_instagram_id;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_COREGENT_DUAL_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
