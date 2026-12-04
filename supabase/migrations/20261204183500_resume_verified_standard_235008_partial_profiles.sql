BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION public.earlybird_standard_235008_rearm_tasks(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN count(*)=10 AND count(DISTINCT job.dispatch_task_name)=10 THEN
        encode(extensions.digest(convert_to(string_agg(job.job_key||':'||job.dispatch_generation||':'||
            job.dispatch_task_name,chr(10) ORDER BY job.job_key),'UTF8'),'sha256'),'hex') END
    FROM public.analysis_pipeline_jobs job
    WHERE job.request_id=p_request AND ((job.job_key,job.status,job.attempt_count,job.dispatch_state,job.last_error_code) IN (
            ('track:profiles:batch:0','failed',1,'delivered','SCRAPING_ERROR'),
            ('track:profiles:batch:3','cancelled',1,'delivered','REQUEST_TERMINATED'))
        OR (job.job_key IN ('track:profiles:batch:1','track:profiles:batch:2','track:profiles:batch:4',
                'track:profiles:batch:5','track:profiles:batch:7','track:private-names:batch:0',
                'track:profile-ai:batch:6','track:profile-ai:batch:8')
            AND (job.status,job.attempt_count,job.dispatch_state,job.last_error_code)
                =('cancelled',0,'enqueued','REQUEST_TERMINATED')))
      AND (job.dispatch_workload_role,job.dispatch_contract_version,job.dispatch_generation)=('paid',2,1)
      AND job.dispatch_reservation_token IS NOT NULL AND job.lease_token IS NULL AND job.lease_expires_at IS NULL
      AND (job.first_started_at IS NULL)=(job.attempt_count=0);
$$;

CREATE FUNCTION public.earlybird_standard_235008_partial_profile_pin(p_job text)
RETURNS TABLE(kind text,actor text,run_sha text,dataset_sha text,input_sha text,paid numeric,cap numeric,
    status text,collected text,missing text) LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT binding.kind,binding.actor,binding.run_sha,binding.dataset_sha,binding.input_sha,binding.paid,binding.cap,
        binding.status,binding.collected,binding.missing
    FROM (VALUES
        ('track:profiles:batch:0','profile-repair','apify/instagram-scraper',
          '0f68e59cf1808d87689f686faf0dc41071b06d0bde23c8bf66155bf464a49644',
          '59ed2a32e1bad458a6e262b345658024fb8f98a1356dd25b30e119159b91c9dc',
          '61076ad1e5144641a27ea004983005613ec8eee79e77d5dc9e9608ad60e2f59d',0.0095,0.07020,'timed_out',
          'a9c6ccde4956f051d241712442d92df316ebc1511212559d166a9866e9dcd3bc','a3c019cc86050f27ce6158432bc4415785e97a6a4d57e6d1d5590abe377af53a'),
        ('track:profiles:batch:3','profile-fallback','apify/instagram-profile-scraper',
          '15f4a1005826214e0b6f96f0e96faffea54d82eb489c68b692d6c62ad221e60b',
          '60489d6a09cff9903f6ed0d9c9929787ef3824822e16a7e5c919867e52a2bf81',
          '3ecb169478da51347020dbf0468f9d02840710aec2786f25d058a6a110257aa2',0.058,0.078,'aborted',
          '0eca9a8281fb3fcc0c49a4c6b29308fcbaf896b53c22112aa0b6cc14e912300c','98dd8380c8138ae38426730329cbe2b687e34f5149cdc113a431902822baa050')
    ) binding(job_key,kind,actor,run_sha,dataset_sha,input_sha,paid,cap,status,collected,missing)
    WHERE binding.job_key=p_job;
$$;

CREATE FUNCTION public.earlybird_standard_235008_partial_profile_run(p_request uuid,p_job text)
RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT run.* FROM public.earlybird_standard_235008_scope(p_request) scoped
    JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) members
      ON p_job='track:profiles:batch:'||members.batch
    JOIN public.analysis_v2_dag_batch_topology current_topology ON
        (current_topology.request_id,current_topology.topology_kind,current_topology.batch,current_topology.input_hash,
         current_topology.item_count)=(p_request,'profile',members.batch,members.topology_hash,30)
    JOIN public.earlybird_standard_235008_partial_profile_pin(p_job) pin ON true
    LEFT JOIN public.analysis_v2_profile_fetch_batches batch ON (batch.request_id,batch.job_key)=(p_request,p_job)
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(pin.kind,
        CASE WHEN members.batch=0 THEN ARRAY['profile-repair-v1',pin.actor,'0.0.888']||batch.frozen_unresolved_usernames
            ELSE ARRAY['profile-fallback-v2']||members.usernames END) expected
    JOIN public.analysis_v2_provider_runs run ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
        =(p_request,p_job,expected.operation_key,expected.input_hash)
    WHERE (run.logical_provider,run.credential_slot,run.actor_id,run.status,run.actual_usage_usd,run.max_charge_usd,run.input_hash)
        =('apify','secondary',pin.actor,pin.status,pin.paid,pin.cap,pin.input_sha)
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.usage_reconciled_at IS NOT NULL AND encode(extensions.digest(run.run_id,'sha256'),'hex')=pin.run_sha
      AND (members.batch=3 OR (batch.requested_usernames=members.usernames AND batch.primary_completed_at IS NOT NULL
        AND batch.fallback_completed_at IS NOT NULL AND cardinality(batch.frozen_unresolved_usernames)=26));
