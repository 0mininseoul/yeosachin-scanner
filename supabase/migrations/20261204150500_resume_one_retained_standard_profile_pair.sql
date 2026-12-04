BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_standard_0956_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT paid.id
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f ON f.order_id=paid.id AND f.request_id=p_request
    JOIN public.analysis_requests r ON r.id=paid.result_request_id AND r.id=f.request_id AND r.user_id=paid.user_id
    JOIN public.analysis_preflights pre ON pre.id=r.preflight_id AND pre.id=paid.preflight_id AND pre.user_id=paid.user_id
    JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
    WHERE paid.paid_at>=timestamptz '2026-12-03 09:56:45+09' AND paid.paid_at<timestamptz '2026-12-03 09:56:46+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
            =('standard',6900,6900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.payment_id IS NOT NULL AND paid.seller_reference_confirmed_at IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND r.idempotency_key='earlybird:'||paid.id::text
      AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','standard')
      AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND r.target_instagram_id=paid.target_instagram_id AND pre.target_instagram_id=paid.target_instagram_id
      AND pre.consumed_request_id=r.id AND pre.status='consumed' AND pre.admission_status='ready'
      AND pre.pii_scrubbed_at IS NULL AND pre.admission_selected_plan_id='standard'
      AND (paid.target_followers_count,paid.target_following_count,pre.admission_target_followers_count,pre.admission_target_following_count)
            =(603,534,603,534)
      AND EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.order_id=paid.id
          AND e.payment_id=paid.payment_id AND e.product_id=paid.expected_groble_product_id
          AND e.amount_krw=paid.actual_amount_krw AND e.event_type='payment.completed' AND e.disposition='accepted')
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
          AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
          OR coalesce(e.refund_amount_krw,0)>0))
      AND NOT EXISTS (SELECT FROM public.earlybird_orders other WHERE other.payment_id=paid.payment_id AND other.id<>paid.id);
$$;

CREATE FUNCTION public.earlybird_standard_0956_task_fingerprint(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*)=2 AND count(j.dispatch_task_name)=2
        AND count(*) FILTER (WHERE j.job_key='track:profile-ai:batch:0' AND j.status='cancelled'
             AND j.last_error_code='REQUEST_TERMINATED')=1
        AND count(*) FILTER (WHERE j.job_key='track:profile-ai:batch:3' AND j.status='failed'
             AND j.last_error_code='AI_GENERATION_REQUEST_ERROR')=1
        THEN encode(sha256(convert_to(string_agg(j.job_key||':'||j.dispatch_generation||':'||
            j.dispatch_task_name,chr(10) ORDER BY j.job_key),'UTF8')),'hex') END
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id=p_request AND j.status IN ('failed','cancelled')
      AND j.dispatch_generation=1 AND j.attempt_count=1 AND j.first_started_at IS NOT NULL
      AND j.dispatch_state='delivered' AND j.dispatch_workload_role='paid' AND j.dispatch_contract_version=2
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL;
$$;

CREATE FUNCTION public.earlybird_standard_0956_unsent_triage_proven(p_request uuid,p_order uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH unsent AS (
        SELECT p.job_key,item->>'operationKey' AS operation_key
        FROM public.analysis_v2_profile_gender_plans p
        CROSS JOIN LATERAL jsonb_array_elements(p.groups) item
        WHERE p.request_id=p_request AND p.job_key IN ('track:profile-ai:batch:0','track:profile-ai:batch:3')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request
              AND a.operation_key=item->>'operationKey')
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.order_id=p_order::text
              AND b.operation_key=item->>'operationKey')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id=p_request
              AND s.operation_key=item->>'operationKey')
    )
    SELECT count(*)=18 AND encode(sha256(convert_to(string_agg(job_key||':'||operation_key,chr(10)
        ORDER BY job_key,operation_key),'UTF8')),'hex')
        ='7ab32ec7fc83050c5f22d5e82228ce07b4993500616e4876942aa857d988a602'
    FROM unsent;
$$;

