BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='15s';

-- Approve the exact previously rejected feature operation for this signed order.
-- Admission and publication are separate so the approval cannot start paid work.
CREATE TABLE public.paid_basic_1601_feature_replay_approval (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id),
    candidate_id text NOT NULL CHECK (candidate_id ~ '^candidate:[a-f0-9]{40}$'),
    source_operation_key text NOT NULL CHECK (source_operation_key ~ '^feature-analysis:[a-f0-9]{64}$'),
    source_attempt smallint NOT NULL CHECK (source_attempt BETWEEN 1 AND 4),
    source_receipt_hash text NOT NULL CHECK (source_receipt_hash ~ '^[a-f0-9]{64}$'),
    recovery_identity jsonb NOT NULL CHECK (public.analysis_v2_valid_ai_result_identity(recovery_identity)),
    recovery_operation_key text GENERATED ALWAYS AS (public.analysis_v2_ai_result_operation_key(recovery_identity)) STORED,
    triage_operation_key text NOT NULL CHECK (triage_operation_key ~ '^gender-triage:[a-f0-9]{64}$'),
    triage_account_id text NOT NULL CHECK (triage_account_id ~ '^account:[a-f0-9]{64}$'),
    archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[a-f0-9]{64}$'),
    CHECK (source_operation_key<>recovery_operation_key),
    CHECK (recovery_identity->>'prompt_version'='paid-basic-1601-feature-replay-v1')
);
ALTER TABLE public.paid_basic_1601_feature_replay_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_1601_feature_replay_approval FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_basic_1601_feature_replay_approval FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.bind_paid_basic_1601_feature_replay(p_request_id uuid,p_proof jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' SET timezone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    affected integer;
BEGIN
    IF jsonb_typeof(p_proof) IS DISTINCT FROM 'object'
       OR NOT (p_proof ?& ARRAY['candidateId','sourceOperationKey','sourceIdentity','triageOperationKey','triageAccountId','archiveSha256'])
       OR p_proof-ARRAY['candidateId','sourceOperationKey','sourceIdentity','triageOperationKey','triageAccountId','archiveSha256']<>'{}'::jsonb
       OR NOT coalesce(public.analysis_v2_valid_ai_result_identity(p_proof->'sourceIdentity'),false)
       OR (p_proof->'sourceIdentity'->>'stage',p_proof->'sourceIdentity'->>'cache_scope') IS DISTINCT FROM ('featureAnalysis','request')
       OR public.analysis_v2_ai_result_operation_key(p_proof->'sourceIdentity') IS DISTINCT FROM p_proof->>'sourceOperationKey'
    THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_INPUT_DRIFT'; END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,o.result_request_id)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(f.request_id,o.user_id,o.preflight_id)
    WHERE o.result_request_id=p_request_id AND o.paid_at>=timestamptz '2026-12-05 16:01:10+09'
      AND o.paid_at<timestamptz '2026-12-05 16:01:11+09'
      AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('basic',3900,3900)
      AND (o.status,f.status,r.status)=('analysis_in_progress','manual_review','failed')
      AND r.error_message='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
      AND r.idempotency_key='earlybird:'||o.id::text AND r.pipeline_version='v2' AND r.plan_access_mode_snapshot='production'
      AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11' AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,r,f NOWAIT;
    IF NOT FOUND OR NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR (SELECT max(v.revision) FROM public.analysis_v2_paid_gender_reviews v WHERE v.request_id=p_request_id) IS DISTINCT FROM 1
       OR (SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=p_request_id) IS DISTINCT FROM 2
       OR EXISTS (SELECT FROM public.analysis_results z WHERE z.request_id=p_request_id)
    THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_SCOPE_MISMATCH'; END IF;

    WITH signed AS MATERIALIZED (
        SELECT c.* FROM public.analysis_v2_candidate_feature_rows c
        JOIN public.analysis_v2_paid_gender_reviews r ON (r.request_id,r.revision,r.bundle_version)=(c.request_id,1,2)
        WHERE c.request_id=p_request_id AND r.decisions->>c.candidate_id='female'
          AND c.terminal_classification<>'verified_female'
          AND (c.feature_operation_key IS NULL OR c.feature_result_hash IS NULL)
    ), ordinal AS MATERIALIZED (
        SELECT m.username,row_number() OVER (ORDER BY m.detailed_ordinal)-1 AS ordinal
        FROM public.analysis_v2_mutual_rows m WHERE m.request_id=p_request_id AND NOT m.is_private AND m.detailed_ordinal IS NOT NULL
    )
    INSERT INTO public.paid_basic_1601_feature_replay_approval(request_id,order_id,candidate_id,source_operation_key,source_attempt,
        source_receipt_hash,recovery_identity,triage_operation_key,triage_account_id,archive_sha256)
    SELECT p_request_id,paid.id,c.candidate_id,a.operation_key,a.attempt,
        encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b))::text,'UTF8')),'hex'),
        jsonb_set(p_proof->'sourceIdentity','{prompt_version}','"paid-basic-1601-feature-replay-v1"'),
        t.operation_key,p_proof->>'triageAccountId',pin.input->>'archiveSha256'
    FROM signed c JOIN ordinal marked ON marked.username=c.instagram_id AND marked.ordinal/30=c.batch
    JOIN public.analysis_v2_profile_media_inputs pin ON (pin.request_id,pin.job_key,pin.ordinal,pin.stage)=
        (c.request_id,'track:profile-ai:batch:'||c.batch,marked.ordinal%30,'feature_remainder')
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage,a.status,a.finish_reason)=
        (c.request_id,pin.job_key,p_proof->>'sourceOperationKey','featureAnalysis','response_rejected','STOP')
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=
        (a.request_id::text,a.operation_key,a.attempt,paid.id::text)
    JOIN public.analysis_v2_scheduler_operations t ON (t.request_id,t.job_key,t.operation_key,t.stage,t.status)=
        (c.request_id,pin.job_key,p_proof->>'triageOperationKey','genderTriage','ready')
    JOIN public.analysis_v2_ai_attempts ta ON (ta.request_id,ta.job_key,ta.operation_key,ta.stage,ta.status)=
        (t.request_id,t.job_key,t.operation_key,'genderTriage','success')
    JOIN public.vertex_ai_budget_reservations tb ON (tb.run_id,tb.operation_key,tb.attempt,tb.order_id)=
        (ta.request_id::text,ta.operation_key,ta.attempt,paid.id::text)
    WHERE (SELECT count(*) FROM signed)=1 AND (SELECT count(*) FROM ordinal)=107
      AND (c.candidate_id,c.terminal_classification)=(p_proof->>'candidateId','unavailable')
      AND c.pre_feature_admission IS NULL AND c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL
      AND pin.input->>'operationKey'=a.operation_key AND pin.input->>'archiveSha256'=p_proof->>'archiveSha256'
      AND (pin.input->>'selectedCount',pin.input->'failures')=('4','[]'::jsonb)
      AND EXISTS (SELECT FROM public.analysis_v2_profile_media_inputs z WHERE (z.request_id,z.job_key,z.ordinal,z.stage)=
          (pin.request_id,pin.job_key,pin.ordinal,'triage')
          AND (z.input->>'selectedCount',z.input->'archiveSha256')=('0','null'::jsonb))
      AND a.usage_complete AND (b.state,b.usage_unknown)=('settled',false) AND b.actual_cost_usd IS NOT NULL
      AND (a.model_name,a.thinking_level,a.media_resolution,a.max_output_tokens)=('gemini-3.7-flash','HIGH','MEDIUM',8192)
      AND (a.model_name,a.thinking_level,a.media_resolution,a.prompt_version,a.schema_version,a.max_output_tokens)=
          (p_proof->'sourceIdentity'->>'model_name',p_proof->'sourceIdentity'->>'thinking_level',
           p_proof->'sourceIdentity'->>'media_resolution',p_proof->'sourceIdentity'->>'prompt_version',
           (p_proof->'sourceIdentity'->>'schema_version')::int,(p_proof->'sourceIdentity'->>'max_output_tokens')::int)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints z WHERE (z.request_id,z.operation_key)=(a.request_id,a.operation_key))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations z WHERE (z.request_id,z.operation_key)=(a.request_id,a.operation_key) AND z.result_json IS NOT NULL)
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations z WHERE (z.run_id,z.operation_key)=(a.request_id::text,a.operation_key)
          AND (z.attempt<>a.attempt OR z.usage_unknown OR z.state='reserved'))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts z
          WHERE (z.request_id,z.operation_key)=(a.request_id,a.operation_key) AND z.attempt<>a.attempt)
      AND ta.usage_complete AND (tb.state,tb.usage_unknown)=('settled',false)
      AND (SELECT count(*) FROM jsonb_array_elements(t.result_json->'results') item
          WHERE (item->>'accountId',item->>'source',item->'result'->>'evidenceBasis')=
                (p_proof->>'triageAccountId','checkpoint','display_name_only'))=1;
    GET DIAGNOSTICS affected=ROW_COUNT;
    IF affected<>1 THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_HISTORY_DRIFT'; END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_paid_basic_1601_feature_replay(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.bind_paid_basic_1601_feature_replay(uuid,jsonb) TO service_role;
COMMIT;
