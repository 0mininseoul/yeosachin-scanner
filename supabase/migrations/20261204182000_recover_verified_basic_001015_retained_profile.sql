BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Bind the 29 parsed rows and the one missing candidate to the paid operation.
-- The old aborted receipt stays immutable and no replacement is authorized.
CREATE FUNCTION public.earlybird_basic_001015_expected_profile_membership()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'collectedMembership','98e3cfd8ad319457523ee21d0c08a3cdc92556119c01fa06051326f67b27a0aa',
        'missingMembership','5a54cf36c783df84a486d5ae050eefe02852cd74e8e897f9616007c90799794f'
    );
$$;

CREATE FUNCTION public.earlybird_basic_001015_source_key(p_order uuid, p_source uuid)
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
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 00:10:15+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:10:16+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
          =('basic',3900,3900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(386,313)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND source.pipeline_version='v2' AND source.plan_access_mode_snapshot='production'
      AND source.selected_plan_id_snapshot='basic' AND source.error_message='AI_GENERATION_REQUEST_ERROR'
      AND source.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND source.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='basic' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(386,313)
      AND preflight.pii_scrubbed_at IS NOT NULL
      AND failure.error_code=source.error_message AND cleanup.completed_at IS NOT NULL
      AND failure.created_at>=timestamptz '2026-12-03 01:29:16+09'
      AND failure.created_at<timestamptz '2026-12-03 01:29:17+09'
      AND (names.job_key,names.status,names.attempt_count)=('track:private-names:batch:0','failed',1)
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
          AND e.product_id=paid.expected_groble_product_id AND e.amount_krw=3900
          AND e.event_type='payment.completed' AND e.disposition='accepted')
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
          AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
              OR coalesce(e.refund_amount_krw,0)>0))
      AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate WHERE duplicate.payment_id=paid.payment_id AND duplicate.id<>paid.id)
      AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds hold WHERE hold.order_id=paid.id)
      AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=paid.id AND e.expires_at>statement_timestamp())
      AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
      AND (SELECT array_agg(cardinality(b.usernames) ORDER BY b.batch)
           FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,30,30,28]
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.status='completed' AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))=3
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:0'
          AND j.status='completed' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
           AND j.job_key IN ('track:profiles:batch:2','track:profiles:batch:3','track:private-names:batch:1')
           AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL
           AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs existing
               WHERE (existing.request_id,existing.job_key)=(j.request_id,j.job_key)))=3
      AND EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology t
           WHERE (t.request_id,t.topology_kind,t.batch,t.item_count)=(source.id,'private_name',1,31))
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:1'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND EXISTS (
          SELECT FROM public.analysis_order_audit_bundles audit
          WHERE audit.request_id=source.id
            AND audit.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id)
            AND (audit.followers_declared,audit.followers_collected,audit.following_declared,audit.following_collected)
                =(386,385,313,312)
            AND (audit.public_total,audit.private_total,audit.target_post_count)=(118,131,0)
            AND (audit.target_comments_declared,audit.target_likes_declared)=(0,0)
      )
      AND EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology t
           WHERE (t.request_id,t.topology_kind,t.batch,t.item_count)=(source.id,'private_name',0,100))
      AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
               OR j.status NOT IN ('completed','failed','cancelled')))
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id=source.id)=5
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run
          WHERE run.request_id=source.id AND run.logical_provider='apify' AND run.credential_slot='secondary'
            AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
            AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
            AND (run.job_key,split_part(run.operation_key,':',1),run.actor_id,run.status,run.actual_usage_usd,run.max_charge_usd,
                 encode(extensions.digest(run.run_id,'sha256'),'hex')) IN (
                ('track:relationships:collect','relationship-followers','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded',0.25025,0.3281,
                 '0fc942f08f5670b7e1b027f1544f7c2054c978042b8df60cfe145cb3a009e453'),
                ('track:relationships:collect','relationship-following','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded',0.2028,0.26605,
                 '5e9a2085d2fc3c0b34b7ae1bdcc2cc8a90b9eaf3a3d23b89490d693957ac4399'),
                ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper','succeeded',0.002,0.0026,
                 '9a40a2d7ba0592c16d4f97b23f5e6695193b0ee0347a11c60442ac9e0dbc30b8'),
                ('track:profiles:batch:0','profile-fallback','apify/instagram-profile-scraper','succeeded',0.06,0.078,
                 '99b6a50e9de8b9b70f9cad947d394e2dad2d397cdd8465d0c4635fe973ab403a'),
                ('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','aborted',0.058,0.078,
                 'b59deaa090416b76135740ceaf260a6052d2df0b49850bd78df67a4f2643f8bd')))=5
      AND (SELECT count(*) FROM public.earlybird_basic_profile_shortfall_batches(source.id) batch
          CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
              'profile-fallback',ARRAY['profile-fallback-v2']||batch.usernames
          ) expected
          JOIN public.analysis_v2_provider_runs run
            ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
                =(source.id,'track:profiles:batch:'||batch.batch,expected.operation_key,expected.input_hash)
          WHERE batch.batch IN (0,1)
            AND (batch.batch,run.input_hash) IN (
                (0,'8527894f90f1b8f6ac7d42b8927ce20361537760ed6152905d7816a3b16a7147'),
                (1,'ccb70b612d4ac01ec87b5e358d893b7db580fc7b390a739df0e5883f7b07df27')))=2;
