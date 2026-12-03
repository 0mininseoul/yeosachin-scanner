BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_basic_profile_1145_recoveries (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    media_manifest jsonb NOT NULL CHECK (jsonb_typeof(media_manifest) = 'array' AND jsonb_array_length(media_manifest) = 19),
    protected_operations text[] NOT NULL CHECK (cardinality(protected_operations) = 24),
    enrolled_at timestamptz NOT NULL
);
ALTER TABLE public.paid_basic_profile_1145_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_profile_1145_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_profile_1145_recoveries FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.load_paid_basic_profile_1145_recovery(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    enrolled public.paid_basic_profile_1145_recoveries;
    triage jsonb;
    feature_keys jsonb;
    resolver_keys jsonb;
BEGIN
    SELECT s.* INTO enrolled FROM public.paid_basic_profile_1145_recoveries s
    WHERE s.request_id=p_request_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF p_job_key IS DISTINCT FROM 'track:profile-ai:batch:0' OR NOT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.earlybird_fulfillments f ON f.order_id=o.id AND f.request_id=p_request_id
        JOIN public.analysis_requests r ON r.id=f.request_id AND r.user_id=o.user_id
        JOIN public.analysis_pipeline_jobs j ON j.request_id=r.id AND j.job_key=p_job_key
        WHERE o.id=enrolled.order_id AND o.result_request_id=p_request_id AND o.plan_id='basic'
          AND o.paid_at>=timestamptz '2026-12-03 11:45:22+09' AND o.paid_at<timestamptz '2026-12-03 11:45:23+09'
          AND o.actual_amount_krw=3900 AND o.actual_groble_product_id=o.expected_groble_product_id
          AND o.status='analysis_in_progress' AND f.status='analysis_in_progress'
          AND f.capacity_acquired_at>=enrolled.enrolled_at AND r.status='processing' AND r.pipeline_version='v2'
          AND r.plan_access_mode_snapshot='production' AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
          AND j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid'
          AND j.claim_contract_version=2 AND j.lease_token=p_claim_token AND j.lease_expires_at>statement_timestamp()
          AND j.input_hash=p_job_input_hash
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                  OR coalesce(e.refund_amount_krw,0)>0))
    ) THEN RAISE EXCEPTION 'PAID_BASIC_1145_PROFILE_FENCE_INVALID'; END IF;

    SELECT jsonb_agg(jsonb_build_object(
        'accountId', member.value->>'accountId', 'operationKey', operation.operation_key,
        'artifactKeys', (SELECT jsonb_agg(encode(extensions.digest(convert_to(
            'analysis-v2-media-artifact-key:v1' || chr(10) || btrim(media_id.value),'UTF8'), 'sha256'),'hex')
            ORDER BY media_id.ordinal)
            FROM jsonb_array_elements_text(member.value->'result'->'analyzedSelectionIds')
            WITH ORDINALITY AS media_id(value,ordinal))
    )) INTO triage
    FROM public.analysis_v2_scheduler_operations operation
    CROSS JOIN LATERAL jsonb_array_elements(operation.result_json->'results') member(value)
    WHERE operation.request_id=p_request_id AND operation.job_key=p_job_key AND operation.stage='genderTriage'
      AND operation.status='ready' AND operation.operation_key=ANY(enrolled.protected_operations);

    SELECT jsonb_agg(a.operation_key) FILTER (WHERE a.stage='featureAnalysis'),
           jsonb_agg(a.operation_key) FILTER (WHERE a.stage='genderResolution')
    INTO feature_keys,resolver_keys FROM public.analysis_v2_ai_attempts a
    WHERE a.request_id=p_request_id AND a.job_key=p_job_key AND a.operation_key=ANY(enrolled.protected_operations);

    IF COALESCE(jsonb_array_length(triage),0)<>11 OR COALESCE(jsonb_array_length(feature_keys),0)<>10
       OR COALESCE(jsonb_array_length(resolver_keys),0)<>2
    THEN RAISE EXCEPTION 'PAID_BASIC_1145_PROFILE_HISTORY_DRIFT'; END IF;
    RETURN jsonb_build_object('revisions',enrolled.media_manifest,'triage',triage,
        'featureOperations',feature_keys,'resolverOperations',resolver_keys);
END;
$function$;
REVOKE ALL ON FUNCTION public.load_paid_basic_profile_1145_recovery(uuid,text,uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_profile_1145_recovery(uuid,text,uuid,text) TO service_role;

CREATE FUNCTION public.assert_paid_basic_profile_1145_model_not_repeated(p_request_id uuid, p_operation_key text)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $function$
BEGIN
    IF EXISTS (SELECT FROM public.paid_basic_profile_1145_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))
    THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'; END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_paid_basic_profile_1145_model_not_repeated(uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    p record;
    definition text;
BEGIN
    FOR p IN SELECT * FROM (VALUES
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         'PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);',
         'PERFORM public.assert_paid_basic_profile_1145_model_not_repeated(v_run_id::UUID, v_operation_key);'),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         'PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);',
         'PERFORM public.assert_paid_basic_profile_1145_model_not_repeated(p_request_id, p_operation_key);')
    ) AS patches(signature,anchor,guard) LOOP
        definition := pg_get_functiondef(p.signature::regprocedure);
        IF cardinality(string_to_array(definition,p.anchor))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1145_MODEL_GUARD_ROUTINE_DRIFT'; END IF;
        EXECUTE replace(definition,p.anchor,p.anchor || chr(10) || '    ' || p.guard);
    END LOOP;
END;
$migration$;

COMMIT;
