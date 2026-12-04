BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Pin the ordered 6 retained and 24 missing profiles to the original
-- settled Actor operation, and reuse its paid row for dataset-only reads.
CREATE FUNCTION public.earlybird_basic_001626_expected_profile_membership()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'collectedMembership','b799224c7a1d94832633cc75c532b727ed61e8e54e257164ef28dfa7441b37d9',
        'missingMembership','55d441ee8c3741b3934288b61e9fa2559d5b9238de2889c3a021e53040207ec4'
    );
$$;

CREATE FUNCTION public.earlybird_basic_001626_source_key(p_order uuid, p_source uuid)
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
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 00:16:26+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:16:27+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
          =('basic',3900,3900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(296,316)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND source.pipeline_version='v2' AND source.plan_access_mode_snapshot='production'
      AND source.selected_plan_id_snapshot='basic' AND source.error_message='AI_GENERATION_REQUEST_ERROR'
      AND source.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND source.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='basic' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(297,316)
      AND preflight.pii_scrubbed_at IS NOT NULL
      AND preflight.target_instagram_id='retained.'||substr(replace(preflight.id::text,'-',''),1,20)
      AND failure.error_code=source.error_message AND cleanup.completed_at IS NOT NULL
      AND failure.created_at>=timestamptz '2026-12-03 01:28:07+09'
      AND failure.created_at<timestamptz '2026-12-03 01:28:08+09'
      AND (names.job_key,names.status,names.attempt_count)=('track:private-names:batch:1','failed',1)
      AND attempt.stage='privateAccountName' AND attempt.attempt=1 AND attempt.status='rejected'
      AND attempt.terminalized_at IS NOT NULL AND NOT attempt.usage_complete
      AND attempt.prompt_version='private-account-name-v1' AND attempt.media_count=0
      AND operation.status='terminal_unavailable' AND operation.result_json IS NULL
      AND encode(sha256(convert_to(operation.operation_key,'UTF8')),'hex')
          ='d5c02c50352654738f1dce8ec06cf30afe5ad03004ff15bca006a60b46531f67'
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
           FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,30,30,30,30,1]
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.status='completed' AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))=3
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id)=11
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:0'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.job_key IN ('track:private-names:batch:0','track:profiles:batch:1','track:profiles:batch:2',
              'track:profiles:batch:3','track:profiles:batch:4','track:profiles:batch:5')
          AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL)=6
      AND EXISTS (
          SELECT FROM public.analysis_order_audit_bundles audit
          WHERE audit.request_id=source.id
            AND audit.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id)
            AND (audit.followers_declared,audit.followers_collected,audit.following_declared,audit.following_collected)
                =(297,295,316,315)
            AND (audit.public_total,audit.private_total,audit.target_post_count)=(151,133,4)
            AND (audit.target_comments_declared,audit.target_likes_declared)=(3,175)
      )
      AND (SELECT encode(sha256(convert_to(string_agg(
          t.topology_kind||'|'||t.batch||'|'||t.item_count||'|'||t.input_hash,
          chr(10) ORDER BY t.topology_kind,t.batch),'UTF8')),'hex')
        FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id=source.id)
        ='ffaaf12e6f828deea718c8759311675f9c3aeec357c62af1c82f207173378efb'
      AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
               OR j.status NOT IN ('completed','failed','cancelled')))
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id=source.id)=6
      AND (SELECT count(DISTINCT witness.value)
          FROM public.analysis_v2_provider_runs run
          JOIN (VALUES
            ('track:profiles:batch:0','f9bd61389137b12c15f0f443887c92fb85b1e3c030e57417671c48873ef7ab1a'),
            ('track:relationships:collect','499a800f7bbb002af4034e903d981b4a4a6fd9a74d2390a9e86f928365250607'),
            ('track:relationships:collect','b67d7516c5041ee981320326d6143cebb110007205a4939da6dda3874db15891'),
            ('track:target-evidence:collect','8f5ba2d3071357a31b9fff8ac18d56371d5de98460ce1ac7d22371ca24fcf1c2'),
            ('track:target-evidence:collect','5e64533c8060edad892b181fee82d4824b4e7dd0c8a85581e8b9cb001fdbf086'),
            ('track:target-evidence:collect','039924cecc0f8cf7aef8c8f08ab075d4fa498603fea7dda47256eaa86bf8a4a2')
          ) witness(job_key,value) ON witness.job_key=run.job_key
          AND witness.value=encode(sha256(convert_to(jsonb_build_array(run.operation_key,run.input_hash,
            run.actor_id,run.logical_provider,run.credential_slot,run.run_id,run.max_charge_usd,run.actual_usage_usd)::text,'UTF8')),'hex')
          WHERE run.request_id=source.id AND run.logical_provider='apify' AND run.credential_slot='secondary'
            AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
            AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL)=6
      AND EXISTS (
          SELECT FROM public.earlybird_basic_profile_shortfall_batches(source.id) batch
          CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
              'profile-fallback',ARRAY['profile-fallback-v2']||batch.usernames
          ) expected
          JOIN public.analysis_v2_provider_runs run
            ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
                =(source.id,'track:profiles:batch:0',expected.operation_key,expected.input_hash)
          WHERE batch.batch=0 AND run.status='aborted' AND run.actual_usage_usd=0.012
      );
