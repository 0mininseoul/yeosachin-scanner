BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    routine constant regprocedure := 'public.purge_expired_analysis_v2_score_audit_evidence(integer)';
    anchor constant text := '          AND intent.retain_until <= pg_catalog.clock_timestamp()';
    definition text := pg_catalog.pg_get_functiondef(routine);
BEGIN
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
        <> pg_catalog.length(anchor) THEN
        RAISE EXCEPTION 'SCORE_AUDIT_EXPIRY_FENCE_DRIFT';
    END IF;
    -- The same score row is a live worker input until the request terminates.
    EXECUTE pg_catalog.replace(definition, anchor, anchor || $guard$
          AND request.status IN ('completed', 'failed')
          AND (request.status <> 'failed' OR public.paid_coupon_pilot_recovery_hold_until(request.id) IS NULL)$guard$);
END;
$migration$;

CREATE TABLE public.paid_coupon_narrative_recovery_history (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE RESTRICT,
    failure public.analysis_v2_failure_receipts NOT NULL,
    provider_cleanup public.analysis_v2_provider_cleanup_intents NOT NULL,
    original_final_score public.analysis_v2_dag_stage_manifests NOT NULL,
    resumed_at timestamptz NOT NULL
);
ALTER TABLE public.paid_coupon_narrative_recovery_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_coupon_narrative_recovery_history FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_coupon_narrative_recovery_history FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.resume_one_paid_coupon_narrative()
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    paid_order public.earlybird_orders%ROWTYPE;
    request public.analysis_requests%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    original_final_score public.analysis_v2_dag_stage_manifests%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    next_tracks jsonb;
    finalization_done integer;
    finalization_total integer;
    pending_job public.analysis_pipeline_jobs%ROWTYPE;
    rearmed boolean;
    clock_now timestamptz := pg_catalog.clock_timestamp();
    changed integer;
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy AS policy
    WHERE policy.singleton AND policy.max_active = 1 FOR UPDATE;
    IF NOT FOUND OR public.paid_analysis_capacity_available_v1(1) <> 1 THEN
        RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_NO_CAPACITY';
    END IF;

    SELECT o.* INTO STRICT paid_order FROM public.earlybird_orders AS o
    WHERE o.operator_paid_checkout_pilot AND o.plan_id = 'plus'
      AND o.target_instagram_id = 'yo0orami'
      AND o.paid_at >= timestamptz '2026-11-30 21:58:45+09'
      AND o.paid_at < timestamptz '2026-11-30 21:58:46+09'
      AND o.disclosure_version = 'earlybird-auto-email-v4'
      AND o.expected_amount_krw = 10900 AND o.actual_amount_krw = 0
      AND o.status = 'analysis_in_progress'
      AND EXISTS (
          SELECT 1 FROM public.earlybird_webhook_events AS event
          WHERE event.order_id = o.id AND event.payment_id = o.payment_id
            AND event.product_id = o.expected_groble_product_id
            AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
            AND event.amount_krw = 0
      )
    FOR UPDATE;

    PERFORM 1 FROM public.analysis_preflights AS preflight
    JOIN public.earlybird_first15_canary_provider_rearms AS rearm ON rearm.rearmed_preflight_id = preflight.id
    WHERE preflight.consumed_request_id = paid_order.result_request_id
      AND preflight.target_instagram_id = paid_order.target_instagram_id AND preflight.pii_scrubbed_at IS NULL
      AND rearm.order_id = paid_order.id AND rearm.rearm_generation = 2
      AND rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
    FOR UPDATE OF preflight;
    IF NOT FOUND THEN RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_LINEAGE_DRIFT'; END IF;

    SELECT r.* INTO STRICT request FROM public.analysis_requests AS r
    WHERE r.id = paid_order.result_request_id AND r.user_id = paid_order.user_id
      AND r.target_instagram_id = paid_order.target_instagram_id AND r.pipeline_version = 'v2'
      AND r.policy_versions_snapshot->>'aiStage' = 'ai-stage-policy-v2.11'
      AND r.status = 'failed' AND r.error_message = 'ANALYSIS_V2_NARRATIVE_DEPENDENCY_MISSING'
      AND public.paid_coupon_pilot_recovery_hold_until(r.id) > clock_now
    FOR UPDATE;
    SELECT f.* INTO STRICT failure FROM public.analysis_v2_failure_receipts AS f
    WHERE f.request_id = request.id AND f.failed_job_key = 'track:narratives:batch:0'
      AND f.error_code = 'ANALYSIS_V2_NARRATIVE_DEPENDENCY_MISSING'
    FOR UPDATE;
    SELECT i.* INTO STRICT cleanup FROM public.analysis_v2_provider_cleanup_intents AS i
    WHERE i.request_id = request.id AND i.completed_at IS NOT NULL
      AND i.failed_job_key = failure.failed_job_key AND i.error_code = failure.error_code
    FOR UPDATE;
    SELECT d.* INTO STRICT original_final_score FROM public.analysis_v2_dag_stage_manifests AS d
    JOIN public.analysis_v2_score_audit_intents AS audit ON audit.request_id = d.request_id
    WHERE d.request_id = request.id AND d.stage_kind = 'final_score' AND d.narrative_count = 2
      AND audit.source_result_hash = d.result_hash AND audit.intent_status = 'released'
    FOR UPDATE OF d;
    SELECT p.* INTO STRICT progress FROM public.analysis_progress_state AS p
    WHERE p.request_id = request.id AND p.status = 'failed'
      AND p.tracks->'relationshipAi'->>'state' = 'completed'
      AND p.tracks->'interactions'->>'state' = 'completed'
      AND p.tracks->'finalization'->>'state' = 'failed'
    FOR UPDATE;

    IF EXISTS (SELECT 1 FROM public.analysis_pipeline_jobs AS j
               WHERE j.request_id = request.id AND j.status IN ('pending','processing'))
       OR EXISTS (SELECT 1 FROM public.paid_result_email_outbox AS m WHERE m.order_id = paid_order.id)
       OR EXISTS (SELECT 1 FROM public.analysis_v2_result_summaries AS s WHERE s.request_id = request.id)
       OR (SELECT count(*) FROM public.analysis_v2_ai_attempts AS a WHERE a.request_id = request.id
           AND a.stage = 'highRiskNarrative' AND a.attempt = 1) <> 2
       OR EXISTS (SELECT 1 FROM public.analysis_v2_ai_attempts AS a WHERE a.request_id = request.id
                   AND a.stage = 'highRiskNarrative' AND a.attempt > 1)
       OR (SELECT count(*) FROM public.analysis_v2_ai_result_checkpoints AS c WHERE c.request_id = request.id
           AND c.stage = 'highRiskNarrative') <> 1
       OR EXISTS (SELECT 1 FROM public.analysis_v2_ai_scoring_stage_checkpoints AS s
                   WHERE s.request_id = request.id AND s.stage_kind = 'final_score')
       OR (SELECT count(*) FROM public.analysis_v2_ai_scoring_stage_checkpoints AS s
           WHERE s.request_id = request.id AND s.stage_kind IN ('screening','reverse_likes','partner_safety')) <> 3
       OR (SELECT count(*) FROM public.analysis_v2_ai_scoring_stage_checkpoints AS s
           WHERE s.request_id = request.id AND s.stage_kind = 'profile_ai_batch') <> 14 THEN
        RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_EVIDENCE_DRIFT';
    END IF;

    -- Move the two terminal fences into immutable recovery history. The
    -- standard terminal path must have room for a new receipt if this fails.
    INSERT INTO public.paid_coupon_narrative_recovery_history (
        request_id, failure, provider_cleanup, original_final_score, resumed_at
    ) VALUES (request.id, failure, cleanup, original_final_score, clock_now);
    DELETE FROM public.analysis_v2_failure_receipts WHERE request_id = request.id;
    DELETE FROM public.analysis_v2_provider_cleanup_intents WHERE request_id = request.id;
    -- The worker skips scoring if an active DAG manifest already exists.
    -- Put the exact prior manifest in history before allowing the rebuild.
    DELETE FROM public.analysis_v2_dag_stage_manifests
    WHERE request_id = request.id AND stage_kind = 'final_score';

    -- Keep the old delivered dispatch identity for Cloud Tasks recovery. It
    -- proves absence before assigning a new generation; g1 is never reused.
    UPDATE public.analysis_pipeline_jobs AS j
    SET status = 'pending', completed_at = NULL, completion_token = NULL,
        completion_fanout_hash = NULL, updated_at = clock_now
    WHERE j.request_id = request.id AND j.dispatch_state = 'delivered'
      AND j.dispatch_generation = 1 AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2
      AND (
          (j.job_key = 'coordinator:join:final-score' AND j.status = 'completed')
          OR (j.job_key = failure.failed_job_key AND j.status = 'failed' AND j.input_hash = failure.failed_job_input_hash
              AND 'coordinator:join:final-score' = ANY(j.required_job_keys))
      );
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> 2 THEN RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_JOB_DRIFT'; END IF;

    finalization_done := (progress.tracks->'finalization'->>'done')::integer - 1;
    finalization_total := (progress.tracks->'finalization'->>'total')::integer;
    IF finalization_done < 0 OR finalization_total <= finalization_done THEN
        RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_PROGRESS_DRIFT';
    END IF;
    next_tracks := pg_catalog.jsonb_set(progress.tracks, '{finalization}', pg_catalog.jsonb_build_object(
        'state', 'running', 'stageCode', 'FINAL_SCORE_CALCULATING', 'done', finalization_done,
        'total', finalization_total, 'progressBp', finalization_done * 10000 / finalization_total
    ));
    UPDATE public.analysis_progress_state AS p
    SET revision = p.revision + 1, status = 'processing', background_processing = true,
        progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks, 'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint(
            'processing', true, next_tracks, NULL, NULL
        ), updated_at = clock_now
    WHERE p.request_id = request.id;

    UPDATE public.analysis_requests AS r
    SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'finalization', progress_step = 'V2 analysis finalization'
    WHERE r.id = request.id;
    UPDATE public.earlybird_fulfillments AS f
    SET status = 'analysis_in_progress', manual_review_at = NULL, last_error_code = NULL, last_error_at = NULL,
        capacity_acquired_at = COALESCE(f.capacity_acquired_at, clock_now), updated_at = clock_now
    WHERE f.order_id = paid_order.id AND f.request_id = request.id
      AND f.status = 'manual_review' AND f.last_error_code = 'ANALYSIS_FAILED';
    IF NOT FOUND THEN RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_FULFILLMENT_DRIFT'; END IF;

    -- The operator must confirm both old Cloud Tasks are absent before this
    -- procedure is called. From commit onward, only g2 can be delivered.
    FOR pending_job IN SELECT j.* FROM public.analysis_pipeline_jobs AS j
        WHERE j.request_id = request.id AND j.status = 'pending'
    LOOP
        SELECT d.rearmed INTO STRICT rearmed FROM public.rearm_analysis_v2_job_dispatch_v2(
            request.id, pending_job.job_key, pending_job.dispatch_generation,
            pending_job.dispatch_reservation_token, pg_catalog.gen_random_uuid(), 'paid', 2::smallint
        ) AS d;
        IF NOT rearmed THEN RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_DISPATCH_DRIFT'; END IF;
    END LOOP;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.resume_one_paid_coupon_narrative() FROM PUBLIC, anon, authenticated, service_role;

