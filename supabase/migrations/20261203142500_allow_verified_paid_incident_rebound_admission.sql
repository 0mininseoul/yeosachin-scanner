BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Standard recovery uses an expired, scrubbed preparation row as adoption
-- evidence. Orders already enrolled from this incident can instead prove the
-- retained original admission against the signed payment and sealed lineage.
CREATE FUNCTION public.earlybird_vertex_incident_rebound_admission_ready(
    p_order_id UUID, p_source_request_id UUID, p_preflight_id UUID
) RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = '' AS $function$
    SELECT EXISTS (
        SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries enrollment
        JOIN public.earlybird_orders paid ON paid.id = enrollment.order_id
        JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid.id
        JOIN public.analysis_requests original_request ON original_request.id = enrollment.source_request_id
        JOIN public.analysis_preflights original ON original.id = original_request.preflight_id
        JOIN public.analysis_preflights rebound ON rebound.id = paid.preflight_id
        JOIN public.maintenance_jobs archive ON archive.state = 'succeeded'
          AND archive.kind = 'recovery' AND archive.legacy_pending_user_id IS NULL
          AND archive.payload->>'legacy_source_table' = 'earlybird_schema_failure_recoveries'
          AND archive.payload->'schema_version' = '1'::JSONB
          AND archive.payload->'legacy_primary_key' = jsonb_build_object('order_id', paid.id)
          AND archive.payload->'legacy_row'->>'order_id' = paid.id::TEXT
          AND archive.payload->'legacy_row'->>'failed_request_id' = original_request.id::TEXT
        JOIN public.analysis_preflights preparation
          ON preparation.id::TEXT = archive.payload->'legacy_row'->>'recovery_preflight_id'
        WHERE paid.id = p_order_id AND original_request.id = p_source_request_id
          AND rebound.id = p_preflight_id
          AND paid.status = 'paid' AND paid.result_request_id IS NULL
          AND fulfillment.request_id IS NULL AND fulfillment.capacity_acquired_at IS NOT NULL
          AND fulfillment.capacity_queued_at = paid.paid_at
          AND (fulfillment.status IN ('admission_pending', 'retryable_failure') OR
               (fulfillment.status = 'manual_review' AND fulfillment.last_error_code = 'PROVIDER_RUN_ADOPTION_REQUIRED'))
          AND public.earlybird_vertex_daily_incident_source_v1(paid.id, original_request.id)
          AND archive.content_hash = encode(extensions.digest(convert_to(archive.payload::TEXT, 'UTF8'), 'sha256'), 'hex')
          AND archive.target_key_hash = encode(extensions.digest(convert_to(
              'supabase-22-legacy-earlybird-retirement-v1:recovery:earlybird_schema_failure_recoveries:'
                || (archive.payload->'legacy_primary_key')::TEXT, 'UTF8'), 'sha256'), 'hex')
          AND preparation.user_id = paid.user_id AND preparation.access_mode = 'production'
          AND preparation.idempotency_key = 'earlybird.schema-recovery.' || replace(paid.id::TEXT, '-', '')
          AND rebound.user_id = paid.user_id AND rebound.access_mode = 'production'
          AND rebound.status = 'ready' AND rebound.expires_at > statement_timestamp()
          AND rebound.consumed_request_id IS NULL AND rebound.admission_status = 'ready'
          AND rebound.admission_refreshed_at IS NOT NULL AND rebound.admission_selected_plan_id = paid.plan_id
          AND rebound.admission_entitlement_jti_hash = encode(extensions.digest(
              'earlybird-fulfillment-admission-v1' || chr(10) || paid.id::TEXT, 'sha256'), 'hex')
          AND (rebound.id = preparation.id OR rebound.idempotency_key ~ (
              '^earlybird[.]fulfillment[.]' || replace(paid.id::TEXT, '-', '') || '([.]r[1-9])?$'))
          AND rebound.target_instagram_id = paid.target_instagram_id
          AND rebound.exclusion_decision = paid.exclusion_decision
          AND rebound.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id
          AND rebound.policy_versions_snapshot = original_request.policy_versions_snapshot
          AND rebound.policy_versions_snapshot = preparation.policy_versions_snapshot
          AND rebound.launch_status_snapshot = preparation.launch_status_snapshot
          AND rebound.plan_catalog_snapshot = preparation.plan_catalog_snapshot
          AND rebound.pricing_version = preparation.pricing_version
          AND rebound.pricing_snapshot = preparation.pricing_snapshot
          AND original.user_id = paid.user_id AND original.access_mode = 'production'
          AND original.status = 'consumed' AND original.consumed_request_id = original_request.id
          AND original.admission_status = 'ready' AND original.admission_selected_plan_id = paid.plan_id
          AND original.admission_target_followers_count = rebound.admission_target_followers_count
          AND original.admission_target_following_count = rebound.admission_target_following_count
          AND rebound.admission_target_followers_count = rebound.target_followers_count
          AND rebound.admission_target_following_count = rebound.target_following_count
    );
$function$;

REVOKE ALL ON FUNCTION public.earlybird_vertex_incident_rebound_admission_ready(UUID, UUID, UUID)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    definition TEXT := pg_get_functiondef('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)'::regprocedure);
    prior TEXT := $prior$        ) AND NOT public.earlybird_provider_run_adoption_ready(
            v_order.id, v_conflicting_request.id, v_preflight.id
        ) THEN$prior$;
    replacement TEXT := $replacement$        ) AND NOT (
            public.earlybird_provider_run_adoption_ready(v_order.id, v_conflicting_request.id, v_preflight.id)
            OR public.earlybird_vertex_incident_rebound_admission_ready(v_order.id, v_conflicting_request.id, v_preflight.id)
        ) THEN$replacement$;
BEGIN
    IF length(definition) - length(replace(definition, prior, '')) <> length(prior) THEN
        RAISE EXCEPTION 'PAID_VERTEX_INCIDENT_REBOUND_ADMISSION_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, prior, replacement);
END;
$migration$;

COMMIT;
