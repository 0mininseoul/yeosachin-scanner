BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Enrollment requires separate operator verification of the saved datasets:
-- both sides pass the current writer, and the older writer rejects a C1 name.
CREATE TABLE public.earlybird_relationship_evidence_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.earlybird_relationship_evidence_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_relationship_evidence_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_relationship_evidence_recoveries FROM PUBLIC, anon, authenticated, service_role;

CREATE VIEW public.earlybird_paid_checkpoint_recovery_enrollments AS
    SELECT order_id, source_request_id, media_manifest, NULL::timestamptz AS queued_at
    FROM public.earlybird_vertex_incident_checkpoint_recoveries
    UNION ALL
    SELECT scoped.order_id, scoped.source_request_id, '[]'::jsonb, scoped.queued_at
    FROM public.earlybird_relationship_evidence_recoveries scoped
    WHERE NOT EXISTS (
        SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries legacy
        WHERE legacy.order_id = scoped.order_id OR legacy.source_request_id = scoped.source_request_id
    );
REVOKE ALL ON public.earlybird_paid_checkpoint_recovery_enrollments FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.earlybird_relationship_evidence_recovery_ready(p_order_id uuid, p_source_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_relationship_evidence_recoveries scope
        JOIN public.earlybird_orders paid ON paid.id = scope.order_id
        JOIN public.users buyer ON buyer.id = paid.user_id AND buyer.lifecycle = 'active'
        JOIN public.analysis_requests source ON source.id = scope.source_request_id AND source.user_id = paid.user_id
        JOIN public.analysis_preflights preflight ON preflight.id = source.preflight_id AND preflight.user_id = paid.user_id
        JOIN public.analysis_v2_failure_receipts failure ON failure.request_id = source.id
        JOIN public.analysis_pipeline_jobs relations ON relations.request_id = source.id
            AND relations.job_key = failure.failed_job_key AND relations.input_hash = failure.failed_job_input_hash
        JOIN public.analysis_pipeline_jobs profile ON profile.request_id = source.id
            AND profile.job_key = 'track:target-evidence:collect' AND profile.status = 'completed'
        JOIN public.analysis_v2_provider_cleanup_intents cleanup ON cleanup.request_id = source.id
            AND cleanup.failed_job_key = relations.job_key AND cleanup.failed_job_input_hash = relations.input_hash
            AND cleanup.error_code = failure.error_code AND cleanup.completed_at IS NOT NULL
        WHERE scope.order_id = p_order_id AND scope.source_request_id = p_source_request_id
          AND paid.plan_id IN ('basic', 'standard') AND NOT paid.operator_paid_checkout_pilot
          AND paid.disclosure_version = 'earlybird-auto-email-v4'
          AND paid.paid_at >= timestamptz '2026-12-02 00:00:00+09'
          AND paid.paid_at < timestamptz '2026-12-03 00:00:00+09'
          AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
          AND paid.actual_amount_krw BETWEEN 1 AND paid.expected_amount_krw
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND source.idempotency_key = 'earlybird:' || paid.id::text
          AND source.pipeline_version = 'v2' AND source.status = 'failed'
          AND source.error_message = 'ANALYSIS_V2_EVIDENCE_INVALID'
          AND failure.error_code = source.error_message
          AND failure.failed_job_key = 'track:relationships:collect'
          AND failure.created_at < timestamptz '2026-12-03 01:51:31+09'
          AND relations.status = 'failed' AND relations.attempt_count = 1
          AND preflight.consumed_request_id = source.id AND preflight.status = 'consumed' AND preflight.access_mode = 'production'
          AND preflight.admission_status = 'ready' AND preflight.admission_refreshed_at IS NOT NULL
          AND preflight.admission_selected_plan_id = paid.plan_id
          AND preflight.admission_target_followers_count = paid.target_followers_count
          AND preflight.admission_target_following_count = paid.target_following_count
          AND preflight.policy_versions_snapshot = source.policy_versions_snapshot
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE event.order_id = paid.id AND event.payment_id = paid.payment_id
                AND event.product_id = paid.expected_groble_product_id AND event.amount_krw = paid.actual_amount_krw
                AND event.event_type = 'payment.completed' AND event.disposition = 'accepted')
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event WHERE event.payment_id = paid.payment_id
              AND (event.event_type IN ('payment.refunded','payment.cancel_requested') OR event.refunded_at IS NOT NULL
                   OR coalesce(event.refund_amount_krw,0)>0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate WHERE duplicate.payment_id = paid.payment_id AND duplicate.id <> paid.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries x
              WHERE x.order_id = paid.id OR x.source_request_id = source.id)
          AND NOT EXISTS (SELECT FROM public.paid_narrative_recoveries x WHERE x.order_id = paid.id)
          AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds x WHERE x.order_id = paid.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients x WHERE x.order_id = paid.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox x WHERE x.order_id = paid.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE x.request_id = source.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id = source.id::text)
          AND NOT EXISTS (SELECT FROM public.analysis_results x WHERE x.request_id = source.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries x WHERE x.request_id = source.id)
          AND (SELECT array_agg(split_part(run.operation_key, ':', 1) ORDER BY split_part(run.operation_key, ':', 1))
                FROM public.analysis_v2_provider_runs run
                WHERE run.request_id = source.id
                  AND run.status = 'succeeded' AND run.logical_provider = 'apify'
                  AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
                  AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                  AND (
                    (run.job_key = relations.job_key AND run.job_claim_token = failure.failed_claim_token
                     AND run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies')
                    OR (run.job_key = profile.job_key AND run.actor_id = 'apify/instagram-profile-scraper')
                  )) = ARRAY['relationship-followers','relationship-following','target-profile']
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = source.id) = 3
    );
