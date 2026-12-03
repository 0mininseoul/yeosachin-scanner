BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE TABLE public.analysis_v2_display_name_triage_rollout (
    singleton boolean PRIMARY KEY CHECK (singleton),
    starts_at timestamptz
);
ALTER TABLE public.analysis_v2_display_name_triage_rollout ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analysis_v2_display_name_triage_rollout FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.analysis_v2_display_name_triage_rollout FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO public.analysis_v2_display_name_triage_rollout VALUES (true,NULL);

ALTER TABLE public.analysis_requests ADD COLUMN public_display_name_triage boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.pin_original_paid_public_display_name_triage()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF NEW.public_display_name_triage IS DISTINCT FROM OLD.public_display_name_triage THEN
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
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.pin_original_paid_public_display_name_triage() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER pin_original_paid_public_display_name_triage
    BEFORE INSERT OR UPDATE OF public_display_name_triage ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();

-- Before opening new requests, deploy a worker that sends the marked plan shape.
-- Requests without a stored policy retain the original array payload and plan rules.
DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN r.public_display_name_triage
                THEN '{"publicDisplayNameTriage":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
        ('public.lock_analysis_v2_profile_plan_job(uuid,text,uuid,text)',
         $old$v_plan IS DISTINCT FROM 'standard'$old$,
         $new$(v_plan IS DISTINCT FROM 'standard' AND NOT EXISTS (
           SELECT FROM public.analysis_requests r WHERE r.id=p_request_id AND r.public_display_name_triage
             AND v_plan IN ('basic','plus')))$new$),
        ('public.pin_analysis_v2_profile_gender_plan(uuid,text,uuid,text,jsonb)',
         $old$    PERFORM public.lock_analysis_v2_profile_plan_job(p_request_id, p_job_key, p_claim_token, p_input_hash);
    SELECT p.groups INTO v_groups$old$,
         $new$    PERFORM public.lock_analysis_v2_profile_plan_job(p_request_id, p_job_key, p_claim_token, p_input_hash);
    IF EXISTS (SELECT FROM public.analysis_requests r WHERE r.id=p_request_id AND r.public_display_name_triage) THEN
        IF jsonb_typeof(p_groups) IS DISTINCT FROM 'object'
           OR p_groups->'displayNameTriage' IS DISTINCT FROM 'true'::jsonb
           OR p_groups - ARRAY['displayNameTriage','groups'] <> '{}'::jsonb THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_GENDER_PLAN_POLICY_MISMATCH';
        END IF;
        p_groups:=p_groups->'groups';
    ELSIF jsonb_typeof(p_groups)='array' AND EXISTS (
        SELECT FROM jsonb_array_elements(p_groups) g WHERE g ? 'displayNameOnly'
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_GENDER_PLAN_POLICY_MISMATCH';
    END IF;
    SELECT p.groups INTO v_groups$new$),
        ('public.pin_analysis_v2_profile_gender_plan(uuid,text,uuid,text,jsonb)',
         $old$OR g - 'operationKey' - 'accountIds' <> '{}'::JSONB$old$,
         $new$OR g - 'operationKey' - 'accountIds' - 'displayNameOnly' <> '{}'::JSONB
            OR (g ? 'displayNameOnly' AND g->'displayNameOnly' IS DISTINCT FROM 'true'::jsonb)$new$),
        ('public.analysis_v2_enforce_profile_gender_plan()',
         $old$    IF NEW.stage = 'featureAnalysis' THEN$old$,
         $new$    IF NEW.job_key LIKE 'track:profile-ai:batch:%'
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
    IF NEW.stage = 'featureAnalysis' THEN$new$),
        ('public.analysis_v2_result_valid_media_context(jsonb)',
         $old$       ] <> '{}'::JSONB
       OR p_value->>'bundleId'$old$,
         $new$       ] - 'triageEvidenceBasis' <> '{}'::JSONB
       OR (p_value ? 'triageEvidenceBasis'
           AND p_value->>'triageEvidenceBasis' IS DISTINCT FROM 'display_name_only')
       OR p_value->>'bundleId'$new$),
        ('public.analysis_v2_result_valid_media_context(jsonb)',
         $old$       OR pg_catalog.jsonb_array_length(p_value->'triageAnalyzedSelectionIds') NOT BETWEEN 1 AND 5$old$,
         $new$       OR jsonb_array_length(p_value->'triageAnalyzedSelectionIds') > 5
       OR (jsonb_array_length(p_value->'triageAnalyzedSelectionIds')=0)
          IS DISTINCT FROM (p_value ? 'triageEvidenceBasis')$new$)
    ) AS patches(signature,before_text,after_text)
    LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'ANALYSIS_V2_DISPLAY_NAME_TRIAGE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

CREATE FUNCTION public.enforce_paid_public_display_name_result_evidence()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF NEW.media_context->>'triageEvidenceBasis' IS DISTINCT FROM 'display_name_only' THEN
        RETURN NEW;
    END IF;
    IF NEW.feature_operation_key IS NULL OR NEW.feature_result_hash IS NULL
       OR jsonb_array_length(NEW.media_context->'featureAnalyzedSelectionIds')=0
       OR NOT EXISTS (
           SELECT FROM public.analysis_requests request
           JOIN public.analysis_v2_profile_gender_plans plan ON plan.request_id=request.id
             AND plan.job_key='track:profile-ai:batch:'||NEW.batch::text
           CROSS JOIN LATERAL jsonb_array_elements(plan.groups) planned(value)
           JOIN public.analysis_v2_scheduler_operations operation ON (operation.request_id,operation.job_key,operation.operation_key)=
               (plan.request_id,plan.job_key,planned.value->>'operationKey')
           CROSS JOIN LATERAL jsonb_array_elements(operation.result_json->'results') member(value)
           WHERE request.id=NEW.request_id AND request.public_display_name_triage
             AND (operation.stage,operation.status,operation.operation_key)=('genderTriage','ready',NEW.gender_operation_key)
             AND planned.value->'displayNameOnly'='true'::jsonb
             AND planned.value->'accountIds' ? (member.value->>'accountId')
             AND member.value->>'candidateId'=NEW.candidate_id
             AND member.value->'result'->>'evidenceBasis'='display_name_only'
             AND member.value->'result'->>'routingDecision'='route_to_feature_analysis'
             AND member.value->'result'->'analyzedSelectionIds'='[]'::jsonb
             AND member.value->'result'->'assessment'->'evidenceSelectionIds'='[]'::jsonb
             AND member.value->'result'->'assessment'->>'ownerConsistency'='not_visible'
             AND member.value->'result'->'assessment'->>'confidence' IN ('low','medium')
             AND public.analysis_v2_gender_scheduler_contains_hash(
                 jsonb_build_object('operationKey',operation.operation_key,'results',jsonb_build_array(member.value)),
                 NEW.gender_operation_key,NEW.gender_result_hash)
       ) THEN RAISE EXCEPTION 'ANALYSIS_V2_RESULT_INVALID'; END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_paid_public_display_name_result_evidence()
    FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER enforce_paid_public_display_name_result_evidence
    BEFORE INSERT OR UPDATE OF media_context,gender_operation_key,gender_result_hash,feature_operation_key,feature_result_hash
    ON public.analysis_v2_candidate_feature_rows
    FOR EACH ROW EXECUTE FUNCTION public.enforce_paid_public_display_name_result_evidence();

COMMIT;
