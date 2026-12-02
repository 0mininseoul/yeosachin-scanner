BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The orders and their terminal receipts are the authority for this one incident.
-- Match the original paid request even after the fulfillment points to its successor.
CREATE FUNCTION public.earlybird_vertex_daily_incident_source_v1(
    p_order_id uuid,
    p_failed_request_id uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT EXISTS (
        SELECT 1
        FROM public.earlybird_orders AS paid
        JOIN public.analysis_requests AS failed
          ON failed.id = p_failed_request_id AND failed.user_id = paid.user_id
        JOIN public.analysis_v2_failure_receipts AS receipt ON receipt.request_id = failed.id
        JOIN public.analysis_v2_provider_cleanup_intents AS cleanup
          ON cleanup.request_id = failed.id
         AND cleanup.failed_job_key = receipt.failed_job_key
         AND cleanup.error_code = receipt.error_code
        WHERE paid.id = p_order_id
          AND paid.plan_id IN ('basic', 'standard', 'plus')
          AND paid.disclosure_version = 'earlybird-auto-email-v4'
          AND paid.paid_at IS NOT NULL
          AND paid.seller_reference_confirmed_at IS NOT NULL
          AND paid.payment_id IS NOT NULL
          AND paid.actual_amount_krw > 0
          AND paid.actual_amount_krw <= paid.expected_amount_krw
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND failed.idempotency_key = 'earlybird:' || paid.id::text
          AND failed.pipeline_version = 'v2'
          AND failed.status = 'failed'
          AND failed.error_message = 'VERTEX_AI_BUDGET_DAY_EXHAUSTED'
          AND receipt.error_code = failed.error_message
          AND receipt.created_at >= timestamptz '2026-12-02 22:25:00+09'
          AND receipt.created_at < timestamptz '2026-12-03 09:00:00+09'
          AND cleanup.completed_at IS NOT NULL
          AND EXISTS (
              SELECT 1 FROM public.earlybird_webhook_events AS paid_event
              WHERE paid_event.order_id = paid.id
                AND paid_event.payment_id = paid.payment_id
                AND paid_event.product_id = paid.expected_groble_product_id
                AND paid_event.amount_krw = paid.actual_amount_krw
                AND paid_event.event_type = 'payment.completed'
                AND paid_event.disposition = 'accepted'
          )
          AND EXISTS (
              SELECT 1 FROM public.paid_result_email_recipients AS recipient
              WHERE recipient.order_id = paid.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.paid_result_email_outbox AS email
              WHERE email.order_id = paid.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.analysis_v2_provider_runs AS source_run
              WHERE source_run.request_id = failed.id
                AND (source_run.status NOT IN ('succeeded', 'aborted')
                    OR source_run.run_id IS NULL OR source_run.run_started_at IS NULL
                    OR source_run.terminalized_at IS NULL OR source_run.actual_usage_usd IS NULL
                    OR source_run.usage_reconciled_at IS NULL)
          )
    );
$function$;
REVOKE ALL ON FUNCTION public.earlybird_vertex_daily_incident_source_v1(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

-- This reads the same immutable maintenance receipt as the existing exact replay.
CREATE FUNCTION public.earlybird_vertex_daily_incident_adoption_v1(
    p_order_id uuid,
    p_failed_request_id uuid,
    p_current_preflight_id uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT EXISTS (
        SELECT 1
        FROM public.maintenance_jobs AS archive
        JOIN public.earlybird_orders AS paid ON paid.id = p_order_id
        JOIN public.analysis_preflights AS current ON current.id = paid.preflight_id
        JOIN public.analysis_preflights AS original
          ON original.id::text = archive.payload->'legacy_row'->>'recovery_preflight_id'
        WHERE archive.state = 'succeeded'
          AND archive.legacy_pending_user_id IS NULL
          AND archive.kind = 'recovery'
          AND archive.payload->>'legacy_source_table' = 'earlybird_schema_failure_recoveries'
          AND archive.payload->'schema_version' = '1'::jsonb
          AND archive.payload->'legacy_primary_key' = jsonb_build_object('order_id', paid.id)
          AND archive.payload->'legacy_row'->>'order_id' = paid.id::text
          AND archive.payload->'legacy_row'->>'failed_request_id' = p_failed_request_id::text
          AND archive.content_hash = encode(extensions.digest(convert_to(archive.payload::text, 'UTF8'), 'sha256'), 'hex')
          AND archive.target_key_hash = encode(extensions.digest(convert_to(
              'supabase-22-legacy-earlybird-retirement-v1:' || archive.kind || ':earlybird_schema_failure_recoveries:'
              || (archive.payload->'legacy_primary_key')::text, 'UTF8'), 'sha256'), 'hex')
          AND current.id = p_current_preflight_id
          AND original.user_id = paid.user_id
          AND current.user_id = paid.user_id
          AND original.access_mode = 'production'
          AND current.access_mode = 'production'
          AND public.analysis_v2_valid_recovery_adoption_preflights(paid, original, current)
          AND public.earlybird_vertex_daily_incident_source_v1(paid.id, p_failed_request_id)
    );
$function$;
REVOKE ALL ON FUNCTION public.earlybird_vertex_daily_incident_adoption_v1(uuid, uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    v_routine regprocedure;
    v_definition text;
    v_before text;
    v_after text;
BEGIN
    FOR v_routine, v_before, v_after IN SELECT
        patch.routine::regprocedure, patch.before_text, patch.after_text
        FROM (VALUES
            ('public.recover_earlybird_schema_failed_fulfillment(uuid)',
             $old$       OR v_order.plan_id NOT IN ('basic', 'standard')
       OR v_fulfillment.status <> 'manual_review'$old$,
             $new$       OR v_order.plan_id NOT IN ('basic', 'standard', 'plus')
       OR v_fulfillment.status <> 'manual_review'$new$),
            ('public.recover_earlybird_schema_failed_fulfillment(uuid)',
             $old$       OR v_failed_request.error_message NOT IN (
            'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR',
            'JOB_ATTEMPTS_EXHAUSTED'
          )$old$,
             $new$       OR (
            (v_order.plan_id = 'plus' OR v_failed_request.error_message NOT IN (
                'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR', 'JOB_ATTEMPTS_EXHAUSTED'
            ))
            AND (
                v_fulfillment.last_error_code IS DISTINCT FROM 'ANALYSIS_FAILED'
                OR v_fulfillment.lease_token IS NOT NULL
                OR v_fulfillment.lease_expires_at IS NOT NULL
                OR v_fulfillment.manual_review_at IS NULL
                OR NOT public.earlybird_vertex_daily_incident_source_v1(v_order.id, v_failed_request.id)
            )
          )$new$),
            ('public.recover_earlybird_schema_failed_fulfillment(uuid)',
             $old$    v_selected_rank := CASE v_order.plan_id
        WHEN 'basic' THEN 1 WHEN 'standard' THEN 2 ELSE NULL END;$old$,
             $new$    v_selected_rank := CASE v_order.plan_id
        WHEN 'basic' THEN 1 WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE NULL END;$new$),
            ('public.earlybird_provider_run_adoption_ready(uuid,uuid,uuid)',
             $old$    OR public.earlybird_pfe3_media_artifact_adoption_ready($old$,
             $new$    OR public.earlybird_vertex_daily_incident_adoption_v1(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    )
    OR public.earlybird_pfe3_media_artifact_adoption_ready($new$),
            ('public.analysis_v2_valid_pre_hybrid_recovery_adoption_preflights(public.earlybird_orders,public.analysis_preflights,public.analysis_preflights)',
             $old$    IF p_order.plan_id NOT IN ('basic', 'standard')$old$,
             $new$    IF p_order.plan_id NOT IN ('basic', 'standard', 'plus')
       OR (p_order.plan_id = 'plus' AND NOT EXISTS (
           SELECT 1 FROM public.analysis_requests AS failed
           WHERE failed.idempotency_key = 'earlybird:' || p_order.id::text
             AND public.earlybird_vertex_daily_incident_source_v1(p_order.id, failed.id)
       ))$new$),
            ('public.analysis_v2_valid_retained_admission_adoption_preflights(public.earlybird_orders,public.analysis_preflights,public.analysis_preflights)',
             $old$    IF p_order.plan_id NOT IN ('basic', 'standard')$old$,
             $new$    IF p_order.plan_id NOT IN ('basic', 'standard', 'plus')
       OR (p_order.plan_id = 'plus' AND NOT EXISTS (
           SELECT 1 FROM public.analysis_requests AS failed
           WHERE failed.idempotency_key = 'earlybird:' || p_order.id::text
             AND public.earlybird_vertex_daily_incident_source_v1(p_order.id, failed.id)
       ))$new$),
            ('public.analysis_v2_valid_retained_admission_adoption_preflights(public.earlybird_orders,public.analysis_preflights,public.analysis_preflights)',
             $old$    v_selected_rank := CASE p_order.plan_id WHEN 'basic' THEN 1 ELSE 2 END;$old$,
             $new$    v_selected_rank := CASE p_order.plan_id WHEN 'basic' THEN 1 WHEN 'plus' THEN 3 ELSE 2 END;$new$),
            ('public.analysis_v2_valid_source_adoption_preflights(public.earlybird_orders,public.analysis_preflights,public.analysis_preflights,public.analysis_preflights,uuid,uuid)',
             $old$    IF p_order.plan_id NOT IN ('basic', 'standard')$old$,
             $new$    IF p_order.plan_id NOT IN ('basic', 'standard', 'plus')
       OR (p_order.plan_id = 'plus' AND NOT public.earlybird_vertex_daily_incident_source_v1(
           p_order.id, p_failed_request_id
       ))$new$),
            ('public.analysis_v2_valid_source_adoption_preflights(public.earlybird_orders,public.analysis_preflights,public.analysis_preflights,public.analysis_preflights,uuid,uuid)',
             $old$    v_selected_rank := CASE p_order.plan_id WHEN 'basic' THEN 1 ELSE 2 END;$old$,
             $new$    v_selected_rank := CASE p_order.plan_id WHEN 'basic' THEN 1 WHEN 'plus' THEN 3 ELSE 2 END;$new$)
        ) AS patch(routine, before_text, after_text)
    LOOP
        v_definition := pg_get_functiondef(v_routine);
        IF (length(v_definition) - length(replace(v_definition, v_before, ''))) <> length(v_before) THEN
            RAISE EXCEPTION 'PAID_VERTEX_RECOVERY_DEFINITION_DRIFT %', v_routine;
        END IF;
        EXECUTE replace(v_definition, v_before, v_after);
    END LOOP;
END;
$migration$;

CREATE FUNCTION public.earlybird_vertex_daily_incident_fresh_operation_v1(
    p_request_id uuid,
    p_job_key text,
    p_claim_token uuid,
    p_operation_key text,
    p_input_hash text,
    p_actor_id text,
    p_credential_slot text,
    p_max_charge_usd numeric
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    current_preflight_id uuid;
    paid_order_id uuid;
    original_request_id uuid;
    original_run public.analysis_v2_provider_runs%ROWTYPE;
BEGIN
    IF p_request_id IS NULL OR p_claim_token IS NULL
       OR NOT public.analysis_v2_valid_provider_operation_key(p_operation_key)
       OR p_input_hash IS NULL OR p_input_hash !~ '^[0-9a-f]{64}$'
       OR p_actor_id IS NULL OR p_credential_slot IS NULL
       OR p_max_charge_usd IS NULL OR p_max_charge_usd NOT BETWEEN 0 AND 100000 THEN
        RETURN false;
    END IF;

    SELECT request.preflight_id INTO current_preflight_id
    FROM public.analysis_requests AS request WHERE request.id = p_request_id;
    PERFORM 1 FROM public.analysis_preflights AS preflight
    WHERE preflight.id = current_preflight_id
      AND preflight.consumed_request_id = p_request_id
      AND preflight.status = 'consumed' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM public.analysis_requests AS request
    WHERE request.id = p_request_id AND request.preflight_id = current_preflight_id
      AND request.pipeline_version = 'v2'
      AND request.status IN ('pending', 'processing') FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM public.analysis_pipeline_jobs AS job
    WHERE job.request_id = p_request_id AND job.job_key = p_job_key
      AND job.status = 'processing' AND job.lease_token = p_claim_token
      AND job.lease_expires_at > clock_timestamp()
      AND job.dispatch_workload_role = 'paid' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    SELECT paid.id, failed.id INTO paid_order_id, original_request_id
    FROM public.earlybird_orders AS paid
    JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.order_id = paid.id
    JOIN public.analysis_requests AS failed ON failed.idempotency_key = 'earlybird:' || paid.id::text
    WHERE paid.result_request_id = p_request_id AND paid.preflight_id = current_preflight_id
      AND paid.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
      AND fulfillment.request_id = p_request_id;
    IF NOT FOUND OR NOT public.earlybird_vertex_daily_incident_adoption_v1(
        paid_order_id, original_request_id, current_preflight_id
    ) THEN
        RETURN false;
    END IF;

    SELECT source_run.* INTO original_run
    FROM public.analysis_v2_provider_runs AS source_run
    WHERE source_run.request_id = original_request_id AND source_run.job_key = p_job_key
      AND source_run.operation_key = p_operation_key;
    IF FOUND THEN
        RETURN original_run.status = 'aborted'
            AND original_run.logical_provider = 'apify'
            AND original_run.run_id IS NOT NULL AND original_run.terminalized_at IS NOT NULL
            AND original_run.actual_usage_usd IS NOT NULL
            AND original_run.usage_reconciled_at IS NOT NULL
            AND original_run.input_hash = p_input_hash
            AND original_run.actor_id = p_actor_id
            AND original_run.credential_slot = p_credential_slot
            AND original_run.max_charge_usd = p_max_charge_usd;
    END IF;

    -- A different successful identity in the same job and operation family may
    -- be a collection snapshot that the existing resolver declined to adopt.
    RETURN NOT EXISTS (
        SELECT 1 FROM public.analysis_v2_provider_runs AS source_run
        WHERE source_run.request_id = original_request_id AND source_run.job_key = p_job_key
          AND split_part(source_run.operation_key, ':', 1) = split_part(p_operation_key, ':', 1)
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.earlybird_vertex_daily_incident_fresh_operation_v1(
    uuid, text, uuid, text, text, text, text, numeric
) FROM PUBLIC, anon, authenticated, service_role;

-- Leave exact and cross-count adoption ahead of this exception path. A successful
-- source operation that fails identity verification is never opened again.
DO $migration$
DECLARE
    v_routine constant regprocedure :=
        'public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)';
    v_definition text := pg_get_functiondef(v_routine);
    v_before constant text := $old$    RETURN public.resolve_analysis_v2_recovery_provider_run_pre_pfe3(
        p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
        p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd
    );$old$;
    v_after constant text := $new$    BEGIN
        RETURN public.resolve_analysis_v2_recovery_provider_run_pre_pfe3(
            p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
            p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd
        );
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
        IF SQLERRM <> 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'
           OR p_logical_provider IS DISTINCT FROM 'apify'
           OR NOT public.earlybird_vertex_daily_incident_fresh_operation_v1(
               p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
               p_actor_id, p_credential_slot, p_max_charge_usd
           ) THEN
            RAISE;
        END IF;
        RETURN NULL;
    END;$new$;
BEGIN
    IF (length(v_definition) - length(replace(v_definition, v_before, ''))) <> length(v_before) THEN
        RAISE EXCEPTION 'PAID_VERTEX_RECOVERY_RESOLVER_DRIFT';
    END IF;
    EXECUTE replace(v_definition, v_before, v_after);
END;
$migration$;
COMMIT;