-- Does not consume a cost reservation or change an original attempt row.
CREATE FUNCTION public.earlybird_standard_0956_source_ready(p_order uuid,p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_standard_0956_order(p_request)=p_order
      AND public.earlybird_standard_0956_task_fingerprint(p_request) IS NOT NULL
      AND EXISTS (SELECT FROM public.analysis_v2_failure_receipts f
          JOIN public.analysis_v2_provider_cleanup_intents c ON
            (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
             =(f.request_id,f.failed_job_key,f.failed_job_input_hash,f.failed_claim_token,f.error_code)
          JOIN public.analysis_pipeline_jobs j ON
            (j.request_id,j.job_key,j.input_hash)=(f.request_id,f.failed_job_key,f.failed_job_input_hash)
          JOIN public.analysis_requests r ON r.id=f.request_id
          WHERE f.request_id=p_request AND f.failed_job_key='track:profile-ai:batch:3'
            AND f.error_code='AI_GENERATION_REQUEST_ERROR' AND r.error_message=f.error_code AND r.status='failed'
            AND f.created_at>=timestamptz '2026-12-03 19:58:31+09'
            AND f.created_at<timestamptz '2026-12-03 19:58:32+09' AND c.completed_at IS NOT NULL
            AND f.created_at+interval '168 hours'>statement_timestamp())
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)=18
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.status='completed')=16
      AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations s
           WHERE s.request_id=p_request AND s.status='ready' AND s.result_json IS NOT NULL)=164
      AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id=p_request AND s.status='claimed')
      AND public.earlybird_standard_0956_unsent_triage_proven(p_request,p_order)
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs p WHERE p.request_id=p_request)=12
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs p WHERE p.request_id=p_request
           AND p.logical_provider='apify' AND p.credential_slot='secondary' AND p.status='succeeded'
           AND p.run_id IS NOT NULL AND p.terminalized_at IS NOT NULL
           AND p.actual_usage_usd IS NOT NULL AND p.usage_reconciled_at IS NOT NULL)=12
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text AND b.state='reserved')
      AND (SELECT encode(sha256(convert_to(string_agg(a.operation_key,chr(10) ORDER BY a.operation_key),'UTF8')),'hex')
           FROM public.analysis_v2_ai_attempts a JOIN public.vertex_ai_budget_reservations b
             ON (b.run_id,b.order_id,b.operation_key,b.attempt)=(a.request_id::text,p_order::text,a.operation_key,a.attempt)
           WHERE a.request_id=p_request AND b.state='settled' AND b.usage_unknown)
            ='1d7f037c0aa5a7e52c43904c2a1f5eee061de71892338fe0762a485d697f10eb'
      AND NOT EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request AND l.expires_at>statement_timestamp())
      AND NOT EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
      AND EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id=p_request AND q.purged_at IS NULL)
      AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=p_order AND e.expires_at>statement_timestamp())
      AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=p_order)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=p_request)
      AND NOT EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request);
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_0956_rearm(p_order uuid,p_task_fingerprint text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders;
    fulfillment public.earlybird_fulfillments;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    now_at timestamptz := clock_timestamp();
BEGIN
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id=p_order FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id=p_order) THEN RETURN false; END IF;
    SELECT * INTO STRICT fulfillment FROM public.earlybird_fulfillments WHERE order_id=p_order FOR UPDATE NOWAIT;
    IF paid.status<>'analysis_in_progress' OR fulfillment.status<>'manual_review'
       OR fulfillment.request_id IS DISTINCT FROM paid.result_request_id
       OR fulfillment.lease_token IS NOT NULL OR fulfillment.lease_expires_at IS NOT NULL
       OR fulfillment.capacity_queued_at IS DISTINCT FROM paid.paid_at
       OR fulfillment.capacity_first_started_at IS NULL OR fulfillment.last_error_code IS DISTINCT FROM 'ANALYSIS_FAILED'
       OR public.earlybird_standard_0956_source_ready(p_order,fulfillment.request_id) IS NOT TRUE
       OR p_task_fingerprint IS NULL
       OR p_task_fingerprint IS DISTINCT FROM public.earlybird_standard_0956_task_fingerprint(fulfillment.request_id)
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments e WHERE e.order_id=p_order)
    THEN RAISE EXCEPTION 'PAID_STANDARD_0956_REARM_NOT_ELIGIBLE'; END IF;
    SELECT * INTO STRICT failure FROM public.analysis_v2_failure_receipts WHERE request_id=fulfillment.request_id;
    SELECT * INTO STRICT cleanup FROM public.analysis_v2_provider_cleanup_intents WHERE request_id=fulfillment.request_id;
    INSERT INTO public.earlybird_standard_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at)
    VALUES(p_order,fulfillment.request_id,failure,cleanup,p_task_fingerprint,now_at);
    UPDATE public.earlybird_orders SET status='paid',updated_at=now_at WHERE id=p_order;
    UPDATE public.earlybird_fulfillments SET status='admission_pending',next_attempt_at=now_at,
        manual_review_at=NULL,updated_at=now_at WHERE order_id=p_order;
    UPDATE public.earlybird_fulfillments SET capacity_queued_at=now_at,capacity_acquired_at=NULL,capacity_waited=true
        WHERE order_id=p_order;
    RETURN true;