$$;
REVOKE ALL ON FUNCTION public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.earlybird_checkpoint_recovery_proven(uuid, uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_vertex_daily_incident_source_v1($1,$2)
        OR public.earlybird_relationship_evidence_recovery_ready($1,$2);
$$;
REVOKE ALL ON FUNCTION public.earlybird_checkpoint_recovery_proven(uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;

-- Keep the existing queue, recovery preflight and provider adoption contracts.
-- The former Vertex cohort and its original proof remain unchanged.
DO $migration$
DECLARE
    entry record;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        ('public.recover_earlybird_schema_failed_fulfillment(uuid)',
         'public.earlybird_vertex_daily_incident_source_v1(v_order.id, v_failed_request.id)',
         'public.earlybird_checkpoint_recovery_proven(v_order.id, v_failed_request.id)'),
        ('public.earlybird_vertex_daily_incident_adoption_v1(uuid,uuid,uuid)',
         'public.earlybird_vertex_daily_incident_source_v1(paid.id, p_failed_request_id)',
         'public.earlybird_checkpoint_recovery_proven(paid.id, p_failed_request_id)'),
        ('public.earlybird_vertex_incident_checkpoint_source(uuid)',
         'public.earlybird_vertex_daily_incident_source_v1(recovery.order_id, recovery.source_request_id)',
         'public.earlybird_checkpoint_recovery_proven(recovery.order_id, recovery.source_request_id)'),
        ('public.earlybird_vertex_incident_checkpoint_source(uuid)',
         'public.earlybird_vertex_incident_checkpoint_recoveries enrolled',
         'public.earlybird_paid_checkpoint_recovery_enrollments enrolled'),
        ('public.finish_earlybird_vertex_incident_preflight(uuid,integer,uuid)',
         'public.earlybird_vertex_daily_incident_source_v1(recovery.order_id, recovery.source_request_id)',
         'public.earlybird_checkpoint_recovery_proven(recovery.order_id, recovery.source_request_id)'),
        ('public.finish_earlybird_vertex_incident_preflight(uuid,integer,uuid)',
         'public.earlybird_vertex_incident_checkpoint_recoveries enrolled',
         'public.earlybird_paid_checkpoint_recovery_enrollments enrolled'),
        ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
         'public.earlybird_vertex_incident_checkpoint_recoveries recovery',
         'public.earlybird_paid_checkpoint_recovery_enrollments recovery'),
        ('public.earlybird_vertex_incident_rebound_admission_ready(uuid,uuid,uuid)',
         'public.earlybird_vertex_daily_incident_source_v1(paid.id, original_request.id)',
         'public.earlybird_checkpoint_recovery_proven(paid.id, original_request.id)'),
        ('public.earlybird_vertex_incident_rebound_admission_ready(uuid,uuid,uuid)',
         'public.earlybird_vertex_incident_checkpoint_recoveries enrollment',
         'public.earlybird_paid_checkpoint_recovery_enrollments enrollment'),
        ('public.earlybird_vertex_incident_rebound_admission_ready(uuid,uuid,uuid)',
         'fulfillment.capacity_queued_at = paid.paid_at',
         'fulfillment.capacity_queued_at = coalesce(enrollment.queued_at, paid.paid_at)')
    ) AS changes(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(entry.signature::regprocedure);
        IF length(definition) - length(replace(definition, entry.before_text, '')) <> length(entry.before_text)
        THEN RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_ROUTINE_DRIFT %', entry.signature; END IF;
        EXECUTE replace(definition, entry.before_text, entry.after_text);
    END LOOP;
END;
$migration$;

CREATE FUNCTION public.enqueue_earlybird_relationship_evidence_recovery(p_order_id uuid, p_source_request_id uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    v_queued_at timestamptz;
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy
    WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_CAPACITY_DISABLED'; END IF;

    INSERT INTO public.earlybird_relationship_evidence_recoveries (order_id, source_request_id)
    SELECT paid.id, paid.result_request_id FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid.id
    WHERE paid.id = p_order_id AND paid.result_request_id = p_source_request_id
      AND paid.status = 'analysis_in_progress' AND fulfillment.status = 'manual_review'
    ON CONFLICT DO NOTHING
    RETURNING queued_at INTO v_queued_at;
    IF NOT FOUND THEN RETURN false; END IF;

    IF NOT public.earlybird_relationship_evidence_recovery_ready(p_order_id, p_source_request_id) THEN
        RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_SOURCE_INELIGIBLE';
    END IF;
    PERFORM public.recover_earlybird_schema_failed_fulfillment(p_order_id);

    -- The normal rearm restores the historical paid time. This scoped repair
    -- joins at enrollment time, with the same timestamp retained for rebound.
    UPDATE public.earlybird_fulfillments fulfillment
    SET capacity_queued_at = v_queued_at, capacity_waited = true
    FROM public.earlybird_orders paid
    WHERE paid.id = p_order_id AND fulfillment.order_id = paid.id AND fulfillment.status = 'admission_pending'
      AND fulfillment.request_id IS NULL AND fulfillment.capacity_queued_at = paid.paid_at
      AND fulfillment.capacity_acquired_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_QUEUE_NOT_READY'; END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_relationship_evidence_recovery(uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;

