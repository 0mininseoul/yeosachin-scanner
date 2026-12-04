BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION public.earlybird_standard_235047_rearm_tasks(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*)=5 AND count(j.dispatch_task_name)=5 THEN
        encode(extensions.digest(convert_to(string_agg(j.job_key||':'||j.dispatch_generation::text||':'||
            j.dispatch_task_name,chr(10) ORDER BY j.job_key),'UTF8'),'sha256'),'hex') END
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id=p_request
      AND (j.job_key,j.status,j.attempt_count,j.dispatch_state,j.last_error_code) IN (
          ('track:profile-ai:batch:0','cancelled',0,'enqueued','REQUEST_TERMINATED'),
          ('track:profile-ai:batch:1','cancelled',0,'enqueued','REQUEST_TERMINATED'),
          ('track:profile-ai:batch:2','cancelled',0,'enqueued','REQUEST_TERMINATED'),
          ('track:profiles:batch:3','cancelled',1,'delivered','REQUEST_TERMINATED'),
          ('track:profiles:batch:4','failed',1,'delivered','SCRAPING_SCHEMA_ERROR'))
      AND (j.dispatch_workload_role,j.dispatch_contract_version,j.dispatch_generation)=('paid',2,1)
      AND j.dispatch_reservation_token IS NOT NULL AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND (j.first_started_at IS NULL)=(j.attempt_count=0);
$$;

