BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.earlybird_standard_narrative_replays (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    predecessor_request_id uuid NOT NULL REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    prepared_preflight_id uuid NOT NULL UNIQUE REFERENCES public.analysis_preflights(id) ON DELETE CASCADE,
    media_by_job jsonb NOT NULL CHECK (jsonb_typeof(media_by_job) = 'object'),
    queued_at timestamptz NOT NULL
);
ALTER TABLE public.earlybird_standard_narrative_replays ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_standard_narrative_replays FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_standard_narrative_replays FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.earlybird_standard_narrative_replay_proven(p_order_id uuid, p_source_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders o ON o.id = replay.order_id
        JOIN public.users buyer ON buyer.id = o.user_id AND buyer.lifecycle = 'active'
        JOIN public.analysis_requests prior ON prior.id = replay.predecessor_request_id AND prior.user_id = o.user_id
        JOIN public.analysis_requests source ON source.id = replay.source_request_id AND source.user_id = o.user_id
        JOIN public.analysis_v2_failure_receipts f ON f.request_id = source.id
        JOIN public.analysis_v2_failure_receipts old_failure ON old_failure.request_id = prior.id
        JOIN public.analysis_v2_provider_cleanup_intents cleaned ON cleaned.request_id = source.id
            AND (cleaned.failed_job_key, cleaned.failed_job_input_hash, cleaned.error_code)
                = (f.failed_job_key, f.failed_job_input_hash, f.error_code)
            AND cleaned.completed_at IS NOT NULL
        JOIN public.analysis_preflights p ON p.id = source.preflight_id AND p.user_id = o.user_id
        JOIN public.analysis_preflights old_p ON old_p.id = prior.preflight_id AND old_p.user_id = o.user_id
        WHERE replay.order_id = p_order_id AND replay.source_request_id = p_source_id
          AND o.status IN ('paid', 'analysis_in_progress') AND o.plan_id = 'standard'
          AND o.paid_at >= timestamptz '2026-12-02 16:36:20+09' AND o.paid_at < timestamptz '2026-12-02 16:36:21+09'
          AND o.actual_amount_krw = 6900 AND o.actual_amount_krw <= o.expected_amount_krw
          AND o.actual_groble_product_id = o.expected_groble_product_id AND o.seller_reference_confirmed_at IS NOT NULL
          AND NOT o.operator_paid_checkout_pilot AND o.disclosure_version = 'earlybird-auto-email-v4'
          AND source.idempotency_key = 'earlybird:' || o.id::text || '.r1'
          AND prior.idempotency_key = 'earlybird:' || o.id::text
          AND source.pipeline_version = 'v2' AND prior.pipeline_version = 'v2'
          AND source.status = 'failed' AND prior.status = 'failed'
          AND source.error_message = 'JOB_ATTEMPTS_EXHAUSTED' AND f.error_code = source.error_message
          AND prior.error_message = 'JOB_ATTEMPTS_EXHAUSTED' AND old_failure.error_code = prior.error_message
          AND f.failed_job_key = 'track:narratives:batch:0' AND old_failure.failed_job_key = 'coordinator:finalize'
          AND source.policy_versions_snapshot = prior.policy_versions_snapshot
          AND p.status = 'consumed' AND old_p.status = 'consumed'
          AND p.consumed_request_id = source.id AND old_p.consumed_request_id = prior.id
          AND p.access_mode = 'production' AND old_p.access_mode = 'production'
          AND p.admission_status = 'ready' AND old_p.admission_status = 'ready'
          AND p.admission_refreshed_at IS NOT NULL AND old_p.admission_refreshed_at IS NOT NULL
          AND p.admission_selected_plan_id = o.plan_id AND old_p.admission_selected_plan_id = o.plan_id
          AND (p.admission_target_followers_count, p.admission_target_following_count)
              = (old_p.admission_target_followers_count, old_p.admission_target_following_count)
          AND (p.admission_target_followers_count, p.admission_target_following_count)
              = (o.target_followers_count, o.target_following_count)
          AND p.policy_versions_snapshot = source.policy_versions_snapshot
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.order_id = o.id
              AND e.payment_id = o.payment_id AND e.product_id = o.expected_groble_product_id
              AND e.amount_krw = o.actual_amount_krw AND e.event_type = 'payment.completed' AND e.disposition = 'accepted')
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = o.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                   OR coalesce(e.refund_amount_krw,0) > 0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders d WHERE d.payment_id = o.payment_id AND d.id <> o.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients m WHERE m.order_id = o.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox m WHERE m.order_id = o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id IN (source.id, prior.id))
          AND NOT EXISTS (SELECT FROM public.analysis_results s WHERE s.request_id IN (source.id, prior.id))
    );
