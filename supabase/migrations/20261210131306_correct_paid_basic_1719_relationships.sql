-- Correct the one delivered Basic report from 2026-12-10 17:19 KST. Two
-- original follower runs agree on all 112 members. With the 145 saved
-- following accounts they give 81 mutuals (39 public, 42 private).
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.paid_basic_1719_shortfall_counts(p_request uuid, p_declared integer, p_collected integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT coalesce((p_declared,p_collected)=(123,112)
        AND encode(sha256(convert_to(p_request::text,'UTF8')),'hex') =
          '6130e58b526fb71bbd3b522598d2a8fb8aee1bf8eed33ee80096898c29b8903a',false);
$$;

CREATE FUNCTION public.paid_basic_1719_shortfall_side(
    p_request uuid, p_side text, p_provider text, p_run text, p_declared integer, p_collected integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT coalesce((p_side,p_provider)=('followers','apify')
        AND encode(sha256(convert_to(p_run,'UTF8')),'hex') =
          '4524c83d27450dfa3fc9304f0327ab668aa6f56acdfb1f4af6344da5f8d00681'
        AND public.paid_basic_1719_shortfall_counts(p_request,p_declared,p_collected),false);
$$;

CREATE FUNCTION public.paid_basic_1719_correction_active(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.paid_basic_1719_shortfall_counts(p_request,123,112)
       AND EXISTS (SELECT FROM public.maintenance_jobs m
           WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
                 encode(sha256(convert_to('paid-basic-1719-correction:v1'||chr(10)||p_request::text,'UTF8')),'hex'))
             AND m.payload->>'operation'='paid_basic_1719_correction'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex'));
$$;

CREATE FUNCTION public.paid_basic_1719_verified_relationships(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (SELECT FROM public.analysis_v2_relationship_sides f
      JOIN public.analysis_v2_relationship_sides g ON (g.request_id,g.job_key,g.side)=(f.request_id,f.job_key,'following')
      WHERE f.request_id=p_request AND f.job_key='track:relationships:collect'
        AND public.paid_basic_1719_shortfall_side(f.request_id,f.side,f.provider,f.provider_run_id,f.declared_count,f.collected_count)
        AND (f.provider_credential_slot,g.provider,g.provider_credential_slot,g.declared_count,g.collected_count)=('secondary','apify','secondary',145,145)
        AND encode(sha256(convert_to(g.provider_run_id,'UTF8')),'hex') = 'a85422f7b257c751c3bc6ea42dd2c2300381bf905f86bcb61b6b7c61e86778e0'
        AND public.earlybird_basic_retained_tolerance_membership(p_request,'followers') =
            '2d3112e89f9347f28775a714e06d23400339726a2beea44521b21b722f4fc1b2'
        AND public.earlybird_basic_retained_tolerance_membership(p_request,'following') =
            '181dfcc7b54d83b6e4d7f8b4d808de6a224aaafe2892faae247579e99c43bbde'
        AND EXISTS (
            SELECT FROM public.analysis_v2_relationship_rows follower
            JOIN public.analysis_v2_relationship_rows following
              ON (following.request_id,following.job_key,following.side,following.username)=
                 (follower.request_id,follower.job_key,'following',follower.username)
            WHERE (follower.request_id,follower.job_key,follower.side)=(p_request,'track:relationships:collect','followers')
            HAVING count(*) FILTER (WHERE NOT following.is_private)=39
               AND count(*) FILTER (WHERE following.is_private)=42
        )
    );
$$;

-- Preserve prior approvals and extend only the relevant existing count predicates.
DO $checks$
DECLARE
    entry record;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        ('analysis_v2_relationship_sides','analysis_v2_relationship_sides_count_check',
         'analysis_v2_relationship_coverage_met(relationship_coverage_policy, (declared_count)::integer, (collected_count)::integer)',
         '(relationship_coverage_policy IS NOT DISTINCT FROM ''allow_missing_10_v1'' AND public.paid_basic_1719_shortfall_side(request_id,side,provider,provider_run_id,declared_count,collected_count))'),
        ('analysis_v2_result_summaries','analysis_v2_result_summary_coverage_check',
         'analysis_v2_relationship_coverage_met(relationship_coverage_policy, (followers_declared)::integer, (followers_collected)::integer)',
         '(relationship_coverage_policy IS NOT DISTINCT FROM ''allow_missing_10_v1'' AND (plan_id,following_declared,following_collected,detected_mutuals,public_mutuals,private_mutuals)=(''basic'',145,145,81,39,42) AND public.paid_basic_1719_shortfall_counts(request_id,followers_declared,followers_collected))')
    ) p(tbl, name, original, exception_sql) LOOP
        SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
        WHERE conrelid = ('public.'||entry.tbl)::regclass AND conname = entry.name;
        IF cardinality(string_to_array(definition,entry.original))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1719_CONSTRAINT_DRIFT %', entry.name;
        END IF;
        EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
            entry.tbl,entry.name,entry.name,replace(definition,entry.original,
                '('||entry.original||' OR '||entry.exception_sql||')'));
    END LOOP;
END;
$checks$;

DO $routines$
DECLARE
    entry record;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$            THEN '{"paidBasic1843FollowingShortfall":true}'::jsonb ELSE '{}'::jsonb END;$old$,
         $new$            THEN '{"paidBasic1843FollowingShortfall":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect' AND public.paid_basic_1719_correction_active(p_request_id)
            THEN '{"paidBasic1719RelationshipCorrection":true}'::jsonb ELSE '{}'::jsonb END;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    THEN RAISE EXCEPTION 'PAID_BASIC_1843_SHORTFALL_NEW_RUN_FORBIDDEN'; END IF;$old$,
         $new$    THEN RAISE EXCEPTION 'PAID_BASIC_1843_SHORTFALL_NEW_RUN_FORBIDDEN'; END IF;
    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.paid_basic_1719_correction_active(p_request_id)
       AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs prior
             WHERE (prior.request_id,prior.job_key,prior.operation_key,prior.input_hash,prior.logical_provider,
                    prior.actor_id,prior.credential_slot,prior.max_charge_usd) =
                   (p_request_id,p_job_key,p_operation_key,p_input_hash,p_logical_provider,
                    p_actor_id,p_credential_slot,p_max_charge_usd)
               AND prior.status='succeeded' AND prior.run_id IS NOT NULL AND prior.usage_reconciled_at IS NOT NULL)
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)$old$,
         $new$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
           AND NOT (v_request.relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1'
               AND public.paid_basic_1719_correction_active(p_request_id)
               AND public.paid_basic_1719_shortfall_side(p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
               AND (p_provider_operation_key,p_input_hash)=(
                  'relationship-followers:8a3409eecb4224c5d8f6b9b4d1eb053df77d47159f1bf22aff9b4a540620ebc8',
                  '4e2e8aea4ea37258155d0c6be9fe72fc05501e229e73e964b0ef773ff5d6b964')
               AND '2d3112e89f9347f28775a714e06d23400339726a2beea44521b21b722f4fc1b2' IS NOT DISTINCT FROM (
                   SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                     ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                   FROM jsonb_array_elements(p_rows) e(value)))$new$),
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$old$,
         $new$                 WHEN p_side.relationship_coverage_policy='allow_missing_10_v1'
                    AND public.paid_basic_1719_correction_active(p_side.request_id)
                    AND public.paid_basic_1719_shortfall_side(p_side.request_id,p_side.side,p_side.provider,
                         p_side.provider_run_id,p_side.declared_count,p_side.collected_count)
                 THEN '{"paidBasic1719FollowerShortfall":true}'::jsonb
                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$new$),
        ('public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)',
         $old$    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy$old$,
         $new$    IF public.paid_basic_1719_correction_active(p_request_id)
       AND NOT public.paid_basic_1719_verified_relationships(p_request_id) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_RELATIONSHIP_POLICY_MISMATCH';
    END IF;
    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
            AND NOT coalesce((v_request.relationship_coverage_policy='allow_missing_10_v1'
                AND public.paid_basic_1719_correction_active(p_request_id)
                AND public.paid_basic_1719_verified_relationships(p_request_id)),false)$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$            THEN '{"coverageWaiver":"one_follower_shortfall"}'::jsonb ELSE '{}'::jsonb END,$old$,
         $new$            THEN '{"coverageWaiver":"one_follower_shortfall"}'::jsonb
            WHEN p_summary.relationship_coverage_policy='allow_missing_10_v1'
               AND (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected,p_summary.detected_mutuals)=('basic',145,145,81)
               AND public.paid_basic_1719_shortfall_counts(p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
               AND public.paid_basic_1719_correction_active(p_summary.request_id)
            THEN '{"coverageWaiver":"approved_follower_shortfall"}'::jsonb ELSE '{}'::jsonb END,$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                         OR (published_summary.relationship_coverage_policy='allow_missing_10_v1'
                             AND (published_summary.plan_id,bundle.following_declared,bundle.following_collected,bundle.mutual_total)=('basic',145,145,81)
                             AND public.paid_basic_1719_shortfall_counts(published_summary.request_id,bundle.followers_declared,bundle.followers_collected)
                             AND public.paid_basic_1719_correction_active(published_summary.request_id))$new$),
        ('public.enqueue_analysis_order_audit_bundle(uuid)',
         $old$        AND v_latest.stage_status->>'costSourceHash' IS DISTINCT FROM v_cost_hash;$old$,
         $new$        AND (v_latest.stage_status->>'costSourceHash' IS DISTINCT FROM v_cost_hash
             OR (v_latest.mutual_total=0 AND public.paid_basic_1719_correction_active(p_request_id)
                AND EXISTS (SELECT FROM public.analysis_v2_result_summaries corrected
                    WHERE corrected.request_id=p_request_id AND corrected.detected_mutuals=81)));$new$),
        ('public.reserve_analysis_v2_job_dispatch_unfenced_20260811(uuid,text,uuid)',
         $old$            dispatch_generation = 1,$old$,
         $new$            dispatch_generation = CASE WHEN public.paid_basic_1719_correction_active(p_request_id) THEN 4 ELSE 1 END,$new$)
    ) p(signature,original,replacement) LOOP
        definition:=pg_get_functiondef(entry.signature::regprocedure);
        IF cardinality(string_to_array(definition,entry.original))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1719_ROUTINE_DRIFT %',entry.signature;
        END IF;
        EXECUTE replace(definition,entry.original,entry.replacement);
    END LOOP;
