BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Recover the original purchase in the original scope. The checkout recorded
-- 599 following accounts; the consumed admission and matching provider input
-- independently froze 600. No relationship or publication gate is changed.
CREATE FUNCTION public.earlybird_standard_235008_source_key(p_order uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    WITH original AS MATERIALIZED (
        SELECT paid.id,paid.payment_id,paid.expected_groble_product_id,source.id AS request_id
        FROM public.earlybird_orders paid
        JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
        JOIN public.analysis_requests source ON source.id=p_source AND source.user_id=paid.user_id
        JOIN public.analysis_preflights preflight ON preflight.id=source.preflight_id AND preflight.user_id=paid.user_id
        JOIN public.analysis_v2_failure_receipts failure ON failure.request_id=source.id
        JOIN public.analysis_v2_provider_cleanup_intents cleanup
          ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
           = (failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
        WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-02 23:50:08+09'
          AND paid.paid_at<timestamptz '2026-12-02 23:50:09+09'
          AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
              =('standard',6900,6900,'secondary')
          AND (paid.target_followers_count,paid.target_following_count)=(694,599)
          AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
          AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
          AND paid.actual_groble_product_id=paid.expected_groble_product_id
          AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
          AND source.pipeline_version='v2' AND source.plan_access_mode_snapshot='production'
          AND source.selected_plan_id_snapshot='standard' AND source.error_message='AI_GENERATION_REQUEST_ERROR'
          AND source.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
          AND source.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
          AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
          AND preflight.access_mode='production' AND preflight.admission_status='ready'
          AND preflight.admission_selected_plan_id='standard' AND preflight.admission_refreshed_at IS NOT NULL
          AND preflight.policy_versions_snapshot=source.policy_versions_snapshot AND preflight.pii_scrubbed_at IS NOT NULL
          AND (preflight.target_followers_count,preflight.target_following_count)=(694,600)
          AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(694,600)
          AND failure.error_code=source.error_message AND failure.failed_job_key='track:private-names:batch:0'
          AND failure.created_at>=timestamptz '2026-12-03 01:10:30+09'
          AND failure.created_at<timestamptz '2026-12-03 01:10:31+09'
          AND cleanup.completed_at IS NOT NULL
          AND NOT EXISTS (SELECT FROM public.analysis_results a WHERE a.request_id=source.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries a WHERE a.request_id=source.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e
              WHERE e.order_id=paid.id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds hold WHERE hold.order_id=paid.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate WHERE duplicate.payment_id=paid.payment_id AND duplicate.id<>paid.id)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event WHERE event.order_id=paid.id
              AND event.payment_id=paid.payment_id AND event.product_id=paid.expected_groble_product_id
              AND event.amount_krw=6900 AND (event.event_type,event.disposition)=('payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                  OR coalesce(e.refund_amount_krw,0)>0))
          AND EXISTS (SELECT FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id
              AND a.version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=source.id)
              AND (a.followers_collected,a.followers_declared,a.following_collected,a.following_declared)=(688,694,597,600)
              AND (a.public_total,a.private_total,a.target_post_count,a.target_comments_declared,a.target_likes_declared)
                  =(250,142,4,8,149))
          AND (SELECT array_agg(cardinality(b.usernames) ORDER BY b.batch)
              FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,30,30,30,30,30,30,30,10]
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
              AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
                   OR j.status NOT IN ('completed','failed','cancelled')))=0
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
              AND j.job_key IN ('track:profiles:batch:3','track:profiles:batch:5','track:profiles:batch:6','track:profiles:batch:7')
              AND (j.status,j.attempt_count)=('cancelled',0) AND j.first_started_at IS NULL)=4
    ), provider_seen AS (
        SELECT p.*,split_part(p.operation_key,':',1) AS family FROM original
        JOIN public.analysis_v2_provider_runs p ON p.request_id=original.request_id
        WHERE p.logical_provider='apify' AND p.credential_slot='secondary'
          AND p.run_id IS NOT NULL AND p.run_started_at IS NOT NULL AND p.terminalized_at IS NOT NULL
          AND p.usage_reconciled_at IS NOT NULL
    ), private_proof AS (
        SELECT name.job_key,name.operation_key,name.result_json
        FROM original
        JOIN public.analysis_v2_scheduler_operations name ON name.request_id=original.request_id
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(name.request_id,name.job_key)
        JOIN public.analysis_v2_ai_attempts ai ON (ai.request_id,ai.job_key,ai.operation_key,ai.stage)
          =(name.request_id,name.job_key,name.operation_key,name.stage)
        JOIN public.vertex_ai_budget_reservations budget ON (budget.run_id,budget.operation_key)=(name.request_id::text,name.operation_key)
        WHERE name.stage='privateAccountName' AND name.lease_expires_at<=statement_timestamp()
          AND ai.attempt=1 AND ai.terminalized_at IS NOT NULL AND ai.media_count=0
          AND ai.prompt_version='private-account-name-v1' AND budget.state='settled'
          AND job.attempt_count=1 AND (
            (name.job_key='track:private-names:batch:0' AND job.status='failed'
             AND name.status='terminal_unavailable' AND name.result_json IS NULL
             AND ai.status='rejected' AND NOT ai.usage_complete
             AND budget.usage_unknown AND budget.actual_cost_usd IS NULL)
            OR (name.job_key='track:private-names:batch:1' AND job.status='completed'
             AND name.status='ready' AND name.result_json->>'source'='safe_fallback'
             AND name.result_json->>'operationKey'=name.operation_key AND name.result_json->'resultHash'='null'::jsonb
             AND jsonb_array_length(name.result_json->'results')=42
             AND ai.status='response_rejected' AND ai.usage_complete
             AND NOT budget.usage_unknown AND budget.actual_cost_usd=0.00456475)
          )
    )
    SELECT (SELECT operation_key::text FROM private_proof WHERE job_key='track:private-names:batch:0')
    FROM original
    WHERE (SELECT count(*) FROM private_proof)=2
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=original.request_id)=2
      AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations a WHERE a.request_id=original.request_id)=2
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations a WHERE a.run_id=original.request_id::text)=2
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints a WHERE a.request_id=original.request_id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_outcomes a WHERE a.request_id=original.request_id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_relationship_sides a WHERE a.request_id=original.request_id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests a WHERE a.request_id=original.request_id)
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id=original.request_id)=10
      AND (SELECT count(*) FROM provider_seen p WHERE
        (p.job_key,p.family,p.actor_id,p.status,p.max_charge_usd,p.actual_usage_usd) IN (
          ('track:profiles:batch:0','profile-fallback','apify/instagram-profile-scraper','aborted',0.078,0.008),
          ('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','succeeded',0.078,0.06),
          ('track:profiles:batch:2','profile-fallback','apify/instagram-profile-scraper','succeeded',0.078,0.06),
          ('track:profiles:batch:4','profile-fallback','apify/instagram-profile-scraper','succeeded',0.078,0.06),
          ('track:profiles:batch:8','profile-fallback','apify/instagram-profile-scraper','succeeded',0.026,0.02),
          ('track:relationships:collect','relationship-followers','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded',0.5899,0.4472),
          ('track:relationships:collect','relationship-following','scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded',0.51,0.38805),
          ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper','succeeded',0.0026,0.002),
          ('track:target-evidence:collect','target-comments','apify/instagram-comment-scraper','succeeded',0.156,0.0168),
          ('track:target-evidence:collect','target-likers','datadoping/instagram-likes-scraper','succeeded',0.93,0.3601)
        ))=10;