$$;

CREATE OR REPLACE VIEW public.earlybird_paid_checkpoint_recovery_enrollments AS
    SELECT order_id, source_request_id, media_manifest, NULL::timestamptz AS queued_at
    FROM public.earlybird_vertex_incident_checkpoint_recoveries
    UNION ALL
    SELECT scoped.order_id, scoped.source_request_id, '[]'::jsonb, scoped.queued_at
    FROM public.earlybird_relationship_evidence_recoveries scoped
    WHERE NOT EXISTS (
        SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries legacy
        WHERE legacy.order_id = scoped.order_id OR legacy.source_request_id = scoped.source_request_id
    )
    UNION ALL
    SELECT order_id, source_request_id, '[]'::jsonb, queued_at
    FROM public.earlybird_standard_narrative_replays;

CREATE OR REPLACE FUNCTION public.earlybird_checkpoint_recovery_proven(uuid, uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_vertex_daily_incident_source_v1($1,$2)
        OR public.earlybird_relationship_evidence_recovery_ready($1,$2)
        OR public.earlybird_standard_narrative_replay_proven($1,$2);
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_narrative_replay(p_order_id uuid, p_media_by_job jsonb)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders;
    fulfillment public.earlybird_fulfillments;
    original public.analysis_requests;
    failed public.analysis_requests;
    preflight public.analysis_preflights;
    preparation_id uuid := extensions.gen_random_uuid();
    queue_time timestamptz := clock_timestamp();
    preparation_key text;
BEGIN
    IF jsonb_typeof(p_media_by_job) IS DISTINCT FROM 'object'
       OR octet_length(p_media_by_job::text) > 256000 THEN
        RAISE EXCEPTION 'PAID_STANDARD_REPLAY_INVALID_MEDIA';
    END IF;
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_CAPACITY_DISABLED'; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id = p_order_id FOR UPDATE NOWAIT;
    SELECT * INTO STRICT fulfillment FROM public.earlybird_fulfillments WHERE order_id = paid.id FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_narrative_replays replay WHERE replay.order_id = paid.id)
    THEN RETURN false; END IF;
    IF paid.status <> 'analysis_in_progress' OR fulfillment.status <> 'manual_review'
       OR fulfillment.request_id IS DISTINCT FROM paid.result_request_id OR fulfillment.lease_token IS NOT NULL
       OR fulfillment.last_error_code IS DISTINCT FROM 'ANALYSIS_FAILED'
       OR NOT EXISTS (SELECT FROM public.paid_analysis_priority_recoveries priority WHERE priority.order_id = paid.id)
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments enrolled WHERE enrolled.order_id = paid.id)
       OR EXISTS (SELECT FROM public.paid_narrative_recoveries enrolled WHERE enrolled.order_id = paid.id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_NOT_ELIGIBLE'; END IF;

    SELECT * INTO STRICT failed FROM public.analysis_requests WHERE id = fulfillment.request_id FOR KEY SHARE;
    SELECT * INTO STRICT original FROM public.analysis_requests
    WHERE user_id = paid.user_id AND idempotency_key = 'earlybird:' || paid.id::text FOR KEY SHARE;
    SELECT * INTO STRICT preflight FROM public.analysis_preflights WHERE id = failed.preflight_id FOR KEY SHARE;
    IF preflight.id IS DISTINCT FROM paid.preflight_id
       OR NOT public.analysis_v2_valid_launch_snapshot(preflight.launch_status_snapshot)
       OR NOT public.analysis_v2_valid_plan_catalog_snapshot(preflight.plan_catalog_snapshot)
       OR NOT public.analysis_v2_valid_plan_cards_snapshot(preflight.plan_cards_snapshot)
       OR NOT public.analysis_v2_valid_pricing_snapshot(preflight.pricing_snapshot)
       OR NOT public.analysis_v2_valid_policy_versions_snapshot(preflight.policy_versions_snapshot)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id
           AND (r.status IN ('pending','processing') OR r.idempotency_key LIKE 'earlybird:' || paid.id::text || '.r_'
               AND r.id <> failed.id))
       OR EXISTS (SELECT FROM public.analysis_preflights p WHERE p.user_id = paid.user_id
           AND p.status IN ('pending','processing','ready') AND p.expires_at > queue_time)
       OR NOT EXISTS (
           SELECT FROM public.maintenance_jobs archived
           WHERE archived.state = 'succeeded' AND archived.kind = 'recovery' AND archived.legacy_pending_user_id IS NULL
             AND archived.payload->>'legacy_source_table' = 'earlybird_schema_failure_recoveries'
             AND archived.payload->'schema_version' = '1'::jsonb
             AND archived.payload->'legacy_primary_key' = jsonb_build_object('order_id',paid.id)
             AND archived.payload->'legacy_row'->>'order_id' = paid.id::text
             AND archived.payload->'legacy_row'->>'failed_request_id' = original.id::text
             AND archived.payload->'legacy_row'->>'recovery_preflight_id' = preflight.id::text
             AND archived.content_hash = encode(extensions.digest(convert_to(archived.payload::text,'UTF8'),'sha256'),'hex')
             AND archived.target_key_hash = encode(extensions.digest(convert_to(
                  'supabase-22-legacy-earlybird-retirement-v1:recovery:earlybird_schema_failure_recoveries:'
                  || (archived.payload->'legacy_primary_key')::text,'UTF8'),'sha256'),'hex')
       ) THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_LINEAGE_INVALID'; END IF;

    IF (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id = failed.id) <> 11
       OR (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id = failed.id
           AND r.status = 'succeeded' AND r.logical_provider = 'apify' AND r.credential_slot = 'secondary'
           AND r.run_id IS NOT NULL AND r.run_started_at IS NOT NULL AND r.terminalized_at IS NOT NULL
           AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL) <> 11
       OR (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a WHERE a.request_id = failed.id) <> 4
       OR (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a
           JOIN public.analysis_v2_provider_runs r ON (r.request_id,r.job_key,r.operation_key,r.run_id) =
              (a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id)
           WHERE a.request_id = failed.id AND a.source_request_id = original.id
             AND r.status = 'succeeded' AND r.logical_provider = 'apify' AND r.credential_slot = 'secondary'
             AND r.run_started_at IS NOT NULL AND r.terminalized_at IS NOT NULL
             AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL) <> 4
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id = failed.id::text
           AND b.state <> 'cancelled' AND (b.state = 'reserved' OR b.usage_unknown))
       OR NOT EXISTS (SELECT FROM public.paid_result_email_recipients r WHERE r.order_id = paid.id AND r.expires_at > queue_time)
    THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_COLLECTION_OR_SETTLEMENT_INVALID'; END IF;

    IF (SELECT count(*) FROM jsonb_each(p_media_by_job)) <> 9
       OR EXISTS (SELECT FROM jsonb_each(p_media_by_job) j WHERE j.key !~ '^track:profile-ai:batch:[0-9]+$'
           OR jsonb_typeof(j.value) <> 'array' OR jsonb_array_length(j.value) > 60)
       OR (SELECT count(*) FROM public.analysis_v2_profile_media_inputs i
           WHERE i.request_id = failed.id AND i.input->>'archiveSha256' IS NOT NULL) <> 388
       OR (
           WITH revisions AS (
               SELECT j.key AS job_key, revision->>'candidateId' AS candidate_id, revision->>'stage' AS stage,
                      revision->>'contentSha256' AS content_hash, revision->'artifactKeys' AS keys
               FROM jsonb_each(p_media_by_job) j CROSS JOIN LATERAL jsonb_array_elements(j.value) revision
           )
           SELECT count(*) = 388 AND count(DISTINCT (rev.job_key,rev.stage,rev.candidate_id)) = 388
              AND count(DISTINCT (rev.job_key,rev.stage,rev.content_hash)) = 388
              AND bool_and((rev.candidate_id ~ '^candidate:[0-9a-f]{40}$' AND rev.content_hash ~ '^[0-9a-f]{64}$'
                  AND jsonb_typeof(rev.keys) = 'array'
                  AND jsonb_array_length(rev.keys) BETWEEN 1 AND 11
                  AND jsonb_array_length(rev.keys) = (i.input->>'selectedCount')::integer
                  AND i.input->'failures' = '[]'::jsonb
                  AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(rev.keys) k WHERE (k ~ '^[0-9a-f]{64}$') IS NOT TRUE)
                  AND EXISTS (SELECT FROM public.analysis_order_audit_candidates c
                      WHERE c.request_id = failed.id AND c.candidate_id = rev.candidate_id)) IS TRUE)
           FROM revisions rev JOIN public.analysis_v2_profile_media_inputs i
             ON i.request_id = failed.id AND i.job_key = rev.job_key AND i.stage = rev.stage
             AND i.input->>'archiveSha256' = rev.content_hash
       ) IS NOT TRUE THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_INVALID_MEDIA'; END IF;

    preparation_key := 'earlybird.fulfillment.' || replace(paid.id::text,'-','') || '.r1';
    INSERT INTO public.analysis_preflights (
        id,user_id,idempotency_key,target_instagram_id,status,exclusion_decision,excluded_instagram_id,access_mode,
        launch_status_snapshot,plan_catalog_snapshot,plan_cards_snapshot,pricing_version,pricing_snapshot,
        policy_versions_snapshot,target_followers_count,target_following_count,target_is_private,
        capacity_required_plan_id,required_plan_id,created_at,updated_at,expires_at,ready_at
    ) VALUES (
        preparation_id,paid.user_id,preparation_key,paid.target_instagram_id,'ready',paid.exclusion_decision,paid.excluded_instagram_id,'production',
        preflight.launch_status_snapshot,preflight.plan_catalog_snapshot,preflight.plan_cards_snapshot,preflight.pricing_version,preflight.pricing_snapshot,
        preflight.policy_versions_snapshot,paid.target_followers_count,paid.target_following_count,false,
        preflight.capacity_required_plan_id,preflight.required_plan_id,queue_time,queue_time,queue_time + interval '30 minutes',queue_time
    );
    INSERT INTO public.earlybird_standard_narrative_replays (
        order_id,source_request_id,predecessor_request_id,prepared_preflight_id,media_by_job,queued_at
    ) VALUES (paid.id,failed.id,original.id,preparation_id,p_media_by_job,queue_time);
    IF NOT public.earlybird_standard_narrative_replay_proven(paid.id,failed.id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_PAYMENT_OR_SOURCE_INVALID'; END IF;

    UPDATE public.earlybird_orders SET preflight_id=preparation_id,status='paid',result_request_id=NULL,updated_at=queue_time
    WHERE id=paid.id;
    UPDATE public.earlybird_fulfillments SET status='admission_pending',attempt_count=0,lease_token=NULL,lease_expires_at=NULL,
        next_attempt_at=queue_time,request_id=NULL,operator_admitted_at=queue_time,last_error_code=NULL,last_error_at=NULL,
        completed_at=NULL,manual_review_at=NULL,updated_at=queue_time WHERE order_id=paid.id;
    UPDATE public.earlybird_fulfillments SET capacity_queued_at=queue_time,capacity_waited=true
    WHERE order_id=paid.id AND status='admission_pending' AND capacity_acquired_at IS NULL AND capacity_queued_at=paid.paid_at;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_QUEUE_NOT_READY'; END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_narrative_replay(uuid,jsonb)
    FROM PUBLIC, anon, authenticated, service_role;

-- create_or_replay still anchors the order to its original immutable recovery
-- archive. This proof links that already-validated predecessor to the newer
-- source and to the approved replacement admission.
CREATE FUNCTION public.earlybird_standard_narrative_rebound_ready(p_order_id uuid, p_prior_id uuid, p_preflight_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders o ON o.id = replay.order_id
        JOIN public.earlybird_fulfillments f ON f.order_id = o.id
        JOIN public.analysis_preflights p ON p.id = o.preflight_id AND p.user_id = o.user_id
        JOIN public.analysis_requests source ON source.id = replay.source_request_id
        JOIN public.analysis_preflights old_p ON old_p.id = source.preflight_id
        JOIN public.analysis_preflights prepared ON prepared.id = replay.prepared_preflight_id
        WHERE replay.order_id = p_order_id AND replay.predecessor_request_id = p_prior_id
          AND p.id = p_preflight_id AND o.status = 'paid' AND o.result_request_id IS NULL
          AND f.status IN ('admission_pending', 'retryable_failure') AND f.request_id IS NULL
          AND f.capacity_acquired_at IS NOT NULL AND f.capacity_queued_at = replay.queued_at
          AND public.earlybird_standard_narrative_replay_proven(o.id, source.id)
          AND p.access_mode = 'production' AND p.status = 'ready' AND p.expires_at > statement_timestamp()
          AND p.consumed_request_id IS NULL AND p.admission_status = 'ready'
          AND p.admission_refreshed_at IS NOT NULL AND p.admission_selected_plan_id = o.plan_id
          AND p.admission_entitlement_jti_hash = encode(extensions.digest(
              'earlybird-fulfillment-admission-v1' || chr(10) || o.id::text,'sha256'),'hex')
          AND p.target_instagram_id = o.target_instagram_id AND p.exclusion_decision = o.exclusion_decision
          AND p.excluded_instagram_id IS NOT DISTINCT FROM o.excluded_instagram_id
          AND p.policy_versions_snapshot = source.policy_versions_snapshot
          AND p.launch_status_snapshot = prepared.launch_status_snapshot
          AND p.plan_catalog_snapshot = prepared.plan_catalog_snapshot
          AND p.pricing_version = prepared.pricing_version AND p.pricing_snapshot = prepared.pricing_snapshot
          AND (p.admission_target_followers_count,p.admission_target_following_count)
              = (old_p.admission_target_followers_count,old_p.admission_target_following_count)
          AND (p.id = prepared.id OR p.idempotency_key ~ (
              '^earlybird[.]fulfillment[.]' || replace(o.id::text,'-','') || '([.]r[1-9])?$'))
    );
$$;

-- Rebuy only a previously successful response with definitively attributed
-- settlement, no recoverable response, and no uncertain charge on the exact
-- operation. This leaves the older unknown-usage resolver receipt untouched.
CREATE FUNCTION public.earlybird_standard_narrative_repeat_missing(
    p_request_id uuid, p_source_id uuid, p_operation_key text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders o ON o.id = replay.order_id AND o.result_request_id = p_request_id
        JOIN public.analysis_v2_ai_attempts a ON a.request_id = replay.source_request_id
            AND a.operation_key = p_operation_key AND a.status = 'success'
        JOIN public.vertex_ai_budget_reservations b ON b.run_id = a.request_id::text AND b.order_id = o.id::text
            AND b.operation_key = a.operation_key AND b.attempt = a.attempt
            AND b.model_name = a.model_name AND b.model_location = a.location
        WHERE replay.source_request_id = p_source_id
          AND a.stage IN ('genderResolution','partnerSafety','highRiskNarrative')
          AND a.finish_reason = 'STOP' AND a.usage_complete AND a.terminalized_at IS NOT NULL
          AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd = a.metered_estimated_cost_usd
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
              WHERE c.request_id IN (replay.source_request_id,replay.predecessor_request_id) AND c.operation_key = a.operation_key)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
              WHERE s.request_id IN (replay.source_request_id,replay.predecessor_request_id)
                AND s.operation_key = a.operation_key AND s.status = 'ready' AND s.result_json IS NOT NULL)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations uncertainty
              WHERE uncertainty.run_id IN (replay.source_request_id::text,replay.predecessor_request_id::text)
                AND uncertainty.operation_key = a.operation_key AND uncertainty.state <> 'cancelled'
                AND (uncertainty.state = 'reserved' OR uncertainty.usage_unknown))
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_narrative_replay_proven(uuid,uuid),
    public.earlybird_standard_narrative_rebound_ready(uuid,uuid,uuid),
    public.earlybird_standard_narrative_repeat_missing(uuid,uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         $old$OR public.earlybird_vertex_incident_rebound_admission_ready(v_order.id, v_conflicting_request.id, v_preflight.id)$old$,
         $new$OR public.earlybird_vertex_incident_rebound_admission_ready(v_order.id, v_conflicting_request.id, v_preflight.id)
            OR public.earlybird_standard_narrative_rebound_ready(v_order.id, v_conflicting_request.id, v_preflight.id)$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$      AND prior.job_key = p_job_key AND prior.operation_key = source_operation_key;
    IF NOT FOUND THEN$old$,
         $new$      AND prior.job_key = p_job_key AND prior.operation_key = source_operation_key;
    IF NOT FOUND THEN
        SELECT prior.* INTO original
        FROM public.earlybird_standard_narrative_replays replay
        JOIN public.analysis_v2_recovery_provider_run_adoptions adopted
          ON adopted.request_id = replay.source_request_id AND adopted.source_request_id = replay.predecessor_request_id
        JOIN public.analysis_v2_provider_runs prior
          ON (prior.request_id,prior.job_key,prior.operation_key,prior.run_id) =
             (adopted.source_request_id,adopted.source_job_key,adopted.source_operation_key,adopted.source_run_id)
        WHERE replay.source_request_id = p_source_request_id AND adopted.job_key = p_job_key
          AND adopted.operation_key = p_operation_key AND adopted.destination_input_hash = p_input_hash
          AND prior.input_hash = p_input_hash AND prior.status = 'succeeded';
    END IF;
    IF NOT FOUND AND p_operation_key LIKE 'candidate-likers:%' THEN
        SELECT prior.* INTO original
        FROM public.earlybird_standard_narrative_replays replay
        JOIN public.analysis_v2_provider_runs prior ON prior.request_id = replay.predecessor_request_id
        WHERE replay.source_request_id = p_source_request_id AND prior.status = 'succeeded'
          AND (prior.job_key,prior.operation_key,prior.input_hash) = (p_job_key,source_operation_key,source_input_hash);
    END IF;
    IF NOT FOUND THEN$new$),
        ('public.paid_coupon_profile_replay_load_adoption(uuid,text,uuid,text,text)',
         $old$            WHERE source.request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)
              AND source.run_id = v_run_id AND source.status = 'succeeded'$old$,
         $new$            JOIN public.analysis_v2_recovery_provider_run_adoptions a
              ON (a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id) =
                 (source.request_id,source.job_key,source.operation_key,source.run_id)
            WHERE a.request_id = p_request_id AND a.job_key = p_job_key AND a.operation_key = p_operation_key
              AND a.destination_input_hash = p_provider_input_hash
              AND source.run_id = v_run_id AND source.status = 'succeeded'$new$),
        ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
         $old$    SELECT recovery.media_manifest, recovery.order_id INTO STRICT media, paid_order_id$old$,
         $new$    SELECT coalesce((SELECT scoped.media_by_job->p_job_key FROM public.earlybird_standard_narrative_replays scoped
                   WHERE scoped.source_request_id = source_id), recovery.media_manifest), recovery.order_id
      INTO STRICT media, paid_order_id$new$),
        ('public.load_analysis_v2_ai_preparation(uuid,text)',
         $old$    SELECT COALESCE(
        pg_catalog.jsonb_agg(public.analysis_v2_ai_attempt_json(ai_attempt) ORDER BY ai_attempt.attempt),$old$,
         $new$    -- The optional resolver can proceed without this one unavailable result.
    -- Report it before the paid reservation path and retain the exact old key.
    IF p_operation_key LIKE 'gender-resolution:%' AND EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders paid ON paid.id = replay.order_id AND paid.result_request_id = p_request_id
        JOIN public.vertex_ai_budget_reservations budget ON budget.run_id = replay.predecessor_request_id::text
          AND budget.order_id = paid.id::text AND budget.operation_key = p_operation_key
        WHERE budget.state = 'settled' AND budget.usage_unknown
    ) THEN RAISE EXCEPTION 'PAID_STANDARD_OPTIONAL_RESOLVER_SOURCE_UNKNOWN'; END IF;
    SELECT COALESCE(
        pg_catalog.jsonb_agg(public.analysis_v2_ai_attempt_json(ai_attempt) ORDER BY ai_attempt.attempt),$new$),
        ('public.paid_coupon_ai_replay_sources(uuid)',
         $old$    WHERE incident.request_id IS NOT NULL;$old$,
         $new$    WHERE incident.request_id IS NOT NULL
    UNION ALL
    SELECT replay.predecessor_request_id, 1
    FROM public.earlybird_standard_narrative_replays replay
    WHERE replay.source_request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id);$new$),
        ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
         $old$            WHERE prior.request_id = source_id AND prior.operation_key = p_operation_key$old$,
         $new$            WHERE (prior.request_id = source_id OR EXISTS (
                SELECT FROM public.earlybird_standard_narrative_replays replay
                WHERE replay.source_request_id = source_id AND replay.predecessor_request_id = prior.request_id
            )) AND prior.operation_key = p_operation_key$new$),
        ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
         $old$            WHERE prior.run_id = source_id::TEXT AND prior.operation_key = p_operation_key$old$,
         $new$            WHERE (prior.run_id = source_id::text OR EXISTS (
                SELECT FROM public.earlybird_standard_narrative_replays replay
                WHERE replay.source_request_id = source_id AND replay.predecessor_request_id::text = prior.run_id
            )) AND prior.operation_key = p_operation_key$new$),
        ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
         $old$              AND prior.status IN ('success', 'reserved', 'ambiguous')$old$,
         $new$              AND prior.status IN ('success', 'reserved', 'ambiguous')
              AND (prior.status <> 'success' OR NOT public.earlybird_standard_narrative_repeat_missing(
                  p_request_id, source_id, p_operation_key))$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    RETURN public.analysis_v2_reserve_provider_run_internal($old$,
         $new$    IF EXISTS (SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders paid ON paid.id = replay.order_id WHERE paid.result_request_id = p_request_id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_RETAINED_COLLECTION_REQUIRED'; END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal($new$),
        ('public.analysis_v2_recovery_retention_until(uuid)',
         $old$        public.analysis_v2_paid_failure_retention_until(p_request_id)$old$,
         $new$        public.analysis_v2_paid_failure_retention_until(p_request_id),
        (SELECT failure.created_at + interval '168 hours'
         FROM public.earlybird_standard_narrative_replays replay
         JOIN public.earlybird_orders paid ON paid.id = replay.order_id
         JOIN public.analysis_v2_failure_receipts failure ON failure.request_id = replay.source_request_id
         WHERE p_request_id IN (replay.source_request_id,replay.predecessor_request_id)
           AND paid.status IN ('paid','analysis_in_progress')
           AND failure.created_at + interval '168 hours' > statement_timestamp())$new$)
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF length(definition) - length(replace(definition, patch.before_text, '')) <> length(patch.before_text) THEN
            RAISE EXCEPTION 'PAID_STANDARD_NARRATIVE_REPLAY_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.before_text, patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
