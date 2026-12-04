BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Bind the 29 parsed rows and the one missing candidate to the paid operation.
-- The old aborted receipt stays immutable and no replacement is authorized.
CREATE FUNCTION public.earlybird_standard_000454_expected_profile_membership()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'collectedMembership','8d3f581660a09fa09ad93677e52c8eb50512f931897311117a8ad1b83678d2d3',
        'missingMembership','1fc8324ce0e99ea74a4d3f03c117557b18e979318af49e3300dcca4ebc921106'
    );
$$;

CREATE FUNCTION public.earlybird_standard_000454_source_key(p_order uuid, p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT operation.operation_key::text
    FROM public.earlybird_orders paid
    JOIN public.users owner ON owner.id=paid.user_id AND owner.lifecycle='active'
    JOIN public.analysis_requests source ON source.id=p_source AND source.user_id=paid.user_id
    JOIN public.analysis_preflights preflight ON preflight.id=source.preflight_id AND preflight.user_id=paid.user_id
    JOIN public.analysis_v2_failure_receipts failure ON failure.request_id=source.id
    JOIN public.analysis_v2_provider_cleanup_intents cleanup
      ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
       = (failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
    JOIN public.analysis_pipeline_jobs names
      ON (names.request_id,names.job_key,names.input_hash)=(source.id,failure.failed_job_key,failure.failed_job_input_hash)
    JOIN public.analysis_v2_ai_attempts attempt ON attempt.request_id=source.id AND attempt.job_key=names.job_key
    JOIN public.analysis_v2_scheduler_operations operation
      ON (operation.request_id,operation.job_key,operation.operation_key,operation.stage)
       = (attempt.request_id,attempt.job_key,attempt.operation_key,attempt.stage)
    JOIN public.vertex_ai_budget_reservations budget
      ON budget.run_id=source.id::text AND budget.operation_key=operation.operation_key
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 00:04:54+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:04:55+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
          =('standard',6900,6900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(630,255)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND source.pipeline_version='v2' AND source.plan_access_mode_snapshot='production'
      AND source.selected_plan_id_snapshot='standard' AND source.error_message='AI_GENERATION_REQUEST_ERROR'
      AND source.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND source.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='standard' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(630,255)
      AND preflight.pii_scrubbed_at IS NOT NULL
      AND failure.error_code=source.error_message AND cleanup.completed_at IS NOT NULL
      AND failure.created_at>=timestamptz '2026-12-03 01:24:00+09'
      AND failure.created_at<timestamptz '2026-12-03 01:24:01+09'
      AND (names.job_key,names.status,names.attempt_count)=('track:private-names:batch:1','failed',1)
      AND attempt.stage='privateAccountName' AND attempt.attempt=1 AND attempt.status='rejected'
      AND attempt.terminalized_at IS NOT NULL AND NOT attempt.usage_complete
      AND attempt.prompt_version='private-account-name-v1' AND attempt.media_count=0
      AND operation.status='terminal_unavailable' AND operation.result_json IS NULL
      AND operation.lease_expires_at<=statement_timestamp()
      AND budget.state='settled' AND budget.usage_unknown AND budget.actual_cost_usd IS NULL
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts x WHERE x.request_id=source.id)=1
      AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations x WHERE x.request_id=source.id)=1
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations x WHERE x.run_id=source.id::text)=1
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints x WHERE x.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_outcomes x WHERE x.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_relationship_sides x WHERE x.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests x WHERE x.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_results x WHERE x.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries x WHERE x.request_id=source.id)
      AND EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.order_id=paid.id AND e.payment_id=paid.payment_id
          AND e.product_id=paid.expected_groble_product_id AND e.amount_krw=6900
          AND e.event_type='payment.completed' AND e.disposition='accepted')
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
          AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
              OR coalesce(e.refund_amount_krw,0)>0))
      AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate WHERE duplicate.payment_id=paid.payment_id AND duplicate.id<>paid.id)
      AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds hold WHERE hold.order_id=paid.id)
      AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=paid.id AND e.expires_at>statement_timestamp())
      AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
      AND (SELECT array_agg(cardinality(b.usernames) ORDER BY b.batch)
           FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,30,30,30,3]
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.status='completed' AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))=3
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
           AND j.job_key IN ('track:profiles:batch:0','track:profiles:batch:1','track:profiles:batch:3',
               'track:profiles:batch:4','track:private-names:batch:0')
           AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL
           AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs existing
               WHERE (existing.request_id,existing.job_key)=(j.request_id,j.job_key)))=5
      AND EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology t
           WHERE (t.request_id,t.topology_kind,t.batch,t.item_count)=(source.id,'private_name',1,6))
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:2'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND EXISTS (
          SELECT FROM public.analysis_order_audit_bundles audit
          WHERE audit.request_id=source.id
            AND audit.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id)
            AND (audit.followers_declared,audit.followers_collected,audit.following_declared,audit.following_collected)
                =(630,629,255,255)
            AND (audit.public_total,audit.private_total,audit.target_post_count)=(123,106,6)
            AND (audit.target_comments_declared,audit.target_likes_declared)=(0,50)
      )
      AND EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology t
           WHERE (t.request_id,t.topology_kind,t.batch,t.item_count)=(source.id,'private_name',0,100))
      AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
               OR j.status NOT IN ('completed','failed','cancelled')))
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id=source.id)=6
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run
          WHERE run.request_id=source.id AND run.logical_provider='apify' AND run.credential_slot='secondary'
            AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
            AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
            AND (run.job_key,split_part(run.operation_key,':',1),run.actor_id,run.status,run.actual_usage_usd,run.max_charge_usd,
                 encode(extensions.digest(run.run_id,'sha256'),'hex')) IN (
                ('track:relationships:collect','relationship-followers','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded',0.40885,0.5355,
                 'd4df2d59f5f982bc716a19623be7c4f93e1888031f0f79df1b0f74af9e1055c4'),
                ('track:relationships:collect','relationship-following','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded',0.16575,0.21675,
                 '7ebb3cfe102b9dd995740ce90332030b4e518a2547cb248537381c8c47adba37'),
                ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper','succeeded',0.002,0.0026,
                 '8d217c8b19aeb351a2f046bfb5a57c02604dcec8f8483fd290a20c75e74c4875'),
                ('track:target-evidence:collect','target-comments','apify/instagram-comment-scraper','succeeded',0.0126,0.234,
                 'e144304060a02efd76eaf88093214a598e3a47e4dd6293c4bb580ce8a033859c'),
                ('track:target-evidence:collect','target-likers','datadoping/instagram-likes-scraper','succeeded',0.1209,0.93,
                 'e0f7af13440f0822a6afe7ba1f26c4a970f98130d42b5bb41c456b208a602714'),
                ('track:profiles:batch:2','profile-fallback','apify/instagram-profile-scraper','aborted',0.058,0.078,
                 '2741c457460cf3e306852a809850bb5ba06777c058d2369ae1fe2276648c5270')))=6
      AND EXISTS (SELECT FROM public.earlybird_basic_profile_shortfall_batches(source.id) batch
          CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
              'profile-fallback',ARRAY['profile-fallback-v2']||batch.usernames
          ) expected
          JOIN public.analysis_v2_provider_runs run
            ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
                =(source.id,'track:profiles:batch:2',expected.operation_key,expected.input_hash)
          WHERE batch.batch=2
            AND run.input_hash='3c7113b2f85f11e4b0d370474d6876fe665a083b8355f8d69b0cc2bb5640e873');
