-- Live production bodies (pg_get_functiondef, read 2026-12-07) that
-- 20261207030000_pin_feature_low_thinking.sql patches by exact-text anchors.
-- The migration test applies the migration to these bodies, not to older CREATEs.
CREATE OR REPLACE FUNCTION public.pin_original_paid_public_display_name_triage()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF NEW.public_display_name_triage IS DISTINCT FROM OLD.public_display_name_triage
           OR NEW.public_display_name_advisory IS DISTINCT FROM OLD.public_display_name_advisory
           OR NEW.paid_gender_rule_v2 IS DISTINCT FROM OLD.paid_gender_rule_v2
           OR NEW.public_profile_text_triage IS DISTINCT FROM OLD.public_profile_text_triage THEN
            RAISE EXCEPTION 'ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE';
        END IF;
        RETURN NEW;
    END IF;
    NEW.public_display_name_triage:=false;
    IF NEW.pipeline_version='v2' AND NEW.plan_access_mode_snapshot='production'
       AND NEW.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
       AND NEW.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
       AND NEW.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id=substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.starts_at<=statement_timestamp()
              AND paid.paid_at>=rollout.starts_at
              AND (paid.user_id,paid.preflight_id,paid.plan_id)=(NEW.user_id,NEW.preflight_id,NEW.selected_plan_id_snapshot)
              AND paid.status IN ('paid','analysis_in_progress') AND paid.result_request_id IS NULL
              AND NOT paid.operator_paid_checkout_pilot
              AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw
              AND EXISTS (SELECT FROM public.earlybird_webhook_events event
                  WHERE (event.order_id,event.payment_id,event.product_id,event.amount_krw)=
                        (paid.id,paid.payment_id,paid.expected_groble_product_id,paid.actual_amount_krw)
                    AND (event.event_type,event.disposition)=('payment.completed','accepted'))
              AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event WHERE event.payment_id=paid.payment_id
                  AND (event.event_type IN ('payment.refunded','payment.cancel_requested')
                       OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0))
        ) INTO NEW.public_display_name_triage;
    END IF;

    NEW.public_display_name_advisory := false;
    IF NEW.public_display_name_triage THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.advisory_starts_at <= statement_timestamp()
              AND paid.paid_at >= rollout.advisory_starts_at
        ) INTO NEW.public_display_name_advisory;
    END IF;

    NEW.paid_gender_rule_v2 := false;
    IF NEW.public_display_name_advisory THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.gender_rule_v2_starts_at <= statement_timestamp()
              AND paid.paid_at >= rollout.gender_rule_v2_starts_at
        ) INTO NEW.paid_gender_rule_v2;
    END IF;

    NEW.public_profile_text_triage := false;
    IF NEW.paid_gender_rule_v2 THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.profile_text_triage_starts_at <= statement_timestamp()
              AND paid.paid_at >= rollout.profile_text_triage_starts_at
        ) INTO NEW.public_profile_text_triage;
    END IF;
    RETURN NEW;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(p_request_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'snapshot', r.policy_versions_snapshot,
        'followupOutputHeadroom', COALESCE(o.followup_output_headroom, false)
    ) || CASE WHEN public.earlybird_standard_0956_resumed_at(p_request_id) IS NOT NULL
        THEN jsonb_build_object('retainedStandard0956UnavailableResolvers',public.earlybird_standard_0956_unavailable_resolvers(p_request_id))
        ELSE '{}'::jsonb END || CASE WHEN public.paid_plus_010417_archive_was_registered_v1(p_request_id)
        THEN '{"paidPlus010417ArchiveRecovery":true}'::jsonb
        WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL
           OR public.paid_basic_204532_archive_was_registered_v1(p_request_id)
        THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END
      || CASE WHEN r.public_display_name_triage
                THEN '{"publicDisplayNameTriage":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN r.public_display_name_advisory
                THEN '{"publicDisplayNameAdvisory":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN EXISTS (SELECT FROM public.paid_basic_profile_2047_recoveries s
            WHERE s.request_id=p_request_id) OR EXISTS (SELECT FROM public.paid_basic_profile_0454_recoveries s
            WHERE s.request_id=p_request_id) OR EXISTS (SELECT FROM public.paid_basic_profile_0152_recoveries s
            WHERE s.request_id=p_request_id) THEN '{"continuedBasicProfileRecovery":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
        THEN '{"continuedBasicProfileRecovery":true,"paidBasic010351Successor":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN EXISTS (SELECT FROM public.paid_basic_profile_142023_recoveries s
            WHERE s.request_id=p_request_id) THEN '{"continuedBasicProfileRecovery":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
        THEN '{"continuedBasicProfileRecovery":true,"paidStandard005408Successor":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN public.earlybird_standard_1053_profile_resume_started(r.id) IS NOT NULL
                                   AND r.status IN ('pending','processing')
               THEN jsonb_build_object('retainedStandard1053Profiles',
                   public.earlybird_standard_1053_profile_replay_rows(r.id))
               ELSE '{}'::jsonb END
        || coalesce((SELECT jsonb_build_object('retainedPlus1037ProfileBatches',
               public.earlybird_plus_1037_profile_replay_rows(r.id,m.opened_at,m.virgin_groups))
             FROM public.earlybird_plus_1037_profile_marker(r.id) m WHERE r.status IN ('pending','processing')),'{}'::jsonb)
      || CASE WHEN (r.paid_gender_rule_v2 OR public.paid_purged_apify_reimport_reopened_v1(r.id)
                OR EXISTS (SELECT FROM public.paid_analysis_resumes resumed
                WHERE resumed.request_id = r.id AND resumed.gender_rule = 'v2'))
                THEN '{"paidGenderRuleV2":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN r.public_profile_text_triage
                THEN '{"publicProfileTextTriage":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r
    LEFT JOIN public.earlybird_fulfillments f ON f.request_id = r.id
    LEFT JOIN public.earlybird_orders o ON o.id = f.order_id
    WHERE r.id = p_request_id AND r.pipeline_version = 'v2'
      AND public.analysis_v2_scheduler_reader_valid_policy_snapshot_v1(r.policy_versions_snapshot);