-- Used both before enqueue and under the FIFO acquisition lock. The original
-- recovery enrollment still owns the paid identity and retained pilot evidence.
CREATE FUNCTION public.earlybird_standard_235047_rearm_ready(p_order uuid,p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(p_request) scoped
        JOIN public.earlybird_orders o ON o.id=scoped.order_id
        JOIN public.earlybird_fulfillments f ON f.order_id=o.id AND f.request_id=p_request
        JOIN public.analysis_requests r ON r.id=p_request AND r.user_id=o.user_id AND r.preflight_id=o.preflight_id
        JOIN public.analysis_preflights p ON p.id=r.preflight_id AND p.user_id=r.user_id
        JOIN public.analysis_v2_failure_receipts failure ON failure.request_id=r.id
        JOIN public.analysis_v2_provider_cleanup_intents cleanup
          ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
           =(failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
        JOIN public.analysis_pipeline_jobs failed ON (failed.request_id,failed.job_key,failed.input_hash)
           =(r.id,failure.failed_job_key,failure.failed_job_input_hash)
        WHERE scoped.order_id=p_order
          AND ((o.status,f.status)=('analysis_in_progress','manual_review')
               OR (o.status,f.status)=('paid','admission_pending'))
          AND (o.actual_amount_krw,o.expected_amount_krw,o.concierge_apify_credential_slot)=(6900,6900,'secondary')
          AND o.payment_id IS NOT NULL AND o.actual_groble_product_id=o.expected_groble_product_id
          AND o.seller_reference_confirmed_at IS NOT NULL AND NOT o.operator_paid_checkout_pilot
          AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND f.capacity_first_started_at IS NOT NULL
          AND (r.status,r.error_message,p.status,p.admission_status)=('failed','SCRAPING_SCHEMA_ERROR','consumed','ready')
          AND p.consumed_request_id=r.id AND p.pii_scrubbed_at IS NULL
          AND p.policy_versions_snapshot=r.policy_versions_snapshot
          AND (failure.failed_job_key,failure.error_code)=('track:profiles:batch:4','SCRAPING_SCHEMA_ERROR')
          AND failure.created_at>=timestamptz '2026-12-04 17:53:53+09'
          AND failure.created_at<timestamptz '2026-12-04 17:53:54+09'
          AND cleanup.completed_at IS NOT NULL
          AND public.analysis_v2_recovery_retention_until(r.id)>statement_timestamp()
          AND public.earlybird_standard_235047_rearm_tasks(r.id) IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id)=12
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=r.id AND j.status='completed'
                AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect',
                    'track:private-names:batch:0','track:profiles:batch:0','track:profiles:batch:1','track:profiles:batch:2'))=7
          AND EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id=r.id AND q.purged_at IS NULL)
          AND (SELECT count(*) FROM public.analysis_v2_relationship_sides x WHERE x.request_id=r.id)=2
          AND (SELECT count(*) FROM public.analysis_v2_target_evidence_manifests x WHERE x.request_id=r.id)=1
          AND (SELECT count(*) FROM public.analysis_v2_private_name_manifests x WHERE x.request_id=r.id)=1
          AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes x WHERE x.request_id=r.id
                AND x.job_key ~ '^track:profiles:batch:[0-2]$' AND x.attempt='fresh_apify')=90
          AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches x WHERE x.request_id=r.id
                AND x.job_key='track:profiles:batch:3')
          AND EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches x WHERE x.request_id=r.id
                AND x.job_key='track:profiles:batch:4' AND x.primary_completed_at IS NOT NULL
                AND x.fallback_completed_at IS NOT NULL AND x.repair_completed_at IS NULL
                AND cardinality(x.requested_usernames)=13 AND cardinality(x.frozen_unresolved_usernames)=3)
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs x WHERE x.request_id=r.id)=5
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs x WHERE x.request_id=r.id
                AND x.job_key ~ '^track:profiles:batch:[0-2]$' AND x.status='succeeded' AND x.usage_reconciled_at IS NOT NULL)=3
          AND EXISTS (
            SELECT FROM public.earlybird_standard_235047_profile_batches(scoped.source_request_id) t
            JOIN public.analysis_v2_dag_batch_topology dest
              ON (dest.request_id,dest.topology_kind,dest.batch,dest.input_hash,dest.item_count)
               =(r.id,'profile',3,t.topology_hash,30)
            CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
                'profile-fallback',ARRAY['profile-fallback-v2']||t.usernames) k
            JOIN public.analysis_v2_provider_runs run
              ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
               =(r.id,'track:profiles:batch:3',k.operation_key,k.input_hash)
            WHERE t.batch=3 AND (run.actor_id,run.credential_slot,run.status,run.actual_usage_usd)
              =('apify/instagram-profile-scraper','secondary','aborted',0)
              AND run.run_id IS NOT NULL AND run.terminalized_at IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
          )
          AND EXISTS (
            SELECT FROM public.analysis_v2_profile_fetch_batches b
            CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
                'profile-repair',ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888']||b.frozen_unresolved_usernames) k
            JOIN public.analysis_v2_provider_runs run ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
              =(r.id,'track:profiles:batch:4',k.operation_key,k.input_hash)
            WHERE b.request_id=r.id AND b.job_key='track:profiles:batch:4'
              AND (run.actor_id,run.credential_slot,run.status,run.actual_usage_usd,run.max_charge_usd)
              =('apify/instagram-scraper','secondary','succeeded',0.0057,0.00810)
              AND run.run_id IS NOT NULL AND run.terminalized_at IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
          )
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id=r.id::text)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_media_inputs x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_gender_plans x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations x WHERE x.request_id=r.id
                AND (x.stage<>'privateAccountName' OR x.status<>'ready'))
          AND NOT EXISTS (SELECT FROM public.analysis_provider_admission_leases x WHERE x.request_id=r.id AND x.state<>'released')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_gemini_leases x WHERE x.request_id=r.id AND x.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.analysis_results x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox x WHERE x.order_id=o.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients x WHERE x.order_id=o.id AND x.expires_at>statement_timestamp())
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
              =(o.id,o.payment_id,o.expected_groble_product_id,6900,'payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw,0)>0))
          AND NOT EXISTS (SELECT FROM public.analysis_requests other WHERE other.user_id=o.user_id AND other.id<>r.id
              AND (other.status IN ('pending','processing') OR other.idempotency_key LIKE 'earlybird:'||o.id::text||'.r%'))
    );
$$;