$$;

CREATE FUNCTION public.earlybird_standard_235008_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT marker.order_id,marker.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) marker
    JOIN public.earlybird_orders paid ON paid.id=marker.order_id
    WHERE paid.plan_id='standard' AND paid.paid_at>=timestamptz '2026-12-02 23:50:08+09'
      AND paid.paid_at<timestamptz '2026-12-02 23:50:09+09'
      AND (paid.target_followers_count,paid.target_following_count)=(694,599);
$$;

CREATE FUNCTION public.earlybird_standard_235008_expected_membership()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT jsonb_build_object(
        'collectedMembership','b9346993483a1ab99bef4fa169591e9095dc56506d746573208ead85f378510a',
        'missingMembership','bc3ec1f5cbd47bb93470d2a05b9920e3be818045b2be2efff078a19dc4f7a7dd'
    );
$$;

CREATE FUNCTION public.earlybird_standard_235008_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT run.*
    FROM public.earlybird_standard_235008_scope(p_request) scoped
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
      AND (run.logical_provider,run.credential_slot,run.actor_id,run.status,run.max_charge_usd,run.actual_usage_usd)=
          ('apify','secondary','apify/instagram-profile-scraper','aborted',0.078,0.008)
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.usage_reconciled_at IS NOT NULL
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