$$;

CREATE FUNCTION public.earlybird_standard_000454_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT marker.order_id,marker.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) marker
    JOIN public.earlybird_orders paid ON paid.id=marker.order_id
    WHERE paid.plan_id='standard' AND paid.paid_at>=timestamptz '2026-12-03 00:04:54+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:04:55+09'
      AND (paid.target_followers_count,paid.target_following_count)=(630,255);
$$;

CREATE FUNCTION public.earlybird_standard_000454_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT run.*
    FROM public.earlybird_standard_000454_scope(p_request) scoped
    JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
    JOIN public.analysis_v2_dag_batch_topology current_topology
      ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch)=(p_request,'profile',2)
    JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) retained ON retained.batch=2
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
        ARRAY['profile-fallback-v2']||retained.usernames) expected
    JOIN public.analysis_v2_provider_runs run ON
       (run.request_id,run.job_key,run.operation_key,run.input_hash)=(scoped.source_request_id,p_job,p_operation,p_provider_hash)
    WHERE p_job='track:profiles:batch:2' AND (p_operation,p_provider_hash)=(expected.operation_key,expected.input_hash)
      AND job.status='processing' AND (job.lease_token,job.input_hash)=(p_claim,p_job_hash)
      AND job.lease_expires_at>statement_timestamp()
      AND job.claim_workload_role='paid' AND job.claim_contract_version=2
      AND (current_topology.input_hash,current_topology.item_count)=(retained.topology_hash,30)
      AND (run.logical_provider,run.credential_slot,run.actor_id,run.status)=
          ('apify','secondary','apify/instagram-profile-scraper','aborted')
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.actual_usage_usd=0.058 AND run.max_charge_usd=0.078 AND run.usage_reconciled_at IS NOT NULL
      AND encode(extensions.digest(run.run_id,'sha256'),'hex')=
          '2741c457460cf3e306852a809850bb5ba06777c058d2369ae1fe2276648c5270'
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