END;
$$;

CREATE FUNCTION public.earlybird_standard_0956_resumed_at(p_request uuid)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT h.resumed_at
    FROM public.earlybird_standard_profile_rearms h
    JOIN public.earlybird_orders o ON o.id=h.order_id
    WHERE h.request_id=p_request
      AND o.paid_at>=timestamptz '2026-12-03 09:56:45+09' AND o.paid_at<timestamptz '2026-12-03 09:56:46+09'
      AND (h.failure).failed_job_key='track:profile-ai:batch:3'
      AND (h.failure).error_code='AI_GENERATION_REQUEST_ERROR'
      AND (h.failure).created_at>=timestamptz '2026-12-03 19:58:31+09'
      AND (h.failure).created_at<timestamptz '2026-12-03 19:58:32+09'
      AND h.resumed_at IS NOT NULL;
$$;

CREATE FUNCTION public.earlybird_standard_0956_assert_fresh_attempt(p_request uuid,p_operation text,p_attempt integer)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
    opened timestamptz := public.earlybird_standard_0956_resumed_at(p_request);
BEGIN
    IF opened IS NULL THEN RETURN; END IF;
    IF EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request
              AND a.operation_key=p_operation AND a.created_at<opened)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text
              AND b.operation_key=p_operation AND b.created_at<opened)
       OR (p_operation LIKE 'gender-triage:%' AND (p_attempt IS DISTINCT FROM 1 OR NOT EXISTS (
              SELECT FROM public.analysis_v2_profile_gender_plans p
              CROSS JOIN LATERAL jsonb_array_elements(p.groups) item
              WHERE p.request_id=p_request AND p.job_key IN ('track:profile-ai:batch:0','track:profile-ai:batch:3')
                AND item->>'operationKey'=p_operation)))
    THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'; END IF;
END;
$$;