CREATE FUNCTION public.earlybird_standard_235008_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_235008_scope(p_request) scoped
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
          ON cardinality(missing.usernames)=26
        WHERE job.status='processing' AND job.lease_token=p_claim AND job.lease_expires_at>statement_timestamp()
          AND job.claim_workload_role='paid' AND job.claim_contract_version=2
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
          AND (
            (retained.batch IN (3,5,6,7) AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)=
              (original.operation_key,original.input_hash,'apify','apify/instagram-profile-scraper','secondary',0.078))
            OR (retained.batch=0 AND batch.requested_usernames=retained.usernames AND batch.fallback_completed_at IS NOT NULL
                AND batch.frozen_unresolved_usernames=missing.usernames
                AND public.earlybird_standard_235047_profile_membership(original.operation_key,missing.usernames)
                    =public.earlybird_standard_235008_expected_membership()->>'missingMembership'
                AND (SELECT public.earlybird_standard_235047_profile_membership(original.operation_key,
                        array_agg(outcome.username::text ORDER BY outcome.ordinal))
                     FROM public.analysis_v2_profile_fetch_outcomes outcome
                     WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                       AND (outcome.attempt,outcome.source,outcome.status)=('fresh_apify','apify','success'))
                    =public.earlybird_standard_235008_expected_membership()->>'collectedMembership'
                AND EXISTS (
                    SELECT FROM public.earlybird_standard_235008_profile_receipt(
                        p_request,p_job,p_claim,job.input_hash,original.operation_key,original.input_hash
                    ) source WHERE source.run_id IS NOT NULL
                )
                AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes outcome
                    WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                      AND (outcome.attempt,outcome.source,outcome.status,outcome.failure_category,outcome.request_count)
                        =('fallback','apify','failed','incomplete',0)
                      AND outcome.username=ANY(missing.usernames))=26
                AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)
                  =(repair.operation_key,repair.input_hash,'apify','apify/instagram-scraper','secondary',0.07020))
          )
    );
$$;