$$;

CREATE FUNCTION public.earlybird_standard_235008_rearm_ready(p_order uuid,p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_235008_scope(p_request) scoped
        JOIN public.earlybird_orders paid ON paid.id=scoped.order_id
        JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id=paid.id AND fulfillment.request_id=p_request
        JOIN public.analysis_requests req ON req.id=p_request AND req.user_id=paid.user_id AND req.preflight_id=paid.preflight_id
        JOIN public.analysis_requests original ON original.id=scoped.source_request_id AND original.user_id=req.user_id
        JOIN public.analysis_preflights p ON p.id=req.preflight_id AND p.user_id=req.user_id
        JOIN public.analysis_v2_failure_receipts failure ON failure.request_id=req.id
        JOIN public.analysis_v2_provider_cleanup_intents cleanup
          ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
           =(failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
        JOIN public.analysis_pipeline_jobs failed ON (failed.request_id,failed.job_key,failed.input_hash)
           =(req.id,failure.failed_job_key,failure.failed_job_input_hash)
        WHERE scoped.order_id=p_order
          AND ((paid.status,fulfillment.status)=('analysis_in_progress','manual_review')
               OR (paid.status,fulfillment.status)=('paid','admission_pending'))
          AND public.earlybird_standard_235008_source_key(scoped.order_id,scoped.source_request_id) IS NOT NULL
          AND original.policy_versions_snapshot=req.policy_versions_snapshot
          AND fulfillment.lease_token IS NULL AND fulfillment.lease_expires_at IS NULL
          AND fulfillment.capacity_first_started_at IS NOT NULL
          AND (req.status,req.error_message,p.status,p.admission_status)=('failed','SCRAPING_ERROR','consumed','ready')
          AND p.consumed_request_id=req.id AND p.pii_scrubbed_at IS NULL
          AND p.policy_versions_snapshot=req.policy_versions_snapshot
          AND (p.admission_target_followers_count,p.admission_target_following_count)=(694,600)
          AND (failure.failed_job_key,failure.error_code)=('track:profiles:batch:0','SCRAPING_ERROR')
          AND failure.created_at>=timestamptz '2026-12-04 18:19:43+09'
          AND failure.created_at<timestamptz '2026-12-04 18:19:44+09' AND cleanup.completed_at IS NOT NULL
          AND public.analysis_v2_recovery_retention_until(req.id)>statement_timestamp()
          AND public.earlybird_standard_235008_rearm_tasks(req.id) IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=req.id)=16
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=req.id AND j.status='completed'
             AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect',
                 'track:private-names:batch:1','track:profiles:batch:6','track:profiles:batch:8'))=6
          AND EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id=req.id AND q.purged_at IS NULL)
          AND (SELECT count(*) FROM public.analysis_v2_relationship_sides x WHERE x.request_id=req.id)=2
          AND (SELECT count(*) FROM public.analysis_v2_target_evidence_manifests x WHERE x.request_id=req.id)=1
          AND (SELECT count(*) FROM public.analysis_v2_private_name_manifests x WHERE x.request_id=req.id)=1
          AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes x WHERE x.request_id=req.id
                AND x.job_key IN ('track:profiles:batch:6','track:profiles:batch:8') AND x.attempt='fresh_apify' AND x.status='success')=40
          AND EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b WHERE b.request_id=req.id
                AND b.job_key='track:profiles:batch:0' AND b.primary_completed_at IS NOT NULL
                AND b.fallback_completed_at IS NOT NULL AND b.repair_completed_at IS NULL
                AND cardinality(b.requested_usernames)=30 AND cardinality(b.frozen_unresolved_usernames)=26)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b WHERE b.request_id=req.id
                AND b.job_key='track:profiles:batch:3')
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs x WHERE x.request_id=req.id)=3
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs x WHERE x.request_id=req.id
                AND (x.job_key,x.status,x.actor_id,x.actual_usage_usd,x.max_charge_usd,x.credential_slot)
                  =('track:profiles:batch:6','succeeded','apify/instagram-profile-scraper',0.06,0.078,'secondary')
                AND x.run_id IS NOT NULL AND x.usage_reconciled_at IS NOT NULL)=1
          AND (public.earlybird_standard_235008_partial_profile_run(req.id,'track:profiles:batch:0')).run_id IS NOT NULL
          AND (public.earlybird_standard_235008_partial_profile_run(req.id,'track:profiles:batch:3')).run_id IS NOT NULL
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=req.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations a WHERE a.run_id=req.id::text)
          AND NOT EXISTS (SELECT FROM public.analysis_results a WHERE a.request_id=req.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries a WHERE a.request_id=req.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
          AND NOT EXISTS (SELECT FROM public.analysis_requests other WHERE other.user_id=paid.user_id AND other.id<>req.id
              AND (other.status IN ('pending','processing') OR other.idempotency_key LIKE 'earlybird:'||paid.id::text||'.r%'))
    );
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_235008_rearm(p_order uuid,p_tasks text)
RETURNS boolean LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders;
    fulfillment public.earlybird_fulfillments;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    queued timestamptz:=clock_timestamp();
