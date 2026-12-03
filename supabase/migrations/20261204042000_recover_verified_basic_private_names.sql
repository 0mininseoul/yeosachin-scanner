BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.earlybird_basic_private_name_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.earlybird_basic_private_name_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_basic_private_name_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_basic_private_name_recoveries FROM PUBLIC, anon, authenticated, service_role;

-- Read-only evidence for the single original paid request. The previous name
-- operation and its unresolved charge remain attached to that request.
CREATE FUNCTION public.earlybird_basic_private_name_recovery_source_key(p_order uuid, p_source uuid)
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
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 00:09:16+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:09:17+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
          =('basic',3900,3900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(87,97)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND source.pipeline_version='v2' AND source.plan_access_mode_snapshot='production'
      AND source.selected_plan_id_snapshot='basic' AND source.error_message='AI_GENERATION_REQUEST_ERROR'
      AND source.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND source.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='basic' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(87,97)
      AND preflight.pii_scrubbed_at IS NOT NULL
      AND failure.error_code=source.error_message AND cleanup.completed_at IS NOT NULL
      AND failure.created_at>=timestamptz '2026-12-03 01:24:10+09'
      AND failure.created_at<timestamptz '2026-12-03 01:24:11+09'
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
           FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,1]
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.status='completed' AND j.job_key IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))=3
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:0'
          AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL)
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:1'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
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
                ('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','aborted')))=6;
$$;

CREATE OR REPLACE VIEW public.earlybird_paid_checkpoint_recovery_enrollments AS
    SELECT order_id,source_request_id,media_manifest,NULL::timestamptz AS queued_at
    FROM public.earlybird_vertex_incident_checkpoint_recoveries
    UNION ALL
    SELECT scoped.order_id,scoped.source_request_id,'[]'::jsonb,scoped.queued_at
    FROM public.earlybird_relationship_evidence_recoveries scoped
    WHERE NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries legacy
        WHERE legacy.order_id=scoped.order_id OR legacy.source_request_id=scoped.source_request_id)
    UNION ALL
    SELECT order_id,source_request_id,'[]'::jsonb,queued_at FROM public.earlybird_standard_narrative_replays
    UNION ALL
    SELECT order_id,source_request_id,'[]'::jsonb,queued_at FROM public.earlybird_basic_profile_shortfall_recoveries
    UNION ALL
    SELECT order_id,source_request_id,'[]'::jsonb,queued_at FROM public.earlybird_basic_private_name_recoveries;