-- Reuse the one-time in-place queue's archived failure/cleanup instead of
-- creating another history table. The capacity hook still owns the slot.
CREATE FUNCTION public.enqueue_earlybird_standard_235047_rearm(p_order uuid,p_tasks text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders;
    fulfillment public.earlybird_fulfillments;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    queued timestamptz := clock_timestamp();
BEGIN
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id=p_order FOR UPDATE NOWAIT;
    SELECT * INTO STRICT fulfillment FROM public.earlybird_fulfillments WHERE order_id=p_order FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id=p_order)
       OR EXISTS (SELECT FROM public.earlybird_standard_0956_profile_rearms h WHERE h.order_id=p_order)
    THEN RETURN false; END IF;
    IF (paid.status,fulfillment.status) IS DISTINCT FROM ('analysis_in_progress','manual_review')
       OR NOT public.earlybird_standard_235047_rearm_ready(p_order,paid.result_request_id)
       OR p_tasks IS NULL OR p_tasks IS DISTINCT FROM public.earlybird_standard_235047_rearm_tasks(paid.result_request_id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_235047_REARM_PROOF_DRIFT'; END IF;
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

CREATE FUNCTION public.earlybird_standard_235047_rearmed(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(p_request) marked
        JOIN public.earlybird_standard_0956_profile_rearms queue
          ON (queue.order_id,queue.request_id)=(marked.order_id,p_request)
        WHERE queue.resumed_at IS NOT NULL
    );
$$;

-- The digests pin Dataset IDs proven by read-only checks. The worker still
-- checks the actual item envelope and exact ordered membership independently.
CREATE FUNCTION public.earlybird_standard_235047_rearmed_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'runId',run.run_id,
        'datasetSha256',CASE WHEN t.batch=3
          THEN 'a073944aa77202bacb9aa456c797d26df0b32db46106eded9055af88f3613c36'
          ELSE 'd892c229850bc44ba387e27b4463e374cf74de1e05d24c99603323d67dd36b82' END,
        'collectedMembership',public.earlybird_standard_235047_profile_membership(p_operation,
            CASE WHEN t.batch=3 THEN '{}'::text[] ELSE b.frozen_unresolved_usernames END),
        'missingMembership',public.earlybird_standard_235047_profile_membership(p_operation,
            CASE WHEN t.batch=3 THEN t.usernames ELSE '{}'::text[] END)
    )
    FROM public.earlybird_standard_235047_scope(p_request) scoped
    JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
    JOIN public.earlybird_standard_235047_profile_batches(scoped.source_request_id) t
       ON p_job='track:profiles:batch:'||t.batch AND t.batch IN (3,4)
    JOIN public.analysis_v2_dag_batch_topology topology ON
       (topology.request_id,topology.topology_kind,topology.batch,topology.input_hash,topology.item_count)
       =(p_request,'profile',t.batch,t.topology_hash,cardinality(t.usernames))
    LEFT JOIN public.analysis_v2_profile_fetch_batches b ON (b.request_id,b.job_key)=(p_request,p_job)
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
       CASE WHEN t.batch=3 THEN 'profile-fallback' ELSE 'profile-repair' END,
       CASE WHEN t.batch=3 THEN ARRAY['profile-fallback-v2']||t.usernames
            ELSE ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888']||b.frozen_unresolved_usernames END) expected
    JOIN public.analysis_v2_provider_runs run ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
      =(p_request,p_job,expected.operation_key,expected.input_hash)
    WHERE public.earlybird_standard_235047_rearmed(p_request)
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
      AND (job.status,job.lease_token,job.input_hash,job.claim_workload_role,job.claim_contract_version)
        =('processing',p_claim,p_job_hash,'paid',2)
      AND job.lease_expires_at>statement_timestamp()
      AND (p_operation,p_provider_hash)=(expected.operation_key,expected.input_hash)
      AND run.logical_provider='apify' AND run.credential_slot='secondary'
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
      AND run.terminalized_at IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
      AND ((t.batch=3 AND cardinality(t.usernames)=30 AND (run.actor_id,run.status,run.actual_usage_usd,run.max_charge_usd)
           =('apify/instagram-profile-scraper','aborted',0,0.078))
        OR (t.batch=4 AND b.requested_usernames=t.usernames AND cardinality(b.frozen_unresolved_usernames)=3
           AND b.primary_completed_at IS NOT NULL AND b.fallback_completed_at IS NOT NULL
           AND (run.actor_id,run.status,run.actual_usage_usd,run.max_charge_usd)
               =('apify/instagram-scraper','succeeded',0.0057,0.00810)));