BEGIN
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id=p_order FOR UPDATE NOWAIT;
    SELECT * INTO STRICT fulfillment FROM public.earlybird_fulfillments WHERE order_id=p_order FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id=p_order)
       OR EXISTS (SELECT FROM public.earlybird_standard_0956_profile_rearms h WHERE h.order_id=p_order)
    THEN RETURN false; END IF;
    IF (paid.status,fulfillment.status) IS DISTINCT FROM ('analysis_in_progress','manual_review')
       OR NOT public.earlybird_standard_235008_rearm_ready(p_order,paid.result_request_id)
       OR p_tasks IS NULL OR p_tasks IS DISTINCT FROM public.earlybird_standard_235008_rearm_tasks(paid.result_request_id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_235008_REARM_PROOF_DRIFT'; END IF;
    SELECT * INTO STRICT failure FROM public.analysis_v2_failure_receipts WHERE request_id=paid.result_request_id;
    SELECT * INTO STRICT cleanup FROM public.analysis_v2_provider_cleanup_intents WHERE request_id=paid.result_request_id;
    INSERT INTO public.earlybird_standard_0956_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at)
    VALUES(p_order,paid.result_request_id,failure,cleanup,p_tasks,queued);
    UPDATE public.earlybird_orders SET status='paid',updated_at=queued WHERE id=p_order;
    UPDATE public.earlybird_fulfillments SET status='admission_pending',next_attempt_at=queued,manual_review_at=NULL,
        capacity_queued_at=queued,capacity_acquired_at=NULL,capacity_waited=true,updated_at=queued WHERE order_id=p_order;
    RETURN true;
END;
$$;

CREATE FUNCTION public.earlybird_standard_235008_rearmed(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request) scoped
        JOIN public.earlybird_standard_0956_profile_rearms queue ON (queue.order_id,queue.request_id)=(scoped.order_id,p_request)
        WHERE queue.resumed_at IS NOT NULL);
$$;