-- A changed prompt or a third candidate must never open a new operation
-- during this recovery. Existing tightly fenced attempt two is the only call.
DO $migration$
DECLARE
    routine constant regprocedure := 'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)';
    anchor constant text := '    IF p_attempt > 1 THEN';
    definition text := pg_catalog.pg_get_functiondef(routine);
BEGIN
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
        <> pg_catalog.length(anchor) THEN
        RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_ATTEMPT_GUARD_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(definition, anchor, $guard$    IF p_attempt = 1 AND p_metadata->>'stage' = 'highRiskNarrative'
       AND EXISTS (SELECT 1 FROM public.paid_coupon_narrative_recovery_history AS h WHERE h.request_id = p_request_id)
    THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE', ERRCODE = 'P0001';
    END IF;

$guard$ || anchor);
END;
$migration$;

-- Confirm the deterministic rebuild matches the original DAG manifest before
-- opening the one approved model attempt.
DO $migration$
DECLARE
    routine constant regprocedure := 'public.can_retry_settled_coupon_narrative(uuid,text)';
    anchor constant text := '          AND source.operation_key = p_operation_key AND source.stage = ''highRiskNarrative''';
    definition text := pg_catalog.pg_get_functiondef(routine);
BEGIN
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
        <> pg_catalog.length(anchor) THEN
        RAISE EXCEPTION 'COUPON_NARRATIVE_RESUME_SCORE_FENCE_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(definition, anchor, anchor || $guard$
          AND EXISTS (
              SELECT 1 FROM public.analysis_v2_ai_scoring_stage_checkpoints AS rebuilt
              JOIN public.paid_coupon_narrative_recovery_history AS history
                ON history.request_id = rebuilt.request_id
                 AND (history.original_final_score).result_hash = rebuilt.result_hash
              JOIN public.analysis_v2_dag_stage_manifests AS restored
                ON restored.request_id = rebuilt.request_id AND restored.stage_kind = rebuilt.stage_kind
                 AND restored.result_hash = rebuilt.result_hash
              WHERE rebuilt.request_id = request.id AND rebuilt.stage_kind = 'final_score'
          )$guard$);
END;
$migration$;

COMMIT;
