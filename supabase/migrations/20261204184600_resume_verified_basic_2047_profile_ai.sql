BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- One paid in-place recovery. Registration is made atomically by the exact
-- operator after source and old Cloud Task proofs. Keep all original ledgers.
CREATE TABLE public.paid_basic_profile_2047_recoveries (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    batches jsonb NOT NULL CHECK (jsonb_typeof(batches)='array' AND jsonb_array_length(batches)=3),
    protected_operations text[] NOT NULL CHECK (cardinality(protected_operations)>=57),
    enrolled_at timestamptz NOT NULL
);
ALTER TABLE public.paid_basic_profile_2047_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_profile_2047_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_profile_2047_recoveries FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.load_paid_basic_profile_2047_recovery(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $function$
DECLARE
    enrolled public.paid_basic_profile_2047_recoveries;
    batch_index integer;
    proof jsonb;
    triage jsonb;
    features jsonb;
    resolvers jsonb;
    expected_triage integer;
    expected_feature integer;
    expected_resolver integer;
BEGIN
    SELECT s.* INTO enrolled FROM public.paid_basic_profile_2047_recoveries s
    WHERE s.request_id=p_request_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF p_job_key IS NULL OR p_job_key!~'^track:profile-ai:batch:[0-2]$'
       OR NOT EXISTS (
          SELECT FROM public.earlybird_orders o
          JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request_id)
          JOIN public.analysis_requests r ON r.id=f.request_id AND r.user_id=o.user_id
          JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,p_job_key)
          WHERE o.id=enrolled.order_id AND o.result_request_id=p_request_id
            AND o.paid_at>=timestamptz '2026-12-02 20:47:48+09'
            AND o.paid_at<timestamptz '2026-12-02 20:47:49+09'
            AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw,
                o.target_followers_count,o.target_following_count)=('basic',3900,3900,249,299)
            AND o.actual_groble_product_id=o.expected_groble_product_id
            AND (o.status,f.status,r.status)=('analysis_in_progress','analysis_in_progress','processing')
            AND f.capacity_acquired_at>=enrolled.enrolled_at
            AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
            AND (r.pipeline_version,r.plan_access_mode_snapshot)=('v2','production')
            AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
            AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
            AND j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid'
            AND j.claim_contract_version=2 AND (j.lease_token,j.input_hash)=(p_claim_token,p_job_input_hash)
            AND j.lease_expires_at>statement_timestamp()
            AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id
                AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                    OR coalesce(e.refund_amount_krw,0)>0))
       ) THEN RAISE EXCEPTION 'PAID_BASIC_2047_PROFILE_FENCE_INVALID'; END IF;
    batch_index:=split_part(p_job_key,':',4)::integer;
    proof:=enrolled.batches->batch_index;
    expected_triage:=(ARRAY[8,20,0])[batch_index+1];
    expected_feature:=(ARRAY[7,10,0])[batch_index+1];
    expected_resolver:=(ARRAY[3,0,0])[batch_index+1];
    IF proof->>'batch' IS DISTINCT FROM batch_index::text
       OR jsonb_array_length(proof->'revisions') IS DISTINCT FROM (ARRAY[13,29,0])[batch_index+1]
       OR jsonb_array_length(proof->'virginCandidates') IS DISTINCT FROM (ARRAY[22,9,28])[batch_index+1]
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_PROFILE_HISTORY_DRIFT'; END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'accountId',member.value->>'accountId','operationKey',s.operation_key,
        'artifactKeys',(SELECT jsonb_agg(encode(extensions.digest(convert_to(
            'analysis-v2-media-artifact-key:v1'||chr(10)||btrim(media.value),'UTF8'),'sha256'),'hex') ORDER BY media.ordinal)
            FROM jsonb_array_elements_text(member.value->'result'->'analyzedSelectionIds')
            WITH ORDINALITY media(value,ordinal))
    ) ORDER BY s.operation_key,member.value->>'accountId'),'[]'::jsonb) INTO triage
    FROM public.analysis_v2_scheduler_operations s
    CROSS JOIN LATERAL jsonb_array_elements(s.result_json->'results') member(value)
    WHERE (s.request_id,s.job_key,s.stage,s.status)=(p_request_id,p_job_key,'genderTriage','ready')
      AND s.operation_key=ANY(enrolled.protected_operations);

    -- Success without its exact output is not re-run. Neither is the operation
    -- with unknown charge. The runtime turns their unavailable feature into
    -- an explicit unresolved candidate and keeps the existing coverage gate.
    SELECT coalesce(jsonb_agg(s.operation_key ORDER BY s.operation_key),'[]'::jsonb) INTO features
    FROM public.analysis_v2_scheduler_operations s
    JOIN public.analysis_v2_ai_result_checkpoints c
      ON (c.request_id,c.job_key,c.operation_key,c.stage)=(s.request_id,s.job_key,s.operation_key,s.stage)
    WHERE (s.request_id,s.job_key,s.stage,s.status)=(p_request_id,p_job_key,'featureAnalysis','ready')
      AND s.result_json IS NOT NULL AND s.operation_key=ANY(enrolled.protected_operations);

    SELECT coalesce(jsonb_agg(c.operation_key ORDER BY c.operation_key),'[]'::jsonb) INTO resolvers
    FROM public.analysis_v2_ai_result_checkpoints c
    WHERE (c.request_id,c.job_key,c.stage)=(p_request_id,p_job_key,'genderResolution')
      AND c.operation_key=ANY(enrolled.protected_operations);

    IF (jsonb_array_length(triage),jsonb_array_length(features),jsonb_array_length(resolvers))
        IS DISTINCT FROM (expected_triage,expected_feature,expected_resolver)
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_PROFILE_HISTORY_DRIFT'; END IF;
    RETURN (proof-'batch')||jsonb_build_object('continuation',true,'triage',triage,
        'featureOperations',features,'resolverOperations',resolvers);
END;
$function$;

CREATE FUNCTION public.assert_paid_basic_profile_2047_model_not_repeated(
    p_request_id uuid,p_operation_key text
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $function$
BEGIN
    IF EXISTS (SELECT FROM public.paid_basic_profile_2047_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))
    THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'; END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.load_paid_basic_profile_2047_recovery(uuid,text,uuid,text),
    public.assert_paid_basic_profile_2047_model_not_repeated(uuid,text)
FROM PUBLIC,anon,authenticated,service_role;

-- Existing private recovery lookup and both independent paid model entry
-- points get one scoped extension. Other jobs use exactly their prior path.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN EXISTS (SELECT FROM public.paid_basic_profile_2047_recoveries s
            WHERE s.request_id=p_request_id) THEN '{"continuedBasicProfileRecovery":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
        ('public.load_paid_basic_profile_1145_recovery(uuid,text,uuid,text)',
         $old$    IF NOT FOUND THEN RETURN NULL; END IF;$old$,
         $new$    IF NOT FOUND THEN RETURN public.load_paid_basic_profile_2047_recovery(
        p_request_id,p_job_key,p_claim_token,p_job_input_hash); END IF;$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$PERFORM public.assert_paid_basic_profile_1145_model_not_repeated(v_run_id::UUID, v_operation_key);$old$,
         $new$PERFORM public.assert_paid_basic_profile_1145_model_not_repeated(v_run_id::UUID, v_operation_key);
        PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key);$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$PERFORM public.assert_paid_basic_profile_1145_model_not_repeated(p_request_id, p_operation_key);$old$,
         $new$PERFORM public.assert_paid_basic_profile_1145_model_not_repeated(p_request_id, p_operation_key);
    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_PROFILE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