$function$
;

CREATE OR REPLACE FUNCTION public.analysis_v2_enforce_profile_gender_plan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    IF NEW.job_key LIKE 'track:profile-ai:batch:%'
       AND EXISTS (SELECT FROM public.analysis_requests r WHERE r.id=NEW.request_id AND r.public_display_name_triage)
       AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_gender_plans p
           WHERE (p.request_id,p.job_key)=(NEW.request_id,NEW.job_key))
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_GENDER_PLAN_DRIFT'; END IF;
    IF TG_TABLE_NAME='analysis_v2_ai_attempts' AND NEW.stage='genderTriage' THEN
        IF NEW.media_count<>0 AND EXISTS (
            SELECT FROM public.analysis_v2_profile_gender_plans p
            CROSS JOIN LATERAL jsonb_array_elements(p.groups) g
            WHERE (p.request_id,p.job_key)=(NEW.request_id,NEW.job_key)
              AND g->>'operationKey'=NEW.operation_key AND g->'displayNameOnly'='true'::jsonb
        ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_GENDER_PLAN_DRIFT'; END IF;
    END IF;
    IF NEW.stage = 'featureAnalysis' THEN
        IF (EXISTS (
                SELECT 1 FROM public.analysis_v2_profile_gender_plans p
                 WHERE p.request_id = NEW.request_id AND p.job_key = NEW.job_key
            ) OR EXISTS (
                SELECT 1 FROM public.analysis_v2_profile_media_inputs m
                 WHERE m.request_id = NEW.request_id AND m.job_key = NEW.job_key
            )) AND NOT EXISTS (
                SELECT 1 FROM public.analysis_v2_profile_media_inputs m
                 WHERE m.request_id = NEW.request_id AND m.job_key = NEW.job_key
                   AND m.stage = 'feature_remainder' AND m.input->>'operationKey' = NEW.operation_key
            ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_GENDER_PLAN_DRIFT'; END IF;
        RETURN NEW;
    END IF;
    -- A fresh worker stores the images before pinning the groups. An older
    -- worker cannot insert a claim between those writes, even after a crash.
    IF (EXISTS (SELECT 1 FROM public.analysis_v2_profile_gender_plans p
                WHERE p.request_id = NEW.request_id AND p.job_key = NEW.job_key)
        OR EXISTS (SELECT 1 FROM public.analysis_v2_profile_media_inputs m
                   WHERE m.request_id = NEW.request_id AND m.job_key = NEW.job_key AND m.stage = 'triage'))
       AND NOT EXISTS (
           SELECT 1 FROM public.analysis_v2_profile_gender_plans p, pg_catalog.jsonb_array_elements(p.groups) g
            WHERE p.request_id = NEW.request_id AND p.job_key = NEW.job_key AND g->>'operationKey' = NEW.operation_key
       ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_GENDER_PLAN_DRIFT'; END IF;
    RETURN NEW;
END;
$function$

;