$$;

CREATE FUNCTION public.earlybird_basic_001015_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT marker.order_id,marker.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) marker
    JOIN public.earlybird_orders paid ON paid.id=marker.order_id
    WHERE paid.plan_id='basic' AND paid.paid_at>=timestamptz '2026-12-03 00:10:15+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:10:16+09'
      AND (paid.target_followers_count,paid.target_following_count)=(386,313);
$$;

CREATE FUNCTION public.earlybird_basic_001015_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT run.*
    FROM public.earlybird_basic_001015_scope(p_request) scoped
    JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
    JOIN public.analysis_v2_dag_batch_topology current_topology
      ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch)=(p_request,'profile',1)
    JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) retained ON retained.batch=1
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
        ARRAY['profile-fallback-v2']||retained.usernames) expected
    JOIN public.analysis_v2_provider_runs run ON
       (run.request_id,run.job_key,run.operation_key,run.input_hash)=(scoped.source_request_id,p_job,p_operation,p_provider_hash)
    WHERE p_job='track:profiles:batch:1' AND (p_operation,p_provider_hash)=(expected.operation_key,expected.input_hash)
      AND job.status='processing' AND (job.lease_token,job.input_hash)=(p_claim,p_job_hash)
      AND job.lease_expires_at>statement_timestamp()
      AND job.claim_workload_role='paid' AND job.claim_contract_version=2
      AND (current_topology.input_hash,current_topology.item_count)=(retained.topology_hash,30)
      AND (run.logical_provider,run.credential_slot,run.actor_id,run.status)=
          ('apify','secondary','apify/instagram-profile-scraper','aborted')
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.actual_usage_usd=0.058 AND run.max_charge_usd=0.078 AND run.usage_reconciled_at IS NOT NULL
      AND encode(extensions.digest(run.run_id,'sha256'),'hex')=
          'b59deaa090416b76135740ceaf260a6052d2df0b49850bd78df67a4f2643f8bd'
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

-- Only the two originally untouched public batches can create an Actor run.
-- The existing adopted-provider resolver consumes succeeded B0, and B1 goes
-- through the exact retained reader above. Neither can fall through to a POST.
CREATE FUNCTION public.earlybird_basic_001015_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_001015_scope(p_request) scoped
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
        JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) retained
          ON p_job='track:profiles:batch:'||retained.batch AND retained.batch IN (2,3)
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

-- The original second private batch was never sent. Only a currently claimed
-- native scheduler operation for the same 31-member topology may reserve it.
CREATE FUNCTION public.earlybird_basic_001015_allows_private_batch_one(
    p_request uuid,p_operation text,p_job text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_001015_scope(p_request) scoped
        JOIN public.analysis_pipeline_jobs original
          ON (original.request_id,original.job_key)=(scoped.source_request_id,p_job)
        JOIN public.analysis_pipeline_jobs current_job
          ON (current_job.request_id,current_job.job_key)=(p_request,p_job)
        JOIN public.analysis_v2_dag_batch_topology retained
          ON (retained.request_id,retained.topology_kind,retained.batch)=(scoped.source_request_id,'private_name',1)
        JOIN public.analysis_v2_dag_batch_topology current_topology
          ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch)=(p_request,'private_name',1)
        JOIN public.analysis_v2_scheduler_operations operation
          ON (operation.request_id,operation.job_key,operation.operation_key)=(p_request,p_job,p_operation)
        WHERE p_job='track:private-names:batch:1'
          AND (original.status,original.attempt_count)=('cancelled',0) AND original.first_started_at IS NULL
          AND (current_topology.input_hash,current_topology.item_count)=(retained.input_hash,31)
          AND current_job.status='processing' AND current_job.claim_workload_role='paid'
          AND current_job.claim_contract_version=2 AND current_job.lease_expires_at>statement_timestamp()
          AND (operation.stage,operation.status)=('privateAccountName','claimed')
          AND operation.lease_expires_at>statement_timestamp()
          AND p_operation ~ '^private-account-name:[a-f0-9]{64}$'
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