CREATE FUNCTION public.earlybird_standard_235008_private_ready(p_request uuid,p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT previous.result_json
    FROM public.earlybird_standard_235008_scope(p_request) scoped
    JOIN public.analysis_v2_scheduler_operations previous
      ON (previous.request_id,previous.job_key,previous.operation_key,previous.stage)
       =(scoped.source_request_id,'track:private-names:batch:1',p_operation,'privateAccountName')
    WHERE previous.status='ready' AND previous.result_json->>'source'='safe_fallback'
      AND previous.result_json->'resultHash'='null'::jsonb
      AND previous.result_json->>'operationKey'=p_operation
      AND jsonb_array_length(previous.result_json->'results')=42
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_235008_source_key(uuid,uuid),
    public.earlybird_standard_235008_scope(uuid),public.earlybird_standard_235008_expected_membership(),
    public.earlybird_standard_235008_profile_receipt(uuid,text,uuid,text,text,text),
    public.earlybird_standard_235008_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric),
    public.earlybird_standard_235008_private_ready(uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
    entry record;
    active_signature text;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
      (1,'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
       $old$public.earlybird_standard_235047_source_key(p_order,p_source));$old$,
       $new$public.earlybird_standard_235047_source_key(p_order,p_source),
              public.earlybird_standard_235008_source_key(p_order,p_source));$new$),
      (2,'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
       $old$    ) ELSE EXISTS ($old$,
       $new$    )
    WHEN EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request))
    THEN public.earlybird_standard_235008_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    ) ELSE EXISTS ($new$),
      (4,'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
       $old$            JOIN public.earlybird_orders paid ON paid.id=scope.order_id
        ),'{}'::jsonb) ELSE '{}'::jsonb END$old$,
       $new$            JOIN public.earlybird_orders paid ON paid.id=scope.order_id
            WHERE NOT EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id))
        ),'{}'::jsonb) ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect' THEN coalesce((
            SELECT jsonb_build_object('paidStandard235008PrivateNameKeys',jsonb_build_array(
                public.earlybird_standard_235008_source_key(scoped.order_id,scoped.source_request_id),second.operation_key
            ))
            FROM public.earlybird_standard_235008_scope(p_request_id) scoped
            JOIN public.analysis_v2_scheduler_operations second ON second.request_id=scoped.source_request_id
              AND (second.job_key,second.stage,second.status)=('track:private-names:batch:1','privateAccountName','ready')
        ),'{}'::jsonb) ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:profiles:batch:0' AND EXISTS (
            SELECT FROM public.earlybird_standard_235008_scope(p_request_id)
        ) THEN '{"paidStandard235008AbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$new$),
      (5,'public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)',
       $old$    SELECT jsonb_build_object('runId',run_id)
        || public.earlybird_standard_235047_expected_profile_membership()
    FROM public.earlybird_standard_235047_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$old$,
       $new$    SELECT jsonb_build_object('runId',run_id)
        || public.earlybird_standard_235047_expected_profile_membership()
    FROM public.earlybird_standard_235047_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object('runId',run_id)
        || public.earlybird_standard_235008_expected_membership()
    FROM public.earlybird_standard_235008_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;$new$),
      (6,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
       $old$    v_retained_abort BOOLEAN := FALSE;$old$,
       $new$    v_retained_abort BOOLEAN := FALSE;
    v_retained_235008 BOOLEAN;
    v_retained_collected integer;
    v_retained_missing integer;
    v_retained_membership jsonb;$new$),
      (7,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
       $old$    IF p_job_key='track:profiles:batch:4' AND EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(p_request_id)
    ) THEN$old$,
       $new$    v_retained_235008 := p_job_key='track:profiles:batch:0'
        AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id));
    IF v_retained_235008 OR (p_job_key='track:profiles:batch:4' AND EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(p_request_id)
    )) THEN$new$),
      (8,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
       $old$        v_provider := public.earlybird_standard_235047_profile_receipt(
            p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash
        );$old$,
       $new$        IF v_retained_235008 THEN
            v_provider := public.earlybird_standard_235008_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            v_retained_collected := 4;
            v_retained_missing := 26;
            v_retained_membership := public.earlybird_standard_235008_expected_membership();
        ELSE
            v_provider := public.earlybird_standard_235047_profile_receipt(
                p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash);
            v_retained_collected := 10;
            v_retained_missing := 3;
            v_retained_membership := public.earlybird_standard_235047_expected_profile_membership();
        END IF;$new$),
      (9,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
       $old$              SELECT FROM public.earlybird_standard_235047_profile_batches(v_provider.request_id) saved
              WHERE saved.batch=4 AND saved.usernames=p_requested_usernames$old$,
       $new$              SELECT FROM public.earlybird_standard_235047_profile_batches(v_provider.request_id) saved
              WHERE NOT v_retained_235008 AND saved.batch=4 AND saved.usernames=p_requested_usernames
              UNION ALL
              SELECT FROM public.earlybird_basic_profile_shortfall_batches(v_provider.request_id) saved
              WHERE v_retained_235008 AND saved.batch=0 AND saved.usernames=p_requested_usernames$new$),
      (10,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
       $old$WHERE cardinality(membership.collected)=10 AND cardinality(membership.missing)=3$old$,
       $new$WHERE cardinality(membership.collected)=v_retained_collected
                 AND cardinality(membership.missing)=v_retained_missing$new$),
      (11,'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
       $old$)=public.earlybird_standard_235047_expected_profile_membership()$old$,
       $new$)=v_retained_membership$new$),
      (12,'public.analysis_v2_profile_repair_username_set(uuid,text)',
       $old$                AND EXISTS (SELECT FROM public.earlybird_standard_235047_scope(p_request_id)))$old$,
       $new$                AND EXISTS (SELECT FROM public.earlybird_standard_235047_scope(p_request_id)))
              OR (p_job_key='track:profiles:batch:0'
                AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)))$new$),
      (13,'public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
       $old$        IF p_job_key='track:private-names:batch:0'$old$,
       $new$        IF p_job_key='track:private-names:batch:1'
           AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)) THEN
            v_coupon_payload := public.earlybird_standard_235008_private_ready(p_request_id,p_operation_key);
            IF p_stage IS DISTINCT FROM 'privateAccountName' OR v_coupon_payload IS NULL THEN
                RAISE EXCEPTION 'PAID_STANDARD_235008_PRIVATE_NAME_INPUT_DRIFT';
            END IF;
            IF v_job.lease_expires_at<=clock_timestamp()
            THEN RAISE EXCEPTION 'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH'; END IF;
            INSERT INTO public.analysis_v2_scheduler_operations (
                request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,result_json,completed_at
            ) VALUES (p_request_id,p_job_key,p_operation_key,p_stage,'ready',p_operation_claim_token,
                v_job.lease_expires_at,v_coupon_payload,v_now)
            ON CONFLICT (request_id,operation_key) DO NOTHING RETURNING * INTO v_operation;
            IF NOT FOUND THEN RAISE EXCEPTION 'ANALYSIS_V2_SCHEDULER_OPERATION_FENCE_MISMATCH'; END IF;
            RETURN QUERY SELECT 'ready'::text,NULL::uuid,FALSE,v_coupon_payload,NULL::timestamptz;
            RETURN;
        END IF;
        IF p_job_key='track:private-names:batch:0'$new$),
      (14,'public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
       $old$    SELECT topology.item_count INTO v_expected_count$old$,
       $new$    IF NOT v_verified_recovery_fallback AND p_source='safe_fallback' AND p_ai_result_hash IS NULL
       AND p_job_key='track:private-names:batch:1' AND p_batch=1
       AND jsonb_typeof(p_rows)='array'
       AND EXISTS (SELECT FROM public.earlybird_standard_235008_scope(p_request_id)) THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_scheduler_operations ready
            WHERE (ready.request_id,ready.job_key,ready.operation_key,ready.stage,ready.status)
              =(p_request_id,p_job_key,p_operation_key,'privateAccountName','ready')
              AND ready.result_json=public.earlybird_standard_235008_private_ready(p_request_id,p_operation_key)
              AND (SELECT jsonb_agg(item.value ORDER BY item.value->>'id')
                   FROM jsonb_array_elements(ready.result_json->'results') item(value))
                  =(SELECT jsonb_agg(jsonb_build_object('id',item.value->>'candidateId',
                       'femaleScore',item.value->'nameFemaleScore','isName',item.value->'nameIsName',
                       'confidence',item.value->'nameConfidence') ORDER BY item.value->>'candidateId')
                    FROM jsonb_array_elements(p_rows) item(value))
        ) INTO v_verified_recovery_fallback;
    END IF;

    SELECT topology.item_count INTO v_expected_count$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        IF active_signature IS DISTINCT FROM entry.signature THEN
            IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
            active_signature:=entry.signature;
            definition:=pg_get_functiondef(active_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,entry.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_235008_ROUTINE_DRIFT %, %',entry.signature,entry.ordinal;
        END IF;
        definition:=replace(definition,entry.before_text,entry.after_text);
    END LOOP;
    IF active_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$patch$;

COMMIT;
