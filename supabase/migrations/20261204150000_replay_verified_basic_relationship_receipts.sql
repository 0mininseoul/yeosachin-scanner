BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- This one archived checkout can verify the 99% snapshots without charging
-- Apify again. The original five receipts remain in their native ledger.
CREATE FUNCTION public.earlybird_basic_retained_relationship_source_proven(p_order uuid,p_source uuid)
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
          AND o.paid_at>=timestamptz '2026-12-03 00:39:32+09' AND o.paid_at<timestamptz '2026-12-03 00:39:33+09'
          AND (o.plan_id,o.actual_amount_krw,o.expected_amount_krw,o.concierge_apify_credential_slot,
               o.target_followers_count,o.target_following_count)=('basic',3900,3900,'secondary',380,378)
          AND o.seller_reference_confirmed_at IS NOT NULL AND o.payment_id IS NOT NULL
          AND o.actual_groble_product_id=o.expected_groble_product_id
          AND (o.exclusion_decision,o.status) IN (('skip','analysis_in_progress'),('skip','paid'))
          AND o.excluded_instagram_id IS NULL
          AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot,r.status,r.error_message)
              =('v2','production','basic','failed','SCRAPING_INCOMPLETE_ERROR')
          AND r.idempotency_key='earlybird:'||o.id::text
          AND r.target_instagram_id='retained.'||substr(replace(r.id::text,'-',''),1,20)
          AND r.excluded_instagram_id IS NULL AND r.processing_lease_token IS NULL AND r.processing_lease_expires_at IS NULL
          AND (p.status,p.admission_status,p.admission_selected_plan_id)=('consumed','ready','basic')
          AND (p.admission_target_followers_count,p.admission_target_following_count)=(380,378)
          AND p.pii_scrubbed_at IS NOT NULL AND p.target_input_hash IS NULL
          AND (j.dispatch_generation,j.attempt_count,j.dispatch_state,j.last_error_code)
              =(1,4,'delivered','SCRAPING_INCOMPLETE_ERROR')
          AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
          AND b.created_at>=timestamptz '2026-12-03 02:02:55+09' AND b.created_at<timestamptz '2026-12-03 02:02:56+09'
          AND cleanup.completed_at IS NOT NULL
          AND NOT o.operator_paid_checkout_pilot AND o.disclosure_version='earlybird-auto-email-v4'
          AND encode(sha256(convert_to(o.target_instagram_id,'UTF8')),'hex')
              ='17a9cca5511b0a1debff8cd004b9eb81807cb7fd0d02bb36bcef4059a6319c96'
          AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')
              ='89cf6314f93de63624c93744efc4e2726b48377c965c548636e956546d5a16d8'
          AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
          AND p.access_mode='production' AND p.admission_refreshed_at IS NOT NULL
          AND p.policy_versions_snapshot=r.policy_versions_snapshot
          AND (p.target_followers_count,p.target_following_count)=(380,378)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE (event.order_id,event.payment_id,event.product_id,event.amount_krw)
                  =(o.id,o.payment_id,o.expected_groble_product_id,o.actual_amount_krw)
                AND (event.event_type,event.disposition)=('payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE event.payment_id=o.payment_id AND (event.event_type IN ('payment.refunded','payment.cancel_requested')
                  OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders other WHERE other.payment_id=o.payment_id AND other.id<>o.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e
              WHERE e.order_id=o.id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results result WHERE result.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs work WHERE work.request_id=r.id
              AND work.job_key NOT IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))
          AND NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries other
              WHERE other.order_id=o.id OR other.source_request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id=r.id::text)
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=r.id)=5
          AND 5=(SELECT count(DISTINCT expected.witness)
              FROM public.analysis_v2_provider_runs d
              JOIN (VALUES
                  ('track:relationships:collect','fd378566cb06a40de4950638d161ad6fb27ca029d74a47b014f4999f6dfee0da'),
                  ('track:relationships:collect','10c70c92f6c98c347c164e5901764a09c1d89ae68b7e066b9266919dc6c01287'),
                  ('track:relationships:collect','6d2265bff9122bb8e057166740daa672a712b706a47796e9c9e2c8d4f2839b9a'),
                  ('track:relationships:collect','1fb1836ad3b3a57d33852248499ade6024a8cd945471c03633d82bdb175e28cd'),
                  ('track:target-evidence:collect','a29de2605b26dbde0b869f1cd688d3bf9de3bc418e078b621f4d62183d401a31')
              ) expected(job_key,witness) ON d.job_key=expected.job_key
                AND expected.witness=encode(sha256(convert_to(jsonb_build_array(
                    d.operation_key,d.input_hash,d.actor_id,d.logical_provider,d.credential_slot,d.run_id,
                    d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex')
              WHERE d.request_id=r.id AND d.logical_provider='apify' AND d.credential_slot='secondary'
                AND d.status='succeeded' AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL
                AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL)
    );
$$;

CREATE FUNCTION public.earlybird_basic_retained_relationship_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(o.result_request_id,o.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
      AND o.paid_at>=timestamptz '2026-12-03 00:39:32+09' AND o.paid_at<timestamptz '2026-12-03 00:39:33+09'
      AND o.plan_id='basic';
$$;

CREATE FUNCTION public.earlybird_basic_retained_relationship_state(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE
        WHEN scope.source_request_id IS NULL
          OR NOT public.earlybird_basic_retained_relationship_source_proven(o.id,scope.source_request_id)
          OR (r.target_instagram_id,r.excluded_instagram_id,r.exclusion_decision_snapshot)
              IS DISTINCT FROM (o.target_instagram_id,o.excluded_instagram_id,o.exclusion_decision)
          OR r.status <> 'processing' OR o.status <> 'analysis_in_progress' OR f.status <> 'analysis_in_progress'
          OR f.capacity_acquired_at IS NULL OR f.request_id IS DISTINCT FROM r.id
          OR (p.user_id,p.consumed_request_id,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              IS DISTINCT FROM (o.user_id,r.id,'ready',380,378)
        THEN 'blocked'
        WHEN NOT EXISTS (
            SELECT FROM public.analysis_pipeline_jobs j
            JOIN public.analysis_v2_target_evidence_manifests manifest USING (request_id,job_key)
            JOIN public.analysis_v2_profile_fetch_outcomes target USING (request_id,job_key)
            JOIN public.analysis_v2_recovery_provider_run_adoptions a USING (request_id,job_key)
            JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.run_id)
                =(a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id)
            CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
                'target-profile',ARRAY['target-profile-fresh-v1',j.input_hash,o.target_instagram_id]) expected
            WHERE (j.request_id,j.job_key,j.status)=(p_request,'track:target-evidence:collect','completed')
              AND manifest.frozen_at IS NOT NULL AND manifest.target_username=o.target_instagram_id
              AND manifest.excluded_username IS NULL
              AND (manifest.comment_source->>'status',manifest.liker_source->>'status',
                   manifest.comment_count,manifest.liker_count,manifest.interactor_count)
                  =('not_applicable','not_applicable',0,0,0)
              AND (target.status,target.source,target.attempt,target.ordinal)=('success','apify','fresh_apify',1)
              AND lower(target.profile_snapshot->>'username')=o.target_instagram_id
              AND (target.profile_snapshot->'followersCount',target.profile_snapshot->'followingCount',
                   target.profile_snapshot->'isPrivate',target.profile_snapshot->'postsCount')
                  =('380'::jsonb,'378'::jsonb,'false'::jsonb,'0'::jsonb)
              AND (a.operation_key,a.destination_input_hash,a.source_request_id,a.source_job_key)
                  =(expected.operation_key,expected.input_hash,scope.source_request_id,j.job_key)
              AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')
                  ='f4814240a2de5023555cccec154f15f4aa53e4514ac42f7021fccd178432dd23'
        ) THEN 'waiting_target'
        ELSE 'ready' END
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id=o.result_request_id
    JOIN public.earlybird_fulfillments f ON f.order_id=o.id
    JOIN public.analysis_preflights p ON p.id=o.preflight_id
    LEFT JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
    WHERE o.id=public.earlybird_basic_retained_relationship_order(p_request);
$$;

-- Historical costs are external settled evidence, not new charge reservations.
-- Coregent build 1.0.13 following: 375/378, $0.375.
-- Primary build 0.0.98 + NoLogin build 1.0.24 followers: 377/380, $0.2431 + $0.29595.
-- The follower receipt is SHA-256 of the primary and NoLogin run digests joined by LF.
CREATE FUNCTION public.earlybird_basic_retained_relationship_bindings(p_request uuid)
RETURNS TABLE(side text,declared integer,collected integer,receipt text,membership text,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT source.*,binding.operation_key,binding.input_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',380,377,'953250770f29b909aecde8732fd64ff714e3a1e26f69a90e32ad62454714ce0f',
         '6f2ccb83ae24c4c5c738865a147257ad878715009cb0c6d89df0eea1c8e9f52f'),
        ('following',378,375,'a1958724c74d19dc111a0434ac43210b835c9730b5331d7cf022997bdb016593',
         'a4344555e82c3eb35d359afc1477f2bc980d0fa2ef4794d1cf0748d01c8258e4')
    ) source(side,declared,collected,receipt,membership)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,source.side,source.declared,'basic','relationship-paid-retained-basic-v1') binding
    WHERE o.id=public.earlybird_basic_retained_relationship_order(p_request);
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_retained_relationship_source_proven(uuid,uuid),
    public.earlybird_basic_retained_relationship_order(uuid),public.earlybird_basic_retained_relationship_state(uuid),
    public.earlybird_basic_retained_relationship_bindings(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    context constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    adoption constant text:='public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)';
    checkpoint constant text:='public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_signature constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_checkpoint_recovery_proven(uuid,uuid)',
         $old$SELECT public.earlybird_basic_coregent_dual_source_proven($1,$2)$old$,
         $new$SELECT public.earlybird_basic_retained_relationship_source_proven($1,$2)
        OR public.earlybird_basic_coregent_dual_source_proven($1,$2)$new$),
        (context,$old$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL$old$,
         $new$|| CASE WHEN p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
            AND public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidBasicRetainedRelationships',
                coalesce(public.earlybird_basic_retained_relationship_state(p_request_id),'blocked'))
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL$new$),
        (adoption,$old$    -- Target-profile operation hashes include the request-specific job input.$old$,
         $new$    IF public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL
       AND p_job_key IN ('track:relationships:collect','track:target-evidence:collect') AND (
            p_job_key='track:relationships:collect' OR split_part(p_operation_key,':',1)<>'target-profile'
            OR public.earlybird_basic_retained_relationship_state(p_request_id) IS DISTINCT FROM 'waiting_target'
            OR NOT public.earlybird_basic_retained_relationship_source_proven(
                public.earlybird_basic_retained_relationship_order(p_request_id),p_source_request_id))
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;

    -- Target-profile operation hashes include the request-specific job input.$new$),
        (reserve,$old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL
    THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_RELATIONSHIP_START_FORBIDDEN'; END IF;

    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$new$),
        (checkpoint,$old$    IF p_provider <> 'selfhosted_auth'
       AND NOT public.analysis_v2_valid_provider_evidence_source(
        p_request_id, p_job_key, p_claim_token, p_provider_operation_key,
        p_input_hash, p_provider, p_provider_run_id, NULL
    ) THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_EVIDENCE_INVALID',
            ERRCODE = 'P0001';
    END IF;


    IF p_provider = 'selfhosted_auth' THEN
        SELECT source.account_slot INTO STRICT v_provider_credential_slot
        FROM public.analysis_v2_load_selfhosted_auth_evidence_source(
            p_request_id, p_job_key, p_claim_token, p_provider_operation_key,
            p_input_hash, p_provider, p_provider_run_id, 'primary'
        ) AS source;
    ELSE
        SELECT source.* INTO STRICT v_provider_run
        FROM public.analysis_v2_load_provider_evidence_source(
            p_request_id, p_job_key, p_claim_token, p_provider_operation_key,
            p_input_hash, p_provider, p_provider_run_id, NULL
        ) AS source;
        v_provider_credential_slot := v_provider_run.credential_slot;
    END IF;
$old$,
         $new$    IF public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL THEN
        IF public.earlybird_basic_retained_relationship_state(p_request_id) IS DISTINCT FROM 'ready'
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR p_provider IS DISTINCT FROM 'apify' OR NOT EXISTS (
               SELECT FROM public.earlybird_basic_retained_relationship_bindings(p_request_id) source
               WHERE (source.side,source.declared,source.collected,source.receipt,source.operation_key,source.input_hash)
                 =(p_side,p_declared_count,v_collected_count,p_provider_run_id,p_provider_operation_key,p_input_hash)
                 AND source.membership=(
                     SELECT encode(sha256(convert_to(string_agg(evidence.value->>'username',chr(10)
                         ORDER BY (evidence.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                     FROM jsonb_array_elements(p_rows) evidence(value)
                 )
           )
        THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_RELATIONSHIP_EVIDENCE_INVALID'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSE
__NATIVE_PROVIDER_CHECK__    END IF;
$new$),
        (freeze_signature,$old$    v_excluded_username := v_request.excluded_instagram_id;$old$,
         $new$    IF public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL AND (
        public.earlybird_basic_retained_relationship_state(p_request_id) IS DISTINCT FROM 'ready'
        OR 2<>(
            SELECT count(*) FROM public.earlybird_basic_retained_relationship_bindings(p_request_id) source
            JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash)
                =(p_request_id,p_job_key,source.side,source.operation_key,source.input_hash)
            WHERE (s.declared_count,s.collected_count,s.provider,s.provider_credential_slot,s.provider_run_id,s.source_status)
                =(source.declared,source.collected,'apify','secondary',source.receipt,'collected')
              AND s.completed_at IS NOT NULL
        )
    ) THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_RELATIONSHIPS_NOT_VERIFIED'; END IF;
    v_excluded_username := v_request.excluded_instagram_id;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_RELATIONSHIP_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,
            replace(patch.after_text,'__NATIVE_PROVIDER_CHECK__',patch.before_text));
    END LOOP;
END;
$migration$;

COMMIT;