$$;

CREATE FUNCTION public.load_earlybird_standard_235047_rearmed_profile(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT public.earlybird_standard_235047_rearmed_profile_receipt(
        p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash);
$$;

CREATE FUNCTION public.earlybird_standard_235047_rearmed_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs job
        JOIN public.analysis_v2_profile_fetch_batches batch
          ON (batch.request_id,batch.job_key)=(job.request_id,job.job_key)
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'profile-fallback',ARRAY['profile-fallback-v2']||batch.requested_usernames) old
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'profile-repair',ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888']||
            batch.frozen_unresolved_usernames) expected
        WHERE (job.request_id,job.job_key)=(p_request,p_job) AND p_job='track:profiles:batch:3'
          AND batch.fallback_completed_at IS NOT NULL AND cardinality(batch.requested_usernames)=30
          AND batch.requested_usernames=batch.frozen_unresolved_usernames
          AND public.earlybird_standard_235047_rearmed_profile_receipt(p_request,p_job,p_claim,job.input_hash,
              old.operation_key,old.input_hash) IS NOT NULL
          AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)
            =(expected.operation_key,expected.input_hash,'apify','apify/instagram-scraper','secondary',0.081)
          AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes outcome
               WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                 AND (outcome.attempt,outcome.source,outcome.status,outcome.failure_category,outcome.request_count)
                   =('fallback','apify','failed','incomplete',0)
                 AND outcome.username=ANY(batch.frozen_unresolved_usernames))=30
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_235047_rearm_tasks(uuid),
    public.earlybird_standard_235047_rearm_ready(uuid,uuid),
    public.enqueue_earlybird_standard_235047_rearm(uuid,text),
    public.earlybird_standard_235047_rearmed(uuid),
    public.earlybird_standard_235047_rearmed_profile_receipt(uuid,text,uuid,text,text,text),
    public.load_earlybird_standard_235047_rearmed_profile(uuid,text,uuid,text,text,text),
    public.earlybird_standard_235047_rearmed_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_earlybird_standard_235047_rearmed_profile(uuid,text,uuid,text,text,text)
    TO service_role;