CREATE OR REPLACE FUNCTION public.earlybird_checkpoint_recovery_proven(uuid,uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_vertex_daily_incident_source_v1($1,$2)
        OR public.earlybird_relationship_evidence_recovery_ready($1,$2)
        OR public.earlybird_standard_narrative_replay_proven($1,$2)
        OR public.earlybird_basic_profile_shortfall_proven($1,$2)
        OR (EXISTS (SELECT FROM public.earlybird_basic_private_name_recoveries s WHERE (s.order_id,s.source_request_id)=($1,$2))
            AND public.earlybird_basic_private_name_recovery_source_key($1,$2) IS NOT NULL);
$$;

CREATE FUNCTION public.enqueue_earlybird_basic_private_name_recovery(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE queued timestamptz;
BEGIN
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO public.earlybird_basic_private_name_recoveries(order_id,source_request_id)
    SELECT o.id,o.result_request_id
    FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON f.order_id=o.id
    WHERE o.id=p_order AND o.result_request_id=p_source AND o.status='analysis_in_progress'
      AND f.request_id=p_source AND f.status='manual_review' AND f.lease_token IS NULL
      AND f.lease_expires_at IS NULL AND f.next_attempt_at<timestamptz '2099-01-01 00:00:00+00'
      AND NOT EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments x
          WHERE x.order_id=o.id OR x.source_request_id=p_source)
      AND NOT EXISTS (SELECT FROM public.paid_narrative_recoveries x WHERE x.order_id=o.id)
    ON CONFLICT DO NOTHING RETURNING queued_at INTO queued;
    IF NOT FOUND THEN RETURN false; END IF;
    IF public.earlybird_basic_private_name_recovery_source_key(p_order,p_source) IS NULL
    THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_SOURCE_INELIGIBLE'; END IF;
    PERFORM public.recover_earlybird_schema_failed_fulfillment(p_order);
    UPDATE public.earlybird_fulfillments f SET capacity_queued_at=queued,capacity_waited=true
    FROM public.earlybird_orders o WHERE o.id=p_order AND f.order_id=o.id
      AND f.status='admission_pending' AND f.request_id IS NULL
      AND f.capacity_queued_at=o.paid_at AND f.capacity_acquired_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_QUEUE_DRIFT'; END IF;
    RETURN true;
END;
$$;

CREATE FUNCTION public.earlybird_basic_private_name_recovery_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT s.order_id,s.source_request_id FROM public.earlybird_basic_private_name_recoveries s
    JOIN public.earlybird_orders paid ON paid.id=s.order_id AND paid.result_request_id=p_request
    JOIN public.analysis_requests request ON request.id=p_request AND request.user_id=paid.user_id
    WHERE request.idempotency_key='earlybird:'||paid.id::text||'.r1';
$$;

CREATE FUNCTION public.earlybird_basic_private_name_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request) scope
        JOIN public.analysis_pipeline_jobs current_job ON current_job.request_id=p_request AND current_job.job_key=p_job
        JOIN public.earlybird_basic_profile_shortfall_batches(scope.source_request_id) saved
          ON p_job='track:profiles:batch:'||saved.batch AND saved.batch IN (0,1)
        JOIN public.analysis_v2_dag_batch_topology topology ON topology.request_id=p_request
          AND topology.topology_kind='profile' AND topology.batch=saved.batch
          AND topology.item_count=cardinality(saved.usernames) AND topology.input_hash=saved.topology_hash
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
            ARRAY['profile-fallback-v2']||saved.usernames) expected
        WHERE current_job.status='processing' AND current_job.lease_token=p_claim
          AND current_job.lease_expires_at>statement_timestamp()
          AND current_job.claim_workload_role='paid' AND current_job.claim_contract_version=2
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scope.source_request_id
          AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)=(
              expected.operation_key,expected.input_hash,'apify','apify/instagram-profile-scraper','secondary',
              cardinality(saved.usernames)*0.0026)
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_private_name_recovery_source_key(uuid,uuid),
    public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid),
    public.earlybird_basic_private_name_recovery_scope(uuid),
    public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidBasicProfileFinalRepair":true}'::JSONB ELSE '{}'::JSONB END;$old$,
         $new$THEN '{"paidBasicProfileFinalRepair":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN p_job_key='track:relationships:collect' THEN COALESCE((
            SELECT jsonb_build_object('paidBasicPrivateNameRecoveryKey',
                public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id))
            FROM public.earlybird_basic_private_name_recovery_scope(p_request_id) scope
        ),'{}'::jsonb) ELSE '{}'::jsonb END;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$old$,
         $new$    IF (p_job_key IN ('track:relationships:collect','track:target-evidence:collect') OR p_job_key LIKE 'track:profiles:batch:%')
        AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
        AND NOT public.earlybird_basic_private_name_allows_profile_charge(p_request_id,p_job_key,p_claim_token,
             p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_CHARGE_FORBIDDEN'; END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$        v_coupon_source := COALESCE(public.paid_coupon_profile_replay_source(p_request_id),
            public.earlybird_vertex_incident_checkpoint_source(p_request_id));$old$,
         $new$        IF p_job_key='track:private-names:batch:0'
           AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id)) THEN
            IF p_stage IS DISTINCT FROM 'privateAccountName' OR NOT EXISTS (
                SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id) scope
                WHERE public.earlybird_vertex_incident_checkpoint_source(p_request_id)=scope.source_request_id
                  AND public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id)=p_operation_key
            ) THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_INPUT_DRIFT'; END IF;
            INSERT INTO public.analysis_v2_scheduler_operations AS saved(
                request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,not_before_at,recovery_deadline_at
            ) VALUES (p_request_id,p_job_key,p_operation_key,p_stage,'terminal_unavailable',p_operation_claim_token,
                v_now+make_interval(secs=>p_lease_seconds),v_now,v_now+interval '6 minutes')
            ON CONFLICT (request_id,operation_key) DO UPDATE SET
                claim_token=EXCLUDED.claim_token,lease_expires_at=EXCLUDED.lease_expires_at,updated_at=clock_timestamp()
            WHERE saved.job_key=p_job_key AND saved.stage=p_stage AND saved.status='terminal_unavailable';
            IF NOT FOUND THEN RAISE EXCEPTION 'ANALYSIS_V2_SCHEDULER_OPERATION_FENCE_MISMATCH'; END IF;
            IF v_job.lease_expires_at<=clock_timestamp()
            THEN RAISE EXCEPTION 'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH'; END IF;
            RETURN QUERY SELECT 'terminal_unavailable'::text,p_operation_claim_token,TRUE,NULL::jsonb,NULL::timestamptz;
            RETURN;
        END IF;
        v_coupon_source := COALESCE(public.paid_coupon_profile_replay_source(p_request_id),
            public.earlybird_vertex_incident_checkpoint_source(p_request_id));$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    INSERT INTO public.analysis_v2_ai_attempts ($old$,
         $new$    IF p_operation_key LIKE 'private-account-name:%'
        AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id))
    THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;
    INSERT INTO public.analysis_v2_ai_attempts ($new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        v_coupon_source := public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);$old$,
         $new$        IF v_operation_key LIKE 'private-account-name:%'
            AND EXISTS (SELECT FROM public.earlybird_basic_private_name_recovery_scope(v_run_id::UUID))
        THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_MODEL_REPEAT'; END IF;
        v_coupon_source := public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_RECOVERY_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