CREATE FUNCTION public.earlybird_standard_0956_unavailable_resolvers(p_request uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT jsonb_agg(a.operation_key ORDER BY a.operation_key)
    FROM public.analysis_v2_ai_attempts a
    JOIN public.vertex_ai_budget_reservations b
      ON (b.run_id,b.operation_key,b.attempt)=(a.request_id::text,a.operation_key,a.attempt)
    WHERE a.request_id=p_request AND a.job_key='track:profile-ai:batch:3' AND a.stage='genderResolution'
      AND (a.status='cutoff' OR (a.status='rejected' AND a.finish_reason='REQUEST_HTTP_403'))
      AND b.state='settled' AND b.usage_unknown
      AND a.created_at<public.earlybird_standard_0956_resumed_at(p_request);
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_0956_order(uuid),public.earlybird_standard_0956_task_fingerprint(uuid),
    public.earlybird_standard_0956_unsent_triage_proven(uuid,uuid),
    public.earlybird_standard_0956_source_ready(uuid,uuid),public.enqueue_earlybird_standard_0956_rearm(uuid,text),
    public.earlybird_standard_0956_resumed_at(uuid),public.earlybird_standard_0956_assert_fresh_attempt(uuid,text,integer),
    public.earlybird_standard_0956_unavailable_resolvers(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
    patch record;
    body text;
    definitions jsonb := '{}'::jsonb;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$            ELSE public.earlybird_standard_profile_task_fingerprint(scope.request_id) END)$old$,
       $new$            WHEN public.earlybird_standard_0956_order(scope.request_id)=p_order_id
            THEN public.earlybird_standard_0956_task_fingerprint(scope.request_id)
            ELSE public.earlybird_standard_profile_task_fingerprint(scope.request_id) END)$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$    IF NOT EXISTS (SELECT FROM public.earlybird_standard_narrative_replays replay WHERE replay.order_id = p_order_id
        AND replay.triage_by_job IS NOT NULL AND public.earlybird_standard_narrative_replay_proven(p_order_id,replay.source_request_id))$old$,
       $new$    IF NOT (CASE WHEN public.earlybird_standard_0956_order(scope.request_id)=p_order_id
        THEN public.earlybird_standard_0956_source_ready(p_order_id,scope.request_id) IS TRUE
        ELSE EXISTS (SELECT FROM public.earlybird_standard_narrative_replays replay WHERE replay.order_id = p_order_id
            AND replay.triage_by_job IS NOT NULL AND public.earlybird_standard_narrative_replay_proven(p_order_id,replay.source_request_id))
    END)$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$        AND (j.status IN ('failed','cancelled') OR NOT EXISTS ($old$,
       $new$        AND (public.earlybird_standard_0956_order(scope.request_id) IS DISTINCT FROM p_order_id
            OR (j.job_key IN ('track:profile-ai:batch:0','track:profile-ai:batch:3') AND j.status IN ('failed','cancelled')))
        AND (j.status IN ('failed','cancelled') OR NOT EXISTS ($new$),
      ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
       $old$    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$old$,
       $new$    PERFORM public.earlybird_standard_0956_assert_fresh_attempt(p_request_id,p_operation_key,p_attempt::integer);
    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$new$),
      ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
       $old$        PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);$old$,
       $new$        PERFORM public.earlybird_standard_0956_assert_fresh_attempt(v_run_id::UUID,v_operation_key,p_attempt);
        PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);$new$),
      ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
       $old$        'followupOutputHeadroom', COALESCE(o.followup_output_headroom, false)
    )$old$,
       $new$        'followupOutputHeadroom', COALESCE(o.followup_output_headroom, false)
    ) || CASE WHEN public.earlybird_standard_0956_resumed_at(p_request_id) IS NOT NULL
        THEN jsonb_build_object('retainedStandard0956UnavailableResolvers',public.earlybird_standard_0956_unavailable_resolvers(p_request_id))
        ELSE '{}'::jsonb END$new$),
      ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
       $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$old$,
       $new$    IF public.earlybird_standard_0956_resumed_at(p_request_id) IS NOT NULL AND (
        p_job_key IS DISTINCT FROM 'track:reverse-likes:collect'
        OR p_operation_key !~ '^candidate-likers:[0-9a-f]{64}$'
        OR (p_logical_provider,p_actor_id,p_credential_slot)
            IS DISTINCT FROM ('apify','datadoping/instagram-likes-scraper','secondary')
        OR p_max_charge_usd IS NULL OR p_max_charge_usd NOT BETWEEN 0.00155 AND 1.55
        OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p
            WHERE p.request_id=p_request_id AND p.job_key=p_job_key
              AND (p.operation_key,p.input_hash,p.max_charge_usd)
                  IS DISTINCT FROM (p_operation_key,p_input_hash,p_max_charge_usd))
    )
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;
    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$new$)
    ) AS changes(signature,original,replacement) LOOP
        body := coalesce(definitions->>patch.signature,pg_get_functiondef(patch.signature::regprocedure));
        IF cardinality(string_to_array(body,patch.original))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_0956_REARM_ROUTINE_DRIFT %',patch.signature; END IF;
        definitions := jsonb_set(definitions,ARRAY[patch.signature],to_jsonb(replace(body,patch.original,patch.replacement)));
    END LOOP;
    FOR body IN SELECT value FROM jsonb_each_text(definitions) LOOP EXECUTE body; END LOOP;
END;
$patch$;

COMMIT;