DO $migration$
DECLARE
    entry record;
    active_signature text;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        (1,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    original_request_rearm boolean;$old$,
         $new$    original_request_rearm boolean;
    verified_235047 boolean;$new$),
        (2,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    IF scope.resumed_at IS NOT NULL THEN RETURN 'ineligible'; END IF;$old$,
         $new$    verified_235047 := original_request_rearm AND EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(scope.request_id) marked WHERE marked.order_id=p_order_id);
    IF verified_235047 AND granted_capacity IS DISTINCT FROM 2 THEN RETURN 'waiting'; END IF;
    IF scope.resumed_at IS NOT NULL THEN RETURN 'ineligible'; END IF;$new$),
        (3,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$= CASE WHEN scope.rearm_no = 3 THEN 'PARTNER_CONTEXT_CHECKING' ELSE 'PROFILE_SCREENING' END$old$,
         $new$= CASE WHEN verified_235047 THEN 'PUBLIC_PROFILES_COLLECTING'
            WHEN scope.rearm_no = 3 THEN 'PARTNER_CONTEXT_CHECKING' ELSE 'PROFILE_SCREENING' END$new$),
        (4,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    IF NOT (CASE WHEN public.earlybird_standard_0956_order(scope.request_id)=p_order_id$old$,
         $new$    IF NOT (CASE WHEN verified_235047 THEN public.earlybird_standard_235047_rearm_ready(p_order_id,scope.request_id)
        WHEN public.earlybird_standard_0956_order(scope.request_id)=p_order_id$new$),
        (5,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$OR scope.task_fingerprint IS DISTINCT FROM (CASE WHEN scope.rearm_no = 3$old$,
         $new$OR scope.task_fingerprint IS DISTINCT FROM (CASE WHEN verified_235047
            THEN public.earlybird_standard_235047_rearm_tasks(scope.request_id)
            WHEN scope.rearm_no = 3$new$),
        (6,'public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$        AND (CASE WHEN scope.rearm_no = 3$old$,
         $new$        AND (CASE WHEN verified_235047 THEN j.job_key IN ('track:profiles:batch:3','track:profiles:batch:4',
            'track:profile-ai:batch:0','track:profile-ai:batch:1','track:profile-ai:batch:2')
            WHEN scope.rearm_no = 3$new$),

        (7,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        ) THEN '{"paidStandard235008AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$        ) THEN '{"paidStandard235008AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key IN ('track:profiles:batch:3','track:profiles:batch:4')
            AND public.earlybird_standard_235047_rearmed(p_request_id)
        THEN jsonb_build_object('paidStandard235047RearmedProfile',
            CASE WHEN p_job_key='track:profiles:batch:3' THEN 'empty_source' ELSE 'settled_repair' END)
        ELSE '{}'::jsonb END$new$),

        (8,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    SELECT CASE WHEN EXISTS (SELECT FROM public.earlybird_standard_235047_scope(p_request))$old$,
         $new$    SELECT CASE WHEN public.earlybird_standard_235047_rearmed(p_request)
    THEN public.earlybird_standard_235047_rearmed_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    )
    WHEN EXISTS (SELECT FROM public.earlybird_standard_235047_scope(p_request))$new$),

        (9,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_retained_235008 BOOLEAN;$old$,
         $new$    v_retained_235008 BOOLEAN;
    v_rearmed_235047_b3 BOOLEAN;
    v_rearmed_receipt jsonb;$new$),
        (10,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_retained_000454 OR v_retained_001015 OR v_retained_003013 OR v_retained_235008
        OR (p_job_key='track:profiles:batch:4'$old$,
         $new$    v_rearmed_235047_b3 := p_job_key='track:profiles:batch:3'
        AND public.earlybird_standard_235047_rearmed(p_request_id);
    IF v_rearmed_235047_b3 OR v_retained_000454 OR v_retained_001015 OR v_retained_003013 OR v_retained_235008
        OR (p_job_key='track:profiles:batch:4'$new$),
        (11,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        IF v_provider.request_id IS NOT NULL THEN$old$,
         $new$        IF v_provider.request_id IS NOT NULL AND NOT v_rearmed_235047_b3 THEN$new$),
        (12,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        ELSIF v_retained_235008 THEN$old$,
         $new$        ELSIF v_rearmed_235047_b3 THEN
            v_rearmed_receipt := public.earlybird_standard_235047_rearmed_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            IF v_provider.run_id::text IS DISTINCT FROM v_rearmed_receipt->>'runId'
                OR v_rearmed_receipt IS NULL THEN
                RAISE EXCEPTION 'PAID_STANDARD_235047_REARM_RECEIPT_DRIFT';
            END IF;
            v_retained_collected := 0;
            v_retained_missing := 30;
            v_retained_membership := v_rearmed_receipt - ARRAY['runId','datasetSha256'];
        ELSIF v_retained_235008 THEN$new$),
        (13,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE NOT v_retained_000454 AND NOT v_retained_001015
                AND NOT v_retained_003013 AND NOT v_retained_235008
                AND saved.batch=4 AND saved.usernames=p_requested_usernames$old$,
         $new$              WHERE NOT v_rearmed_235047_b3 AND NOT v_retained_000454 AND NOT v_retained_001015
                AND NOT v_retained_003013 AND NOT v_retained_235008
                AND saved.batch=4 AND saved.usernames=p_requested_usernames
              UNION ALL
              SELECT FROM public.earlybird_standard_235047_scope(p_request_id) marked
              CROSS JOIN LATERAL public.earlybird_standard_235047_profile_batches(marked.source_request_id) saved
              WHERE v_rearmed_235047_b3 AND saved.batch=3 AND saved.usernames=p_requested_usernames$new$),
        (14,'public.analysis_v2_profile_repair_username_set(uuid,text)',
         $old$                AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)))$old$,
         $new$                AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)))
              OR (p_job_key='track:profiles:batch:3' AND public.earlybird_standard_235047_rearmed(p_request_id))$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature := entry.signature;
            definition := pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_235047_REARM_ROUTINE_DRIFT % %', entry.signature, entry.ordinal;
        END IF;
        definition := replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