$$;

CREATE FUNCTION public.earlybird_basic_001626_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT marker.order_id,marker.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) marker
    JOIN public.earlybird_orders paid ON paid.id=marker.order_id
    WHERE paid.plan_id='basic' AND paid.paid_at>=timestamptz '2026-12-03 00:16:26+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:16:27+09'
      AND (paid.target_followers_count,paid.target_following_count)=(296,316);
$$;

CREATE FUNCTION public.earlybird_basic_001626_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT run.*
    FROM public.earlybird_basic_001626_scope(p_request) scoped
    JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
    JOIN public.analysis_v2_dag_batch_topology current_topology
      ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch)=(p_request,'profile',0)
    JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) retained ON retained.batch=0
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
        ARRAY['profile-fallback-v2']||retained.usernames) expected
    JOIN public.analysis_v2_provider_runs run ON
       (run.request_id,run.job_key,run.operation_key,run.input_hash)=(scoped.source_request_id,p_job,p_operation,p_provider_hash)
    WHERE p_job='track:profiles:batch:0' AND (p_operation,p_provider_hash)=(expected.operation_key,expected.input_hash)
      AND job.status='processing' AND (job.lease_token,job.input_hash)=(p_claim,p_job_hash)
      AND job.lease_expires_at>statement_timestamp()
      AND job.claim_workload_role='paid' AND job.claim_contract_version=2
      AND (current_topology.input_hash,current_topology.item_count)=(retained.topology_hash,30)
      AND (run.logical_provider,run.credential_slot,run.actor_id,run.status)=
          ('apify','secondary','apify/instagram-profile-scraper','aborted')
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.actual_usage_usd=0.012 AND run.usage_reconciled_at IS NOT NULL
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

CREATE FUNCTION public.earlybird_basic_001626_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_001626_scope(p_request) scoped
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
        JOIN public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) retained
          ON p_job='track:profiles:batch:'||retained.batch
        JOIN public.analysis_v2_dag_batch_topology topology
          ON (topology.request_id,topology.topology_kind,topology.batch)=(p_request,'profile',retained.batch)
         AND (topology.input_hash,topology.item_count)=(retained.topology_hash,cardinality(retained.usernames))
        LEFT JOIN public.analysis_v2_profile_fetch_batches batch
          ON (batch.request_id,batch.job_key)=(p_request,p_job)
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
            ARRAY['profile-fallback-v2']||retained.usernames) original
        LEFT JOIN LATERAL (
            SELECT public.analysis_v2_profile_repair_username_set(p_request,p_job) AS usernames
            WHERE retained.batch=0
        ) missing ON true
        LEFT JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-repair',
            ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888']||missing.usernames) repair
          ON cardinality(missing.usernames)=24
        WHERE job.status='processing' AND job.lease_token=p_claim AND job.lease_expires_at>statement_timestamp()
          AND job.claim_workload_role='paid' AND job.claim_contract_version=2
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
          AND (
            (retained.batch BETWEEN 1 AND 5 AND EXISTS (
                SELECT FROM public.analysis_pipeline_jobs old
                WHERE (old.request_id,old.job_key,old.status,old.attempt_count)
                  =(scoped.source_request_id,p_job,'cancelled',0) AND old.first_started_at IS NULL
            ) AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd
            )=(original.operation_key,original.input_hash,'apify','apify/instagram-profile-scraper','secondary',
                cardinality(retained.usernames)*0.0026))
            OR (retained.batch=0 AND batch.requested_usernames=retained.usernames AND batch.fallback_completed_at IS NOT NULL
                AND batch.frozen_unresolved_usernames=missing.usernames
                AND public.earlybird_standard_235047_profile_membership(original.operation_key,missing.usernames)
                    =public.earlybird_basic_001626_expected_profile_membership()->>'missingMembership'
                AND 6=(SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes outcome
                    WHERE (outcome.request_id,outcome.job_key,outcome.attempt,outcome.source,outcome.status)
                      =(p_request,p_job,'fresh_apify','apify','success'))
                AND public.earlybird_standard_235047_profile_membership(original.operation_key,
                    ARRAY(SELECT outcome.username::text FROM public.analysis_v2_profile_fetch_outcomes outcome
                      WHERE (outcome.request_id,outcome.job_key,outcome.attempt,outcome.source,outcome.status)
                        =(p_request,p_job,'fresh_apify','apify','success') ORDER BY outcome.ordinal))
                    =public.earlybird_basic_001626_expected_profile_membership()->>'collectedMembership'
                AND EXISTS (
                    SELECT FROM public.earlybird_basic_001626_profile_receipt(
                        p_request,p_job,p_claim,job.input_hash,original.operation_key,original.input_hash
                    ) source WHERE source.run_id IS NOT NULL
                )
                AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes outcome
                    WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                      AND (outcome.attempt,outcome.source,outcome.status,outcome.failure_category,outcome.request_count)
                        =('fallback','apify','failed','incomplete',0)
                      AND outcome.username=ANY(missing.usernames))=24
                AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)
                  =(repair.operation_key,repair.input_hash,'apify','apify/instagram-scraper','secondary',0.06480))
          )
    );
