BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Bind both ordered groups to the original profile operation. An independent
-- read of the entire settled Actor dataset found no rows for this batch.
CREATE FUNCTION public.earlybird_basic_003013_expected_profile_membership()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'collectedMembership','96f3f9fed1157e0dba4e6dbeafbd7058d28351cea09fbf7087838ab4151eeefe',
        'missingMembership','ccd1c376c9605181d0837c38392bbd6f14619c34507c3ec75a3b1634850fb212'
    );
$$;

CREATE FUNCTION public.earlybird_basic_003013_source_key(p_order uuid, p_source uuid)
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
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 00:30:13+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:30:14+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
          =('basic',3900,3900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(154,134)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND source.pipeline_version='v2' AND source.plan_access_mode_snapshot='production'
      AND source.selected_plan_id_snapshot='basic' AND source.error_message='AI_GENERATION_REQUEST_ERROR'
      AND source.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND source.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='basic' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(154,134)
      AND preflight.pii_scrubbed_at IS NOT NULL
      AND failure.error_code=source.error_message AND cleanup.completed_at IS NOT NULL
      AND failure.created_at>=timestamptz '2026-12-03 01:53:07+09'
      AND failure.created_at<timestamptz '2026-12-03 01:53:08+09'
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
           FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,21]
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.status='completed' AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))=3
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:0'
          AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs existing
              WHERE (existing.request_id,existing.job_key)=(j.request_id,j.job_key)))
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:1'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND EXISTS (
          SELECT FROM public.analysis_order_audit_bundles audit
          WHERE audit.request_id=source.id
            AND audit.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id)
            AND (audit.followers_declared,audit.followers_collected,audit.following_declared,audit.following_collected)
                =(154,153,134,134)
            AND (audit.public_total,audit.private_total,audit.target_post_count)=(51,50,1)
            AND (audit.target_comments_declared,audit.target_likes_declared)=(7,103)
      )
      AND EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology t
           WHERE (t.request_id,t.topology_kind,t.batch,t.item_count)=(source.id,'private_name',0,50))
      AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
               OR j.status NOT IN ('completed','failed','cancelled')))
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id=source.id)=6
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run
          WHERE run.request_id=source.id AND run.logical_provider='apify' AND run.credential_slot='secondary'
            AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
            AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
            AND (run.job_key,split_part(run.operation_key,':',1),run.actor_id,run.status) IN (
                ('track:relationships:collect','relationship-followers','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded'),
                ('track:relationships:collect','relationship-following','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded'),
                ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper','succeeded'),
                ('track:target-evidence:collect','target-comments','apify/instagram-comment-scraper','succeeded'),
                ('track:target-evidence:collect','target-likers','datadoping/instagram-likes-scraper','succeeded'),
                ('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','aborted')))=6
      AND EXISTS (
          SELECT FROM public.earlybird_basic_profile_shortfall_batches(source.id) batch
          CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
              'profile-fallback',ARRAY['profile-fallback-v2']||batch.usernames
          ) expected
          JOIN public.analysis_v2_provider_runs run
            ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
                =(source.id,'track:profiles:batch:1',expected.operation_key,expected.input_hash)
          WHERE batch.batch=1 AND run.status='aborted' AND run.actual_usage_usd=0
            AND public.earlybird_standard_235047_profile_membership(expected.operation_key,'{}'::text[])
                =public.earlybird_basic_003013_expected_profile_membership()->>'collectedMembership'
            AND public.earlybird_standard_235047_profile_membership(expected.operation_key,batch.usernames)
                =public.earlybird_basic_003013_expected_profile_membership()->>'missingMembership'
      );
$$;

CREATE FUNCTION public.earlybird_basic_003013_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT marker.order_id,marker.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) marker
    JOIN public.earlybird_orders paid ON paid.id=marker.order_id
    WHERE paid.plan_id='basic' AND paid.paid_at>=timestamptz '2026-12-03 00:30:13+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:30:14+09'
      AND (paid.target_followers_count,paid.target_following_count)=(154,134);
$$;

CREATE FUNCTION public.earlybird_basic_003013_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT run.*
    FROM public.earlybird_basic_003013_scope(p_request) scoped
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
      AND (current_topology.input_hash,current_topology.item_count)=(retained.topology_hash,21)
      AND (run.logical_provider,run.credential_slot,run.actor_id,run.status)=
          ('apify','secondary','apify/instagram-profile-scraper','aborted')
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.actual_usage_usd=0 AND run.usage_reconciled_at IS NOT NULL
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

