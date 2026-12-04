BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- One additional paid in-place recovery. Registration is atomic under the exact
-- operator after source and old Cloud Task proofs. Keep all original ledgers.
CREATE TABLE public.paid_basic_profile_142023_recoveries (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    batches jsonb NOT NULL CHECK (jsonb_typeof(batches)='array' AND jsonb_array_length(batches)=5),
    protected_operations text[] NOT NULL CHECK (cardinality(protected_operations)=45),
    enrolled_at timestamptz NOT NULL
);
ALTER TABLE public.paid_basic_profile_142023_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_profile_142023_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_profile_142023_recoveries FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.load_paid_basic_profile_142023_recovery(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $function$
DECLARE
    enrolled public.paid_basic_profile_142023_recoveries;
    batch_index integer;
    proof jsonb;
    triage jsonb;
    features jsonb;
    resolvers jsonb;
    expected_triage integer;
    expected_feature integer;
    expected_resolver integer;
BEGIN
    SELECT s.* INTO enrolled FROM public.paid_basic_profile_142023_recoveries s
    WHERE s.request_id=p_request_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF p_job_key IS NULL OR p_job_key!~'^track:profile-ai:batch:[0-4]$'
       OR NOT EXISTS (
          SELECT FROM public.earlybird_orders o
          JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request_id)
          JOIN public.analysis_requests r ON r.id=f.request_id AND r.user_id=o.user_id
          JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,p_job_key)
          WHERE o.id=enrolled.order_id AND o.result_request_id=p_request_id
            AND o.paid_at>=timestamptz '2026-12-03 14:20:23+09'
            AND o.paid_at<timestamptz '2026-12-03 14:20:24+09'
            AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw,
                o.target_followers_count,o.target_following_count)=('basic',3900,3900,250,288)
            AND o.actual_groble_product_id=o.expected_groble_product_id
            AND (o.status,f.status,r.status)=('analysis_in_progress','analysis_in_progress','processing')
            AND f.capacity_acquired_at>=enrolled.enrolled_at
            AND r.idempotency_key='earlybird:'||o.id::text
            AND (r.pipeline_version,r.plan_access_mode_snapshot)=('v2','production')
            AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
            AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
            AND j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid'
            AND j.claim_contract_version=2 AND (j.lease_token,j.input_hash)=(p_claim_token,p_job_input_hash)
            AND j.lease_expires_at>statement_timestamp()
            AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id
                AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                    OR coalesce(e.refund_amount_krw,0)>0))
       ) THEN RAISE EXCEPTION 'PAID_BASIC_142023_PROFILE_FENCE_INVALID'; END IF;
    batch_index:=split_part(p_job_key,':',4)::integer;
    proof:=enrolled.batches->batch_index;
    expected_triage:=(ARRAY[7,5,0,10,0])[batch_index+1];
    expected_feature:=(ARRAY[3,4,0,5,0])[batch_index+1];
    expected_resolver:=(ARRAY[2,0,0,3,0])[batch_index+1];
    IF proof->>'batch' IS DISTINCT FROM batch_index::text
       OR jsonb_array_length(proof->'revisions') IS DISTINCT FROM (ARRAY[9,7,0,15,0])[batch_index+1]
       OR jsonb_array_length(proof->'virginCandidates') IS DISTINCT FROM (ARRAY[14,17,23,14,0])[batch_index+1]
       OR jsonb_array_length(proof->'unavailableCandidates') IS DISTINCT FROM (ARRAY[9,8,7,6,1])[batch_index+1]
       OR jsonb_array_length(proof->'legacyBundleRepairs') IS DISTINCT FROM (ARRAY[0,0,0,0,0])[batch_index+1]
       OR EXISTS (SELECT FROM jsonb_array_elements(proof->'revisions') witness(value)
            WHERE NOT jsonb_exists_all(witness.value,ARRAY['candidateId','stage','contentSha256','artifactKeys'])
               OR (SELECT count(*) FROM jsonb_object_keys(witness.value))<>4)
    THEN RAISE EXCEPTION 'PAID_BASIC_142023_PROFILE_HISTORY_DRIFT'; END IF;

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
    THEN RAISE EXCEPTION 'PAID_BASIC_142023_PROFILE_HISTORY_DRIFT'; END IF;
    RETURN (proof-'batch')||jsonb_build_object('continuation',true,'triage',triage,
        'featureOperations',features,'resolverOperations',resolvers)
        || CASE WHEN batch_index=4 THEN '{"scope":"paid-basic-142023"}'::jsonb ELSE '{}'::jsonb END;
END;
$function$;

REVOKE ALL ON FUNCTION public.load_paid_basic_profile_142023_recovery(uuid,text,uuid,text)
FROM PUBLIC,anon,authenticated,service_role;

-- Reuse the existing worker lookup and both already-fenced model reservation
-- paths. Normal paid requests retain their previous shape and behavior.
DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_paid_basic_profile_0454_recovery(uuid,text,uuid,text)',
         $old$    IF NOT FOUND THEN RETURN public.load_paid_basic_profile_0152_recovery(
        p_request_id,p_job_key,p_claim_token,p_job_input_hash); END IF;$old$,
         $new$    IF NOT FOUND THEN RETURN coalesce(public.load_paid_basic_profile_0152_recovery(
        p_request_id,p_job_key,p_claim_token,p_job_input_hash),public.load_paid_basic_profile_142023_recovery(
        p_request_id,p_job_key,p_claim_token,p_job_input_hash)); END IF;$new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN EXISTS (SELECT FROM public.paid_basic_profile_142023_recoveries s
            WHERE s.request_id=p_request_id) THEN '{"continuedBasicProfileRecovery":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
        ('public.assert_paid_basic_profile_2047_model_not_repeated(uuid,text)',
         $old$       OR EXISTS (SELECT FROM public.paid_basic_profile_0152_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))$old$,
         $new$       OR EXISTS (SELECT FROM public.paid_basic_profile_0152_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))
       OR EXISTS (SELECT FROM public.paid_basic_profile_142023_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    IF EXISTS (SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS intent WHERE intent.request_id = p_request_id AND intent.completed_at IS NULL) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED', ERRCODE = 'P0001';
    END IF;$old$,
         $new$    IF EXISTS (SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS intent WHERE intent.request_id = p_request_id AND intent.completed_at IS NULL) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED', ERRCODE = 'P0001';
    END IF;
    IF (p_job_key IN ('track:relationships:collect','track:target-evidence:collect') OR p_job_key LIKE 'track:profiles:batch:%')
       AND EXISTS (SELECT FROM public.paid_basic_profile_142023_recoveries s WHERE s.request_id=p_request_id)
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_142023_PROFILE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