$$;

CREATE FUNCTION public.earlybird_basic_001626_virgin_private_digest()
RETURNS text LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT 'ab5e647f3cb351f19350767fd6312af90ddf63d00ad39031fa860e735e6f8962';
$$;

CREATE FUNCTION public.earlybird_basic_001626_allows_private_batch_zero(
    p_request uuid,p_operation text,p_job text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_001626_scope(p_request) scoped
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
          AND encode(sha256(convert_to(p_operation,'UTF8')),'hex')
              =public.earlybird_basic_001626_virgin_private_digest()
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

REVOKE ALL ON FUNCTION public.earlybird_basic_001626_expected_profile_membership(),
    public.earlybird_basic_001626_source_key(uuid,uuid),public.earlybird_basic_001626_scope(uuid),
    public.earlybird_basic_001626_profile_receipt(uuid,text,uuid,text,text,text),
    public.earlybird_basic_001626_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric),
    public.earlybird_basic_001626_virgin_private_digest(),
    public.earlybird_basic_001626_allows_private_batch_zero(uuid,text,text)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    entry record;
    active_signature text;
    definition text;
    context constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    profile constant text:='public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)';
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        (1,'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
         $old$public.earlybird_standard_000454_source_key(p_order,p_source));$old$,
         $new$public.earlybird_standard_000454_source_key(p_order,p_source),
              public.earlybird_basic_001626_source_key(p_order,p_source));$new$),
        (2,'public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid)',
         $old$          AND (o.target_followers_count,o.target_following_count)=(386,313)
      )) OR NOT EXISTS ($old$,
         $new$          AND (o.target_followers_count,o.target_following_count)=(386,313)
          OR o.plan_id='basic' AND o.paid_at>=timestamptz '2026-12-03 00:16:26+09'
          AND o.paid_at<timestamptz '2026-12-03 00:16:27+09'
          AND (o.target_followers_count,o.target_following_count)=(296,316)
      )) OR NOT EXISTS ($new$),
        (3,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    ) ELSE EXISTS ($old$,
         $new$    )
    WHEN EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request))
    THEN public.earlybird_basic_001626_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    ) ELSE EXISTS ($new$),
        (4,context,
         $old$              AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id))$old$,
         $new$              AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id))
              AND NOT EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))$new$),
        (5,context,
         $old$        ) THEN '{"paidStandard000454AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$        ) THEN '{"paidStandard000454AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect' THEN coalesce((
            SELECT jsonb_build_object('paidBasic001626PrivateNameDigests',jsonb_build_array(
                public.earlybird_basic_001626_virgin_private_digest(),
                encode(sha256(convert_to(public.earlybird_basic_001626_source_key(scoped.order_id,scoped.source_request_id),
                    'UTF8')),'hex')
            ))
            FROM public.earlybird_basic_001626_scope(p_request_id) scoped
        ),'{}'::jsonb) ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:profiles:batch:0' AND EXISTS (
            SELECT FROM public.earlybird_basic_001626_scope(p_request_id)
        ) THEN '{"paidBasic001626AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (6,'public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)',
         $old$    FROM public.earlybird_standard_000454_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$old$,
         $new$    FROM public.earlybird_standard_000454_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object('runId',run_id)
        || public.earlybird_basic_001626_expected_profile_membership()
    FROM public.earlybird_basic_001626_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$new$),
        (7,profile,
         $old$    v_retained_000454 BOOLEAN;$old$,
         $new$    v_retained_000454 BOOLEAN;
    v_retained_001626 BOOLEAN;$new$),
        (8,profile,
         $old$    v_retained_000454 := p_job_key='track:profiles:batch:2'$old$,
         $new$    v_retained_001626 := p_job_key='track:profiles:batch:0'
        AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id));
    v_retained_000454 := p_job_key='track:profiles:batch:2'$new$),
        (9,profile,
         $old$v_retained_000454 OR v_retained_001015 OR v_retained_003013 OR v_retained_235008$old$,
         $new$v_retained_001626 OR v_retained_000454 OR v_retained_001015 OR v_retained_003013 OR v_retained_235008$new$),
        (10,profile,
         $old$        IF v_retained_000454 THEN$old$,
         $new$        IF v_retained_001626 THEN
            v_provider := public.earlybird_basic_001626_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            v_retained_collected := 6;
            v_retained_missing := 24;
            v_retained_membership := public.earlybird_basic_001626_expected_profile_membership();
        ELSIF v_retained_000454 THEN$new$),
        (11,profile,
         $old$AND NOT v_retained_000454 AND NOT v_retained_001015$old$,
         $new$AND NOT v_retained_001626 AND NOT v_retained_000454 AND NOT v_retained_001015$new$),
        (12,profile,
         $old$              WHERE v_retained_000454 AND saved.batch=2 AND saved.usernames=p_requested_usernames$old$,
         $new$              WHERE v_retained_000454 AND saved.batch=2 AND saved.usernames=p_requested_usernames
              UNION ALL
              SELECT FROM public.earlybird_basic_profile_shortfall_batches(v_provider.request_id) saved
              WHERE v_retained_001626 AND saved.batch=0 AND saved.usernames=p_requested_usernames$new$),
        (13,'public.analysis_v2_profile_repair_username_set(uuid,text)',
         $old$                AND EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id)))$old$,
         $new$                AND EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id)))
              OR (p_job_key='track:profiles:batch:0'
                AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id)))$new$),
        (14,'public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$        IF (p_job_key='track:private-names:batch:0'
            AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
            AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))$old$,
         $new$        IF p_job_key='track:private-names:batch:0'
           AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))
           AND (p_stage,encode(sha256(convert_to(p_operation_key,'UTF8')),'hex')) IS DISTINCT FROM
               ('privateAccountName',public.earlybird_basic_001626_virgin_private_digest())
        THEN RAISE EXCEPTION 'PAID_BASIC_001626_VIRGIN_PRIVATE_NAME_INPUT_DRIFT'; END IF;
        IF (p_job_key='track:private-names:batch:1'
            AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id)))
           OR (p_job_key='track:private-names:batch:0'
            AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
            AND NOT EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))
            AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))$new$),
        (15,'public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$        (p_job_key='track:private-names:batch:0' AND p_batch=0
            AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))$old$,
         $new$        (p_job_key='track:private-names:batch:1' AND p_batch=1
            AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id)))
        OR (p_job_key='track:private-names:batch:0' AND p_batch=0
            AND NOT EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))
            AND NOT EXISTS (SELECT FROM public.earlybird_standard_000454_scope(p_request_id)))$new$),
        (16,'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$        AND NOT public.earlybird_standard_000454_allows_private_batch_zero(p_request_id,p_operation_key,p_job_key)$old$,
         $new$        AND NOT public.earlybird_standard_000454_allows_private_batch_zero(p_request_id,p_operation_key,p_job_key)
        AND NOT public.earlybird_basic_001626_allows_private_batch_zero(p_request_id,p_operation_key,p_job_key)$new$),
        (17,'public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$            AND NOT public.earlybird_standard_000454_allows_private_batch_zero(
                v_run_id::UUID,v_operation_key,'track:private-names:batch:0')$old$,
         $new$            AND NOT public.earlybird_standard_000454_allows_private_batch_zero(
                v_run_id::UUID,v_operation_key,'track:private-names:batch:0')
            AND NOT public.earlybird_basic_001626_allows_private_batch_zero(
                v_run_id::UUID,v_operation_key,'track:private-names:batch:0')$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature := entry.signature;
            definition := pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_001626_ROUTINE_DRIFT %, %',entry.signature,entry.ordinal;
        END IF;
        definition := replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