REVOKE ALL ON FUNCTION public.earlybird_basic_001015_expected_profile_membership(),
    public.earlybird_basic_001015_source_key(uuid,uuid),
    public.earlybird_basic_001015_scope(uuid),
    public.earlybird_basic_001015_profile_receipt(uuid,text,uuid,text,text,text),
    public.earlybird_basic_001015_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric),
    public.earlybird_basic_001015_allows_private_batch_one(uuid,text,text)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    entry record;
    active_signature text;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        (1,'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
         $old$public.earlybird_basic_003013_source_key(p_order,p_source));$old$,
         $new$public.earlybird_basic_003013_source_key(p_order,p_source),
              public.earlybird_basic_001015_source_key(p_order,p_source));$new$),
        (2,'public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid)',
         $old$          AND (o.target_followers_count,o.target_following_count)=(154,134)
      )) OR NOT EXISTS ($old$,
         $new$          AND (o.target_followers_count,o.target_following_count)=(154,134)
          OR o.plan_id='basic' AND o.paid_at>=timestamptz '2026-12-03 00:10:15+09'
          AND o.paid_at<timestamptz '2026-12-03 00:10:16+09'
          AND (o.target_followers_count,o.target_following_count)=(386,313)
      )) OR NOT EXISTS ($new$),
        (3,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    ) ELSE EXISTS ($old$,
         $new$    )
    WHEN EXISTS (SELECT FROM public.earlybird_basic_001015_scope(p_request))
    THEN public.earlybird_basic_001015_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    ) ELSE EXISTS ($new$),
        (4,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$                CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id))$old$,
         $new$                CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_001015_scope(p_request_id))
                     THEN 'paidBasic001015PrivateNameKey'
                     WHEN EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id))$new$),
        (5,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        ) THEN '{"paidBasic003013AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$        ) THEN '{"paidBasic003013AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:profiles:batch:1' AND EXISTS (
            SELECT FROM public.earlybird_basic_001015_scope(p_request_id)
        ) THEN '{"paidBasic001015AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (6,'public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)',
         $old$    FROM public.earlybird_basic_003013_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$old$,
         $new$    FROM public.earlybird_basic_003013_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object('runId',run_id,'datasetSha','2b93b718ec931bab3644ded8f070829fb4cb7b9ca634b53a9bde6b5d0b9df5f0')
        || public.earlybird_basic_001015_expected_profile_membership()
    FROM public.earlybird_basic_001015_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$new$),
        (7,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_retained_003013 BOOLEAN;$old$,
         $new$    v_retained_003013 BOOLEAN;
    v_retained_001015 BOOLEAN;$new$),
        (8,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_retained_003013 OR v_retained_235008 OR (p_job_key='track:profiles:batch:4'$old$,
         $new$    v_retained_001015 := p_job_key='track:profiles:batch:1'
        AND EXISTS (SELECT FROM public.earlybird_basic_001015_scope(p_request_id));
    IF v_retained_001015 OR v_retained_003013 OR v_retained_235008 OR (p_job_key='track:profiles:batch:4'$new$),
        (9,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        IF v_retained_003013 THEN$old$,
         $new$        IF v_retained_001015 THEN
            v_provider := public.earlybird_basic_001015_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            v_retained_collected := 29;
            v_retained_missing := 1;
            v_retained_membership := public.earlybird_basic_001015_expected_profile_membership();
        ELSIF v_retained_003013 THEN$new$),
        (10,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE NOT v_retained_003013 AND NOT v_retained_235008$old$,
         $new$              WHERE NOT v_retained_001015 AND NOT v_retained_003013 AND NOT v_retained_235008$new$),
        (11,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE v_retained_003013 AND saved.batch=1 AND saved.usernames=p_requested_usernames$old$,
         $new$              WHERE (v_retained_003013 OR v_retained_001015)
                AND saved.batch=1 AND saved.usernames=p_requested_usernames$new$),
        (12,'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$        AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
    THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;$old$,
         $new$        AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
        AND NOT public.earlybird_basic_001015_allows_private_batch_one(p_request_id,p_operation_key,p_job_key)
    THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;$new$),
        (13,'public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$            AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(v_run_id::UUID))
        THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;$old$,
         $new$            AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(v_run_id::UUID))
            AND NOT public.earlybird_basic_001015_allows_private_batch_one(
                v_run_id::UUID,v_operation_key,'track:private-names:batch:1')
        THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature := entry.signature;
            definition := pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_001015_ROUTINE_DRIFT %, %',entry.signature,entry.ordinal;
        END IF;
        definition := replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