END;
$routines$;

REVOKE ALL ON FUNCTION public.paid_basic_1719_shortfall_counts(uuid,integer,integer),
    public.paid_basic_1719_shortfall_side(uuid,text,text,text,integer,integer),
    public.paid_basic_1719_correction_active(uuid), public.paid_basic_1719_verified_relationships(uuid)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.paid_basic_1719_shortfall_counts(uuid,integer,integer),
    public.paid_basic_1719_shortfall_side(uuid,text,text,text,integer,integer) TO service_role;

-- The order ID, original report URL, payment receipt and sent email stay bound
-- to the original request. Audit bundles retain the original zero-mutual report
-- metadata. The same request reuses both relationship and target evidence runs.
CREATE FUNCTION public.reopen_paid_basic_1719_correction_v1(p_absent_tasks_sha text)
RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    f public.earlybird_fulfillments%ROWTYPE;
    r public.analysis_requests%ROWTYPE;
    s public.analysis_v2_result_summaries%ROWTYPE;
    p public.analysis_progress_state%ROWTYPE;
    root public.analysis_pipeline_jobs%ROWTYPE;
    max_active integer;
    prior_task_hash text;
    seal text;
    receipt jsonb;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    root_keys constant text[] := ARRAY['track:relationships:collect','track:target-evidence:collect'];
    keep_keys constant text[] := root_keys || 'coordinator:bootstrap'::text;