CREATE FUNCTION public.load_earlybird_standard_235008_rearmed_profile(
  p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT jsonb_build_object('runId',run.run_id,'datasetSha256',pin.dataset_sha,
        'collectedMembership',pin.collected,'missingMembership',pin.missing)
    FROM public.analysis_pipeline_jobs job
    CROSS JOIN public.earlybird_standard_235008_scope(p_request) scoped
    CROSS JOIN LATERAL public.earlybird_standard_235008_partial_profile_run(p_request,p_job) run
    JOIN public.earlybird_standard_235008_partial_profile_pin(p_job) pin ON true
    WHERE (job.request_id,job.job_key,job.status,job.lease_token,job.input_hash,job.claim_workload_role,job.claim_contract_version)
      =(p_request,p_job,'processing',p_claim,p_job_hash,'paid',2)
      AND job.lease_expires_at>statement_timestamp()
      AND (run.operation_key,run.input_hash)=(p_operation,p_provider_hash) AND run.run_id IS NOT NULL
      AND public.earlybird_standard_235008_rearmed(p_request)
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

CREATE FUNCTION public.earlybird_standard_235008_residual_identity()
RETURNS TABLE(operation text,input_hash text) LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT 'profile-repair:218f468d962117496c81293a34b6bbcfd73ad6a06743db0f35774d04671af57f','66591f8b6ca6e6e7e2cc8278b3ba0a6eaad5d2df22e51c5f16779badcff1f3b1';
$$;

CREATE FUNCTION public.earlybird_standard_235008_allows_residual_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs job
        JOIN public.analysis_v2_profile_fetch_batches batch ON (batch.request_id,batch.job_key)=(job.request_id,job.job_key)
        CROSS JOIN public.earlybird_standard_235008_residual_identity() residual
        CROSS JOIN LATERAL public.earlybird_standard_235008_partial_profile_run(p_request,p_job) old
        WHERE (job.request_id,job.job_key)=(p_request,p_job) AND p_job='track:profiles:batch:0'
          AND batch.repair_completed_at IS NULL AND old.run_id IS NOT NULL AND old.operation_key<>residual.operation
          AND public.load_earlybird_standard_235008_rearmed_profile(p_request,p_job,p_claim,job.input_hash,
              old.operation_key,old.input_hash) IS NOT NULL
          AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)
            =(residual.operation,residual.input_hash,'apify','apify/instagram-scraper','secondary',0.05670)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs other
            WHERE other.request_id=p_request AND other.job_key=p_job AND other.operation_key NOT IN
                (old.operation_key,residual.operation))
    );
$$;

CREATE FUNCTION public.earlybird_standard_235008_residual_checkpoint_matches(
    p_request uuid,p_job text,p_claim uuid,p_hash text,p_outcomes jsonb
) RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
       SELECT FROM public.earlybird_standard_235008_residual_identity() residual
       JOIN public.analysis_v2_provider_runs newer ON (newer.request_id,newer.job_key,newer.operation_key,newer.input_hash)
         =(p_request,p_job,residual.operation,residual.input_hash)
       CROSS JOIN LATERAL public.earlybird_standard_235008_partial_profile_run(p_request,p_job) old
       JOIN public.earlybird_standard_235008_partial_profile_pin(p_job) pin ON true
       CROSS JOIN LATERAL (
           SELECT array_agg(input.value->>'username' ORDER BY ordinal) FILTER (
               WHERE (input.value->>'status',input.value->>'source',input.value->>'request_count')=('success','apify','0')) stored,
              array_agg(input.value->>'username' ORDER BY ordinal) FILTER (
               WHERE input.value->>'source'='apify' AND input.value->>'request_count'='1') new_members
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_outcomes)='array' THEN p_outcomes ELSE '[]'::jsonb END)
             WITH ORDINALITY input(value,ordinal)
       ) outcomes
       WHERE p_job='track:profiles:batch:0' AND (newer.status,newer.actor_id,newer.credential_slot,newer.max_charge_usd)
         =('succeeded','apify/instagram-scraper','secondary',0.05670)
         AND newer.run_id IS NOT NULL AND newer.terminalized_at IS NOT NULL
         AND cardinality(outcomes.stored)=5 AND cardinality(outcomes.new_members)=21
         AND public.earlybird_standard_235047_profile_membership(old.operation_key,outcomes.stored)=pin.collected
         AND public.earlybird_standard_235047_profile_membership(old.operation_key,outcomes.new_members)=pin.missing
         AND public.load_earlybird_standard_235008_rearmed_profile(p_request,p_job,p_claim,p_hash,
             old.operation_key,old.input_hash) IS NOT NULL
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_235008_rearm_tasks(uuid),
    public.earlybird_standard_235008_partial_profile_pin(text),public.earlybird_standard_235008_partial_profile_run(uuid,text),
    public.earlybird_standard_235008_rearm_ready(uuid,uuid),public.enqueue_earlybird_standard_235008_rearm(uuid,text),
    public.earlybird_standard_235008_rearmed(uuid),public.load_earlybird_standard_235008_rearmed_profile(uuid,text,uuid,text,text,text),
    public.earlybird_standard_235008_residual_identity(),
    public.earlybird_standard_235008_allows_residual_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric),
    public.earlybird_standard_235008_residual_checkpoint_matches(uuid,text,uuid,text,jsonb)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_earlybird_standard_235008_rearmed_profile(uuid,text,uuid,text,text,text) TO service_role;