-- Only the four untouched public batches may create provider runs.
-- B2's aborted settled receipt is read-only, with no alternate Actor exit.
CREATE FUNCTION public.earlybird_standard_000454_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_000454_scope(p_request) scoped
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
        JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) retained
          ON p_job='track:profiles:batch:'||retained.batch AND retained.batch IN (0,1,3,4)
        JOIN public.analysis_v2_dag_batch_topology topology
          ON (topology.request_id,topology.topology_kind,topology.batch)=(p_request,'profile',retained.batch)
         AND (topology.input_hash,topology.item_count)=(retained.topology_hash,cardinality(retained.usernames))
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
            ARRAY['profile-fallback-v2']||retained.usernames) expected
        WHERE job.status='processing' AND job.lease_token=p_claim AND job.lease_expires_at>statement_timestamp()
          AND job.claim_workload_role='paid' AND job.claim_contract_version=2
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
          AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)=(
              expected.operation_key,expected.input_hash,'apify','apify/instagram-profile-scraper','secondary',
              cardinality(retained.usernames)*0.0026)
    );
$$;

-- Permit one ordinary first private-name stage for the exact untouched roster.
-- The six-member original second batch remains fenced from model and budget.
CREATE FUNCTION public.earlybird_standard_000454_private_batch_zero_key()
RETURNS text LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT 'private-account-name:'||'2d72affc70dae430b4ea709d7d7db2bb50809b797c47aebe11cc9e6de28a0ee6';
$$;