CREATE FUNCTION public.earlybird_basic_003013_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_003013_scope(p_request) scoped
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
            WHERE retained.batch=1
        ) missing ON true
        LEFT JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-repair',
            ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888']||missing.usernames) repair
          ON cardinality(missing.usernames)=21
        WHERE job.status='processing' AND job.lease_token=p_claim AND job.lease_expires_at>statement_timestamp()
          AND job.claim_workload_role='paid' AND job.claim_contract_version=2
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
          AND (
            (retained.batch=0 AND (
                p_key,p_hash,p_provider,p_actor,p_slot,p_usd
            )=(original.operation_key,original.input_hash,'apify','apify/instagram-profile-scraper','secondary',0.078))
            OR (retained.batch=1 AND batch.requested_usernames=retained.usernames AND batch.fallback_completed_at IS NOT NULL
                AND batch.frozen_unresolved_usernames=missing.usernames
                AND public.earlybird_standard_235047_profile_membership(original.operation_key,missing.usernames)
                    =public.earlybird_basic_003013_expected_profile_membership()->>'missingMembership'
                AND NOT EXISTS (
                    SELECT FROM public.analysis_v2_profile_fetch_outcomes outcome
                    WHERE (outcome.request_id,outcome.job_key,outcome.attempt)=(p_request,p_job,'fresh_apify')
                      AND outcome.status<>'failed'
                )
                AND EXISTS (
                    SELECT FROM public.earlybird_basic_003013_profile_receipt(
                        p_request,p_job,p_claim,job.input_hash,original.operation_key,original.input_hash
                    ) source WHERE source.run_id IS NOT NULL
                )
                AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes outcome
                    WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                      AND (outcome.attempt,outcome.source,outcome.status,outcome.failure_category,outcome.request_count)
                        =('fallback','apify','failed','incomplete',0)
                      AND outcome.username=ANY(missing.usernames))=21
                AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)
                  =(repair.operation_key,repair.input_hash,'apify','apify/instagram-scraper','secondary',0.05670))
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_003013_expected_profile_membership(),
    public.earlybird_basic_003013_source_key(uuid,uuid),
    public.earlybird_basic_003013_scope(uuid),
    public.earlybird_basic_003013_profile_receipt(uuid,text,uuid,text,text,text),
    public.earlybird_basic_003013_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    entry record;
    active_signature text;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        (1,'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
         $old$public.earlybird_standard_235008_source_key(p_order,p_source));$old$,
         $new$public.earlybird_standard_235008_source_key(p_order,p_source),
              public.earlybird_basic_003013_source_key(p_order,p_source));$new$),

        (2,'public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid)',
         $old$      AND (o.plan_id<>'standard' OR NOT EXISTS ($old$,
         $new$      AND ((o.plan_id<>'standard' AND NOT (
          o.plan_id='basic' AND o.paid_at>=timestamptz '2026-12-03 00:30:13+09'
          AND o.paid_at<timestamptz '2026-12-03 00:30:14+09'
          AND (o.target_followers_count,o.target_following_count)=(154,134)
      )) OR NOT EXISTS ($new$),

        (3,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    ) ELSE EXISTS ($old$,
         $new$    )
    WHEN EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request))
    THEN public.earlybird_basic_003013_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    ) ELSE EXISTS ($new$),

        (4,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$                CASE WHEN paid.plan_id='standard' THEN 'paidStandardRetainedPrivateNameKey'$old$,
         $new$                CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id))
                     THEN 'paidBasic003013PrivateNameKey'
                     WHEN paid.plan_id='standard' THEN 'paidStandardRetainedPrivateNameKey'$new$),
        (5,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        ) THEN '{"paidStandard235008AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$        ) THEN '{"paidStandard235008AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:profiles:batch:1' AND EXISTS (
            SELECT FROM public.earlybird_basic_003013_scope(p_request_id)
        ) THEN '{"paidBasic003013AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$new$),

        (6,'public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)',
         $old$    FROM public.earlybird_standard_235008_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$old$,
         $new$    FROM public.earlybird_standard_235008_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object('runId',run_id)
        || public.earlybird_basic_003013_expected_profile_membership()
    FROM public.earlybird_basic_003013_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$new$),

        (7,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_retained_235008 BOOLEAN;$old$,
         $new$    v_retained_235008 BOOLEAN;
    v_retained_003013 BOOLEAN;$new$),
        (8,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    IF v_retained_235008 OR (p_job_key='track:profiles:batch:4'$old$,
         $new$    v_retained_003013 := p_job_key='track:profiles:batch:1'
        AND EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id));
    IF v_retained_003013 OR v_retained_235008 OR (p_job_key='track:profiles:batch:4'$new$),
        (9,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$        IF v_retained_235008 THEN$old$,
         $new$        IF v_retained_003013 THEN
            v_provider := public.earlybird_basic_003013_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            v_retained_collected := 0;
            v_retained_missing := 21;
            v_retained_membership := public.earlybird_basic_003013_expected_profile_membership();
        ELSIF v_retained_235008 THEN$new$),
        (10,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE NOT v_retained_235008 AND saved.batch=4 AND saved.usernames=p_requested_usernames$old$,
         $new$              WHERE NOT v_retained_003013 AND NOT v_retained_235008
                AND saved.batch=4 AND saved.usernames=p_requested_usernames$new$),
        (11,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$              WHERE v_retained_235008 AND saved.batch=0 AND saved.usernames=p_requested_usernames$old$,
         $new$              WHERE v_retained_235008 AND saved.batch=0 AND saved.usernames=p_requested_usernames
              UNION ALL
              SELECT FROM public.earlybird_basic_profile_shortfall_batches(v_provider.request_id) saved
              WHERE v_retained_003013 AND saved.batch=1 AND saved.usernames=p_requested_usernames$new$),
        (12,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$                   SELECT array_agg(value->>'username' ORDER BY position) FILTER (WHERE value->>'status'='success') AS collected,$old$,
         $new$                   SELECT COALESCE(
                       array_agg(value->>'username' ORDER BY position) FILTER (WHERE value->>'status'='success'),
                       '{}'::text[]) AS collected,$new$),

        (13,'public.analysis_v2_profile_repair_username_set(uuid,text)',
         $old$                AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)))$old$,
         $new$                AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)))
              OR (p_job_key='track:profiles:batch:1'
                AND EXISTS (SELECT FROM public.earlybird_basic_003013_scope(p_request_id)))$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature := entry.signature;
            definition := pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_003013_ROUTINE_DRIFT %', entry.signature;
        END IF;
        definition := replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