-- Compose all edits of a routine before PostgreSQL validates its complete definition.
DO $migration$
DECLARE
    entry record;
    active_signature text;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        (1,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    verified_235047 boolean;$old$,
         $new$    verified_235047 boolean;
    verified_235008 boolean;$new$),
        (2,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    IF verified_235047 AND granted_capacity IS DISTINCT FROM 2 THEN RETURN 'waiting'; END IF;$old$,
         $new$    verified_235008 := original_request_rearm AND EXISTS (
        SELECT FROM public.earlybird_standard_235008_scope(scope.request_id) marked WHERE marked.order_id=p_order_id);
    IF (verified_235047 OR verified_235008) AND granted_capacity IS DISTINCT FROM 2 THEN RETURN 'waiting'; END IF;$new$),
        (3,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$CASE WHEN verified_235047 THEN 'PUBLIC_PROFILES_COLLECTING'$old$,
         $new$CASE WHEN verified_235047 OR verified_235008 THEN 'PUBLIC_PROFILES_COLLECTING'$new$),
        (4,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    IF NOT (CASE WHEN verified_235047 THEN$old$,
         $new$    IF NOT (CASE WHEN verified_235008 THEN public.earlybird_standard_235008_rearm_ready(p_order_id,scope.request_id)
        WHEN verified_235047 THEN$new$),
        (5,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$OR scope.task_fingerprint IS DISTINCT FROM (CASE WHEN verified_235047$old$,
         $new$OR scope.task_fingerprint IS DISTINCT FROM (CASE WHEN verified_235008
            THEN public.earlybird_standard_235008_rearm_tasks(scope.request_id)
            WHEN verified_235047$new$),
        (6,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$        AND (CASE WHEN verified_235047 THEN j.job_key IN$old$,
         $new$        AND (CASE WHEN verified_235008 THEN j.job_key IN ('track:profiles:batch:0','track:profiles:batch:1',
            'track:profiles:batch:2','track:profiles:batch:3','track:profiles:batch:4','track:profiles:batch:5',
            'track:profiles:batch:7','track:private-names:batch:0','track:profile-ai:batch:6','track:profile-ai:batch:8')
            WHEN verified_235047 THEN j.job_key IN$new$),
        (8,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$            CASE WHEN p_job_key='track:profiles:batch:3' THEN 'empty_source' ELSE 'settled_repair' END)
        ELSE '{}'::jsonb END$old$,
         $new$            CASE WHEN p_job_key='track:profiles:batch:3' THEN 'empty_source' ELSE 'settled_repair' END)
        ELSE '{}'::jsonb END
        || CASE WHEN p_job_key IN ('track:profiles:batch:0','track:profiles:batch:3')
            AND public.earlybird_standard_235008_rearmed(p_request_id)
        THEN jsonb_build_object('paidStandard235008RearmedProfile',
            CASE WHEN p_job_key='track:profiles:batch:3' THEN 'partial_source' ELSE 'residual_repair' END)
        ELSE '{}'::jsonb END$new$),
        (9,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    SELECT CASE WHEN public.earlybird_standard_235047_rearmed(p_request)$old$,
         $new$    SELECT CASE WHEN p_job IN ('track:profiles:batch:0','track:profiles:batch:3',
            'track:profiles:batch:6','track:profiles:batch:8') AND public.earlybird_standard_235008_rearmed(p_request)
    THEN public.earlybird_standard_235008_allows_residual_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    )
    WHEN public.earlybird_standard_235047_rearmed(p_request)$new$),
        (10,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_rearmed_235047_b3 BOOLEAN;$old$,
         $new$    v_rearmed_235047_b3 BOOLEAN;
    v_rearmed_235008_b3 BOOLEAN;$new$),
        (11,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_rearmed_235047_b3 := p_job_key='track:profiles:batch:3'$old$,
         $new$    v_rearmed_235008_b3 := p_job_key='track:profiles:batch:3'
        AND public.earlybird_standard_235008_rearmed(p_request_id);
    v_rearmed_235047_b3 := p_job_key='track:profiles:batch:3'$new$),
        (12,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_rearmed_235047_b3 OR $old$,
         $new$    IF v_rearmed_235008_b3 OR v_rearmed_235047_b3 OR $new$),
        (13,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        IF v_provider.request_id IS NOT NULL AND NOT v_rearmed_235047_b3 THEN$old$,
         $new$        IF v_provider.request_id IS NOT NULL AND NOT v_rearmed_235047_b3 AND NOT v_rearmed_235008_b3 THEN$new$),
        (14,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        ELSIF v_rearmed_235047_b3 THEN$old$,
         $new$        ELSIF v_rearmed_235008_b3 THEN
            v_rearmed_receipt := public.load_earlybird_standard_235008_rearmed_profile(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            IF v_rearmed_receipt IS NULL OR v_provider.run_id::text IS DISTINCT FROM v_rearmed_receipt->>'runId' THEN
                RAISE EXCEPTION 'PAID_STANDARD_235008_REARM_RECEIPT_DRIFT';
            END IF;
            v_retained_collected := 29;
            v_retained_missing := 1;
            v_retained_membership := v_rearmed_receipt - ARRAY['runId','datasetSha256'];
        ELSIF v_rearmed_235047_b3 THEN$new$),
        (15,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE NOT v_rearmed_235047_b3 AND NOT $old$,
         $new$              WHERE NOT v_rearmed_235047_b3 AND NOT v_rearmed_235008_b3 AND NOT $new$),
        (16,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE v_rearmed_235047_b3 AND saved.batch=3 AND saved.usernames=p_requested_usernames$old$,
         $new$              WHERE v_rearmed_235047_b3 AND saved.batch=3 AND saved.usernames=p_requested_usernames
              UNION ALL
              SELECT FROM public.earlybird_standard_235008_scope(p_request_id) marked
              CROSS JOIN LATERAL public.earlybird_basic_profile_shortfall_batches(marked.source_request_id) saved
              WHERE v_rearmed_235008_b3 AND saved.batch=3 AND saved.usernames=p_requested_usernames$new$),
        (17,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_retained_abort AND NOT v_retained_000454 THEN$old$,
         $new$    IF v_retained_abort AND NOT v_retained_000454 AND NOT v_rearmed_235008_b3 THEN$new$),
        (18,'public.checkpoint_analysis_v2_profile_repair(uuid,text,uuid,text,jsonb)',
         $old$    v_repair := public.analysis_v2_profile_repair_username_set(p_request_id, p_job_key);$old$,
         $new$    IF p_job_key='track:profiles:batch:0' AND public.earlybird_standard_235008_rearmed(p_request_id)
       AND NOT public.earlybird_standard_235008_residual_checkpoint_matches(
           p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_outcomes
       ) THEN RAISE EXCEPTION 'PAID_STANDARD_235008_REARM_CHECKPOINT_DRIFT'; END IF;
    v_repair := public.analysis_v2_profile_repair_username_set(p_request_id, p_job_key);$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature := entry.signature;
            definition := pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_235008_REARM_ROUTINE_DRIFT % %',entry.signature,entry.ordinal;
        END IF;
        definition := replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