CREATE FUNCTION public.earlybird_standard_000454_allows_private_batch_zero(
    p_request uuid,p_operation text,p_job text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_000454_scope(p_request) scoped
        JOIN public.analysis_pipeline_jobs original
          ON (original.request_id,original.job_key)=(scoped.source_request_id,p_job)
        JOIN public.analysis_pipeline_jobs current_job
          ON (current_job.request_id,current_job.job_key)=(p_request,p_job)
        JOIN public.analysis_v2_dag_batch_topology retained
          ON (retained.request_id,retained.topology_kind,retained.batch)=(scoped.source_request_id,'private_name',0)
        JOIN public.analysis_v2_dag_batch_topology current_topology
          ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch)=(p_request,'private_name',0)
        JOIN public.analysis_v2_scheduler_operations operation
          ON (operation.request_id,operation.job_key,operation.operation_key)=(p_request,p_job,p_operation)
        WHERE p_job='track:private-names:batch:0'
          AND (original.status,original.attempt_count)=('cancelled',0) AND original.first_started_at IS NULL
          AND (current_topology.input_hash,current_topology.item_count)=(retained.input_hash,100)
          AND current_job.status='processing' AND current_job.claim_workload_role='paid'
          AND current_job.claim_contract_version=2 AND current_job.lease_expires_at>statement_timestamp()
          AND (operation.stage,operation.status)=('privateAccountName','claimed')
          AND operation.lease_expires_at>statement_timestamp()
          AND p_operation=public.earlybird_standard_000454_private_batch_zero_key()
          AND NOT EXISTS (
              SELECT FROM public.analysis_v2_ai_attempts a
              WHERE a.request_id=scoped.source_request_id AND (a.job_key=p_job OR a.operation_key=p_operation)
          )
          AND NOT EXISTS (
              SELECT FROM public.vertex_ai_budget_reservations b
              WHERE b.run_id=scoped.source_request_id::text AND b.operation_key=p_operation
          )
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_000454_expected_profile_membership(),
    public.earlybird_standard_000454_source_key(uuid,uuid),
    public.earlybird_standard_000454_scope(uuid),
    public.earlybird_standard_000454_profile_receipt(uuid,text,uuid,text,text,text),
    public.earlybird_standard_000454_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric),
    public.earlybird_standard_000454_private_batch_zero_key(),
    public.earlybird_standard_000454_allows_private_batch_zero(uuid,text,text)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    entry record;
    active_signature text;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        (1,'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
         $old$public.earlybird_basic_001015_source_key(p_order,p_source));$old$,
         $new$public.earlybird_basic_001015_source_key(p_order,p_source),
              public.earlybird_standard_000454_source_key(p_order,p_source));$new$),
        (2,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    ) ELSE EXISTS ($old$,
         $new$    )
    WHEN EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request))
    THEN public.earlybird_standard_000454_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    ) ELSE EXISTS ($new$),
        (3,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$            WHERE NOT EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id))$old$,
         $new$            WHERE NOT EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id))
              AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id))$new$),
        (4,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        ) THEN '{"paidBasic001015AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$        ) THEN '{"paidBasic001015AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect' THEN coalesce((
            SELECT jsonb_build_object('paidStandard000454PrivateNameKeys',jsonb_build_array(
                public.earlybird_standard_000454_private_batch_zero_key(),
                public.earlybird_standard_000454_source_key(scoped.order_id,scoped.source_request_id)
            ))
            FROM public.earlybird_standard_000454_scope(p_request_id) scoped
        ),'{}'::jsonb) ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:profiles:batch:2' AND EXISTS (
            SELECT FROM public.earlybird_standard_000454_scope(p_request_id)
        ) THEN '{"paidStandard000454AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (5,'public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)',
         $old$    FROM public.earlybird_basic_001015_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$old$,
         $new$    FROM public.earlybird_basic_001015_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object('runId',run_id,'datasetSha','e5247e96100b3c5149cdb80d95a4f1e1454ebd1efef3518a883eb1483f5f147e')
        || public.earlybird_standard_000454_expected_profile_membership()
    FROM public.earlybird_standard_000454_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$new$),
        (6,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_retained_001015 BOOLEAN;$old$,
         $new$    v_retained_001015 BOOLEAN;
    v_retained_000454 BOOLEAN;$new$),
        (7,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_retained_001015 OR v_retained_003013 OR v_retained_235008 OR (p_job_key='track:profiles:batch:4'$old$,
         $new$    v_retained_000454 := p_job_key='track:profiles:batch:2'
        AND EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id));
    IF v_retained_000454 OR v_retained_001015 OR v_retained_003013 OR v_retained_235008
        OR (p_job_key='track:profiles:batch:4'$new$),
        (8,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        IF v_retained_001015 THEN$old$,
         $new$        IF v_retained_000454 THEN
            v_provider := public.earlybird_standard_000454_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            v_retained_collected := 29;
            v_retained_missing := 1;
            v_retained_membership := public.earlybird_standard_000454_expected_profile_membership();
        ELSIF v_retained_001015 THEN$new$),
        (9,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE NOT v_retained_001015 AND NOT v_retained_003013 AND NOT v_retained_235008$old$,
         $new$              WHERE NOT v_retained_000454 AND NOT v_retained_001015
                AND NOT v_retained_003013 AND NOT v_retained_235008$new$),
        (10,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$                AND saved.batch=1 AND saved.usernames=p_requested_usernames$old$,
         $new$                AND saved.batch=1 AND saved.usernames=p_requested_usernames
              UNION ALL
              SELECT FROM public.earlybird_basic_profile_shortfall_batches(v_provider.request_id) saved
              WHERE v_retained_000454 AND saved.batch=2 AND saved.usernames=p_requested_usernames$new$),
        (11,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_retained_abort THEN
        -- Seal the same Dataset's omitted subset once.$old$,
         $new$    IF v_retained_abort AND NOT v_retained_000454 THEN
        -- Seal the same Dataset's omitted subset once.$new$),
        (12,'public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$        IF p_job_key='track:private-names:batch:0'
           AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id)) THEN$old$,
         $new$        IF p_job_key='track:private-names:batch:0'
           AND EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id))
           AND (p_stage,p_operation_key) IS DISTINCT FROM
               ('privateAccountName',public.earlybird_standard_000454_private_batch_zero_key())
        THEN RAISE EXCEPTION 'PAID_STANDARD_000454_VIRGIN_PRIVATE_NAME_INPUT_DRIFT'; END IF;
        IF (p_job_key='track:private-names:batch:0'
            AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
            AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))
           OR (p_job_key='track:private-names:batch:1'
               AND EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id))) THEN$new$),
        (13,'public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$    IF p_source='safe_fallback' AND p_job_key='track:private-names:batch:0' AND p_batch=0 THEN$old$,
         $new$    IF p_source='safe_fallback' AND (
        (p_job_key='track:private-names:batch:0' AND p_batch=0
            AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))
        OR (p_job_key='track:private-names:batch:1' AND p_batch=1
            AND EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))
    ) THEN$new$),
        (14,'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$        AND NOT public.earlybird_basic_001015_allows_private_batch_one(p_request_id,p_operation_key,p_job_key)$old$,
         $new$        AND NOT public.earlybird_basic_001015_allows_private_batch_one(p_request_id,p_operation_key,p_job_key)
        AND NOT public.earlybird_standard_000454_allows_private_batch_zero(p_request_id,p_operation_key,p_job_key)$new$),
        (15,'public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$                v_run_id::UUID,v_operation_key,'track:private-names:batch:1')
        THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;$old$,
         $new$                v_run_id::UUID,v_operation_key,'track:private-names:batch:1')
            AND NOT public.earlybird_standard_000454_allows_private_batch_zero(
                v_run_id::UUID,v_operation_key,'track:private-names:batch:0')
        THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature := entry.signature;
            definition := pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_000454_ROUTINE_DRIFT %, %',entry.signature,entry.ordinal;
        END IF;
        definition := replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