BEGIN
    IF (p_absent_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN 'blocked'; END IF;
    SELECT cp.max_active INTO STRICT max_active FROM public.paid_analysis_capacity_policy cp WHERE cp.singleton FOR UPDATE NOWAIT;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.paid_at='2026-12-10 17:19:36.244575+09'
      AND encode(sha256(convert_to(o.id::text,'UTF8')),'hex')='3d4754957bdb1da2bfeba7379a0d57a80330e9f728281ae258428f23efdfcc1a'
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_basic_1719_shortfall_counts(paid.result_request_id,123,112) THEN
        RETURN 'blocked';
    END IF;
    seal := encode(sha256(convert_to('paid-basic-1719-correction:v1'||chr(10)||paid.result_request_id::text,'UTF8')),'hex');
    IF public.paid_basic_1719_correction_active(paid.result_request_id) THEN RETURN 'already_reopened'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(paid.id::text,0)) THEN RETURN 'retry'; END IF;
    IF (paid.status,paid.plan_id,paid.actual_amount_krw,paid.expected_amount_krw,paid.exclusion_decision,
        paid.target_followers_count,paid.target_following_count,paid.concierge_apify_credential_slot)
       IS DISTINCT FROM ('completed','basic',3900,3900,'skip',123,145,'secondary')
       OR paid.seller_reference_confirmed_at IS NULL OR paid.payment_id IS NULL OR paid.excluded_instagram_id IS NOT NULL
       OR paid.actual_groble_product_id IS DISTINCT FROM paid.expected_groble_product_id
       OR paid.operator_paid_checkout_pilot
       OR NOT EXISTS (SELECT FROM public.earlybird_webhook_events e
          WHERE (e.order_id,e.payment_id,e.event_type,e.disposition,e.amount_krw)
                =(paid.id,paid.payment_id,'payment.completed','accepted',3900))
       OR NOT EXISTS (SELECT FROM public.users u
          WHERE (u.id,u.lifecycle,u.account_class,u.traffic_class)=(paid.user_id,'active','production','external'))
    THEN RETURN 'blocked'; END IF;
    SELECT v.* INTO f FROM public.earlybird_fulfillments v
    WHERE (v.order_id,v.request_id,v.status)=(paid.id,paid.result_request_id,'completed')
      AND v.completed_at IS NOT NULL AND v.lease_token IS NULL AND v.lease_expires_at IS NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF public.paid_analysis_capacity_has_room_v1(paid.id,coalesce(f.capacity_queued_at,paid.paid_at),max_active) IS NOT TRUE
    THEN RETURN 'waiting'; END IF;
    SELECT v.* INTO r FROM public.analysis_requests v WHERE (v.id,v.user_id,v.preflight_id,v.status,v.pipeline_version,
        v.plan_access_mode_snapshot,v.selected_plan_id_snapshot,v.relationship_coverage_policy) =
        (f.request_id,paid.user_id,paid.preflight_id,'completed','v2','production','basic','allow_missing_10_v1')
      AND v.target_instagram_id='retained.'||substr(replace(v.id::text,'-',''),1,20)
      AND v.policy_versions_snapshot='{"aiStage":"ai-stage-policy-v2.11","pipeline":"v2","risk":"risk-policy-v2.6","scheduler":"ai-scheduler-v1"}'::jsonb
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.analysis_result_publication_authorized(r.id) THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights pf WHERE (pf.id,pf.user_id,pf.consumed_request_id,pf.status,pf.admission_status)
        =(paid.preflight_id,paid.user_id,r.id,'consumed','ready')
      AND pf.pii_scrubbed_at IS NOT NULL AND pf.target_instagram_id='retained.'||substr(replace(pf.id::text,'-',''),1,20)
      AND (pf.admission_target_followers_count,pf.admission_target_following_count)=(123,145)
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT v.* INTO s FROM public.analysis_v2_result_summaries v
      WHERE (v.request_id,v.target_instagram_id,v.plan_id,v.detected_mutuals,
            v.followers_declared,v.followers_collected,v.following_declared,v.following_collected)
            =(r.id,paid.target_instagram_id,'basic',0,123,123,145,145) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT v.* INTO p FROM public.analysis_progress_state v WHERE (v.request_id,v.status)=(r.id,'completed') FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT (p.tracks ?& ARRAY['relationshipAi','interactions','finalization']) THEN RETURN 'blocked'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT encode(sha256(convert_to(string_agg(j.dispatch_task_name,chr(10)
        ORDER BY j.dispatch_task_name COLLATE pg_catalog."C"),'UTF8')),'hex') INTO prior_task_hash
    FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id;
    IF prior_task_hash IS DISTINCT FROM p_absent_tasks_sha
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id)<>10
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id AND j.job_key=ANY(keep_keys))<>3
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id AND (j.status<>'completed'
           OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
           OR j.dispatch_generation NOT BETWEEN 1 AND 3 OR j.dispatch_task_name IS NULL
           OR (j.dispatch_workload_role,j.dispatch_contract_version) IS DISTINCT FROM ('paid',2)))
       OR EXISTS (SELECT FROM public.analysis_requests a WHERE a.user_id=paid.user_id AND a.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_revisions v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_sides v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_cleanup_intents v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_failure_receipts v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions v WHERE v.request_id=r.id)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases v WHERE v.request_id=r.id AND v.state<>'released')
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations v WHERE v.run_id=r.id::text AND v.state='reserved')
       OR NOT EXISTS (SELECT FROM public.analysis_v2_result_image_manifests v WHERE v.request_id=r.id AND v.expected_rows=1 AND v.sealed_at IS NOT NULL)
       OR (SELECT count(*) FROM public.analysis_v2_result_image_objects v WHERE v.request_id=r.id)<>1
       OR NOT EXISTS (SELECT FROM public.analysis_v2_result_image_objects v
           WHERE v.request_id=r.id AND (v.kind,v.candidate_locator,v.status)=('target','target','ready')
             AND v.expires_at>now_at+interval '1 day')
       OR NOT EXISTS (SELECT FROM public.paid_result_email_outbox v WHERE (v.order_id,v.request_id,v.status)=(paid.id,r.id,'sent'))
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_bundles v WHERE v.request_id=r.id
          AND v.mutual_total=0 AND (v.followers_collected,v.following_collected)=(123,145))
    THEN RETURN 'blocked'; END IF;

    -- Require exactly the reconciled historical run set. The two original
    -- follower runs independently have the same 112-account membership.
    IF (SELECT count(*) FROM public.analysis_v2_provider_runs v WHERE v.request_id=r.id)<>7
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs v WHERE v.request_id=r.id
         AND (v.status<>'succeeded' OR v.run_id IS NULL OR v.usage_reconciled_at IS NULL OR v.job_key<>ALL(root_keys)))
       OR (SELECT count(*) FROM public.analysis_v2_provider_runs v WHERE v.request_id=r.id AND v.credential_slot='secondary'
         AND encode(sha256(convert_to(v.run_id,'UTF8')),'hex') IN (
            '4524c83d27450dfa3fc9304f0327ab668aa6f56acdfb1f4af6344da5f8d00681',
            '82ad7fc24b6c33558d3e4bdfcddbc034097864cd25cdf9cec762a793c8f9db07',
            'a85422f7b257c751c3bc6ea42dd2c2300381bf905f86bcb61b6b7c61e86778e0',
            'fe99eb4f931b2a945d68aa0d52034cb54e9a4b055c35364ceccfb908cfc3d26d',
            '9059fed20b0ddfe1703a36eb3b941fd6407c8127215c39069991d105f156c4b7',
            '4997a2a727206e4dd8baa3ac9620bbd0f680ab62ee41e59a65c7c247f877e553'))<>6
    THEN RETURN 'blocked'; END IF;

    receipt := jsonb_build_object('operation','paid_basic_1719_correction','oldResultHash',s.finalizer_input_hash,
        'oldCompletedAt',r.completed_at,'oldMutuals',s.detected_mutuals,'retiredTaskSetHash',prior_task_hash,
        'verifiedFollowers',112,'verifiedFollowing',145,'verifiedMutuals',81);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal,'succeeded',now_at,receipt,encode(sha256(convert_to(receipt::text,'UTF8')),'hex'));

    -- Keep the target avatar and its original linkage. The new image manifest
    -- reuses it and adds the corrected report's candidate images.
    DELETE FROM public.analysis_v2_result_image_manifests v WHERE v.request_id=r.id;
    DELETE FROM public.analysis_v2_result_summaries v WHERE v.request_id=r.id;
    DELETE FROM public.analysis_v2_dag_stage_manifests v WHERE v.request_id=r.id;
    DELETE FROM public.analysis_v2_score_audit_intents v WHERE v.request_id=r.id;
    DELETE FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id AND j.job_key<>ALL(keep_keys);

    UPDATE public.analysis_preflights v SET target_instagram_id=paid.target_instagram_id,pii_scrubbed_at=NULL,updated_at=now_at
    WHERE v.id=paid.preflight_id;
    UPDATE public.analysis_requests v SET target_instagram_id=paid.target_instagram_id,status='processing',
        completed_at=NULL,error_message=NULL,background_processing=true,current_step='relationshipAi',
        progress=0,progress_step='V2 analysis processing'
    WHERE v.id=r.id;
    UPDATE public.earlybird_orders v SET status='analysis_in_progress',updated_at=now_at WHERE v.id=paid.id;
    UPDATE public.earlybird_fulfillments v SET status='analysis_in_progress',completed_at=NULL,last_error_code=NULL,
        last_error_at=NULL,manual_review_at=NULL,next_attempt_at=now_at,capacity_waited=true,
        capacity_queued_at=coalesce(f.capacity_queued_at,paid.paid_at),capacity_acquired_at=now_at,updated_at=now_at
    WHERE v.order_id=paid.id;

    SELECT jsonb_object_agg(t.name, jsonb_build_object('done',0,'progressBp',0,'state','pending',
        'stageCode','PENDING','total',(t.value->>'total')::integer))
    INTO next_tracks FROM jsonb_each(p.tracks) AS t(name,value);
    UPDATE public.analysis_progress_state v SET status='processing',background_processing=true,revision=p.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,
        active_profile=NULL,eta_range=NULL,updated_at=now_at,
        snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL)
    WHERE v.request_id=r.id;

    FOR root IN SELECT j.* FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id AND j.job_key=ANY(root_keys) LOOP
        UPDATE public.analysis_pipeline_jobs j SET status='pending',attempt_count=1,completed_at=NULL,completion_token=NULL,
            completion_fanout_hash=NULL,last_error_code=NULL,last_error_at=NULL,recovery_not_before=now_at,updated_at=now_at
        WHERE (j.request_id,j.job_key)=(r.id,root.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            r.id,root.job_key,root.dispatch_generation,root.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation=root.dispatch_generation+1 AND d.dispatch_state='reserved')
        THEN RAISE EXCEPTION 'PAID_BASIC_1719_DISPATCH_DRIFT'; END IF;
    END LOOP;
    RETURN 'reopened';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;
REVOKE ALL ON FUNCTION public.reopen_paid_basic_1719_correction_v1(text) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
