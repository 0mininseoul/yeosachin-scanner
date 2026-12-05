BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Only the signed four-candidate recovery can use these execution identities.
-- The original request, candidate checkpoints, and billed attempts stay intact.
CREATE TABLE public.paid_basic_2047_feature_replays (
    request_id uuid NOT NULL REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL REFERENCES public.earlybird_orders(id),
    candidate_id text NOT NULL CHECK (candidate_id ~ '^candidate:[a-f0-9]{40}$'),
    source_request_id uuid NOT NULL REFERENCES public.analysis_requests(id),
    source_operation_key text NOT NULL CHECK (source_operation_key ~ '^feature-analysis:[a-f0-9]{64}$'),
    source_attempt smallint NOT NULL CHECK (source_attempt BETWEEN 1 AND 4),
    source_receipt_sha256 text NOT NULL CHECK (source_receipt_sha256 ~ '^[a-f0-9]{64}$'),
    recovery_identity jsonb NOT NULL CHECK (public.analysis_v2_valid_ai_result_identity(recovery_identity)),
    recovery_operation_key text GENERATED ALWAYS AS (public.analysis_v2_ai_result_operation_key(recovery_identity)) STORED,
    triage_request_id uuid NOT NULL REFERENCES public.analysis_requests(id),
    triage_operation_key text NOT NULL CHECK (triage_operation_key ~ '^gender-triage:[a-f0-9]{64}$'),
    result_hash text CHECK (result_hash ~ '^[a-f0-9]{64}$'),
    result_json jsonb CHECK (jsonb_typeof(result_json)='object'),
    CHECK ((result_hash IS NULL)=(result_json IS NULL)),
    triage_account_id text NOT NULL CHECK (triage_account_id ~ '^account:[a-f0-9]{64}$'),
    PRIMARY KEY (request_id,candidate_id),
    UNIQUE (request_id,source_operation_key),
    UNIQUE (request_id,recovery_operation_key),
    CHECK (recovery_operation_key<>source_operation_key),
    CHECK (recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v1')
);
ALTER TABLE public.paid_basic_2047_feature_replays ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_2047_feature_replays FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_basic_2047_feature_replays FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.bind_paid_basic_2047_feature_replays(p_request_id uuid,p_proof jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    candidate jsonb;
    affected integer;
BEGIN
    IF jsonb_typeof(p_proof) IS DISTINCT FROM 'array' OR jsonb_array_length(p_proof)<>4 THEN
        RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH';
    END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,o.result_request_id)
    JOIN public.analysis_requests r ON r.id=f.request_id AND r.user_id=o.user_id AND r.preflight_id=o.preflight_id
    JOIN public.paid_basic_profile_2047_recoveries h ON (h.request_id,h.order_id)=(r.id,o.id)
    WHERE o.result_request_id=p_request_id
      AND o.paid_at=timestamptz '2026-12-02 20:47:48.572369+09'
      AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,3900,249,299)
      AND (o.status,f.status,r.status)=('analysis_in_progress','manual_review','failed')
      AND r.error_message='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
      AND r.idempotency_key='earlybird:'||o.id::text||'.r1' AND r.pipeline_version='v2'
      AND r.plan_access_mode_snapshot='production' AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,r,f NOWAIT;
    IF NOT FOUND OR NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_results z WHERE z.request_id=p_request_id)
       OR EXISTS (SELECT FROM public.paid_basic_2047_feature_replays z WHERE z.request_id=p_request_id)
       OR (SELECT max(z.revision) FROM public.analysis_v2_paid_gender_reviews z WHERE z.request_id=p_request_id) IS DISTINCT FROM 1
       OR (SELECT max(z.version) FROM public.analysis_order_audit_bundles z WHERE z.request_id=p_request_id) IS DISTINCT FROM 4
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH'; END IF;

    FOR candidate IN SELECT value FROM jsonb_array_elements(p_proof) LOOP
        IF jsonb_typeof(candidate) IS DISTINCT FROM 'object'
           OR NOT (candidate ?& ARRAY['candidateId','sourceRequestId','sourceOperationKey','sourceIdentity',
               'triageRequestId','triageOperationKey','triageAccountId'])
           OR candidate - ARRAY['candidateId','sourceRequestId','sourceOperationKey','sourceIdentity',
               'triageRequestId','triageOperationKey','triageAccountId'] <> '{}'::jsonb
           OR NOT coalesce(public.analysis_v2_valid_ai_result_identity(candidate->'sourceIdentity'),false)
           OR candidate->'sourceIdentity'->>'stage' IS DISTINCT FROM 'featureAnalysis'
           OR candidate->'sourceIdentity'->>'cache_scope' IS DISTINCT FROM 'request'
           OR candidate->'sourceIdentity'->>'prompt_version'='paid-basic-2047-feature-replay-v1'
           OR public.analysis_v2_ai_result_operation_key(candidate->'sourceIdentity') IS DISTINCT FROM candidate->>'sourceOperationKey'
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_INPUT_DRIFT'; END IF;

        INSERT INTO public.paid_basic_2047_feature_replays(request_id,order_id,candidate_id,
            source_request_id,source_operation_key,source_attempt,source_receipt_sha256,recovery_identity,
            triage_request_id,triage_operation_key,triage_account_id)
        SELECT p_request_id,paid.id,c.candidate_id,a.request_id,a.operation_key,a.attempt,
            encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b))::text,'UTF8')),'hex'),
            jsonb_set(candidate->'sourceIdentity','{prompt_version}','"paid-basic-2047-feature-replay-v1"'),
            t.request_id,t.operation_key,candidate->>'triageAccountId'
        FROM public.analysis_v2_candidate_feature_rows c
        JOIN public.analysis_v2_paid_gender_reviews v ON (v.request_id,v.revision,v.bundle_version)=(c.request_id,1,4)
        JOIN public.paid_basic_profile_2047_recoveries h ON h.request_id=c.request_id
        JOIN public.analysis_requests sr ON sr.id=(candidate->>'sourceRequestId')::uuid AND sr.user_id=paid.user_id
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage,a.status,a.finish_reason)=
            (sr.id,'track:profile-ai:batch:'||c.batch,candidate->>'sourceOperationKey','featureAnalysis','success','STOP')
        JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=
            (a.request_id::text,a.operation_key,a.attempt,paid.id::text)
        JOIN public.analysis_requests tr ON tr.id=(candidate->>'triageRequestId')::uuid AND tr.user_id=paid.user_id
        JOIN public.analysis_v2_scheduler_operations t ON (t.request_id,t.job_key,t.operation_key,t.stage,t.status)=
            (tr.id,a.job_key,candidate->>'triageOperationKey','genderTriage','ready')
        JOIN public.analysis_v2_ai_attempts ta ON (ta.request_id,ta.job_key,ta.operation_key,ta.stage,ta.status)=
            (t.request_id,t.job_key,t.operation_key,'genderTriage','success')
        JOIN public.vertex_ai_budget_reservations tb ON (tb.run_id,tb.operation_key,tb.attempt,tb.order_id)=
            (ta.request_id::text,ta.operation_key,ta.attempt,paid.id::text)
        WHERE (c.request_id,c.candidate_id,c.terminal_classification)=(p_request_id,candidate->>'candidateId','unavailable')
          AND c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL
          AND v.decisions->>c.candidate_id='female' AND c.pre_feature_admission IS NULL
          AND sr.idempotency_key IN ('earlybird:'||paid.id::text,'earlybird:'||paid.id::text||'.r1')
          AND tr.idempotency_key IN ('earlybird:'||paid.id::text,'earlybird:'||paid.id::text||'.r1')
          AND a.usage_complete AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL
          AND (a.model_name,coalesce(a.thinking_level,''),coalesce(a.media_resolution,''),a.prompt_version,a.schema_version,a.max_output_tokens)=
              (candidate->'sourceIdentity'->>'model_name',coalesce(candidate->'sourceIdentity'->>'thinking_level',''),
               coalesce(candidate->'sourceIdentity'->>'media_resolution',''),candidate->'sourceIdentity'->>'prompt_version',
               (candidate->'sourceIdentity'->>'schema_version')::int,(candidate->'sourceIdentity'->>'max_output_tokens')::int)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints z
              WHERE z.request_id IN (sr.id,p_request_id,tr.id) AND z.operation_key=a.operation_key)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations z
              WHERE z.request_id IN (sr.id,p_request_id,tr.id) AND z.operation_key=a.operation_key
                AND z.status='ready' AND z.result_json IS NOT NULL)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations z
              WHERE z.run_id IN (sr.id::text,p_request_id::text,tr.id::text) AND z.operation_key=a.operation_key
                AND (z.usage_unknown OR z.state='reserved'))
          AND ta.usage_complete AND tb.state='settled' AND NOT tb.usage_unknown
          AND (SELECT count(*) FROM jsonb_array_elements(t.result_json->'results') item
              WHERE item->>'accountId'=candidate->>'triageAccountId' AND item->>'source'='checkpoint')=1
          AND (SELECT count(DISTINCT proof->>'stage') FROM jsonb_array_elements(h.batches->c.batch->'revisions') proof
              WHERE proof->>'candidateId'=c.candidate_id AND proof->>'stage' IN ('triage','feature_remainder')
                AND proof->>'contentSha256' ~ '^[a-f0-9]{64}$')=2;
        GET DIAGNOSTICS affected=ROW_COUNT;
        IF affected<>1 THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_HISTORY_DRIFT'; END IF;
    END LOOP;
    RETURN 4;
END;
$$;

REVOKE ALL ON FUNCTION public.bind_paid_basic_2047_feature_replays(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.bind_paid_basic_2047_feature_replays(uuid,jsonb) TO service_role;

CREATE FUNCTION public.start_paid_basic_2047_feature_replays(p_request_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    v_job_key constant text := 'track:approved-feature-recovery:2047';
    fingerprint text;
    capacity integer;
BEGIN
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p WHERE p.singleton FOR UPDATE NOWAIT;
    IF capacity IS NULL OR capacity<=0 THEN RETURN 'waiting'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,o.result_request_id)
    WHERE o.result_request_id=p_request_id AND o.paid_at=timestamptz '2026-12-02 20:47:48.572369+09'
      AND (o.plan_id,o.status,f.status)=('basic','analysis_in_progress','manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,f NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request_id,v_job_key))
    THEN RETURN 'already_started'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request_id) THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,capacity) THEN RETURN 'waiting'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r WHERE (r.id,r.user_id,r.status,r.error_message)=
        (p_request_id,paid.user_id,'failed','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR request_row.completed_at IS NULL
       OR (SELECT max(v.revision) FROM public.analysis_v2_paid_gender_reviews v WHERE v.request_id=p_request_id) IS DISTINCT FROM 1
       OR (SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=p_request_id) IS DISTINCT FROM 4
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays v WHERE v.request_id=p_request_id AND v.order_id=paid.id)<>4
       OR NOT EXISTS (SELECT FROM public.analysis_v2_failure_receipts f
           JOIN public.analysis_v2_provider_cleanup_intents c
             ON (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)=
                (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.failed_claim_token,f.error_code)
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(f.request_id,f.failed_job_key,f.failed_job_input_hash)
           WHERE f.request_id=p_request_id AND j.job_key='coordinator:join:primary-evidence'
             AND j.status='failed' AND f.error_code=request_row.error_message AND c.completed_at IS NOT NULL)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request_id AND j.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request_id
                      AND l.state IN ('leased','quarantined') AND l.expires_at>statement_timestamp())
    THEN RETURN 'blocked'; END IF;

    SELECT encode(sha256(convert_to('paid-basic-2047-feature-replay-v1'||chr(10)||
        string_agg(v.recovery_operation_key,chr(10) ORDER BY v.candidate_id),'UTF8')),'hex') INTO fingerprint
    FROM public.paid_basic_2047_feature_replays v WHERE v.request_id=p_request_id;
    INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,track,kind,input_hash)
    VALUES(p_request_id,v_job_key,'relationship_ai','approved_feature_recovery',fingerprint);
    UPDATE public.analysis_requests r SET status='processing',background_processing=true
        WHERE r.id=p_request_id;
    RETURN 'started';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

CREATE FUNCTION public.paid_basic_2047_feature_replay_open(p_request_id uuid,p_job_key text,p_claim_token uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_job_key='track:approved-feature-recovery:2047' AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        JOIN public.analysis_requests r ON (r.id,r.status,r.error_message)=
            (j.request_id,'processing','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
        JOIN public.earlybird_orders o ON o.result_request_id=r.id AND o.user_id=r.user_id
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id,f.status)=(o.id,r.id,'manual_review')
        WHERE (j.request_id,j.job_key,j.status,j.lease_token)=(p_request_id,p_job_key,'processing',p_claim_token)
          AND (j.claim_workload_role,j.claim_contract_version)=('paid',2)
          AND j.lease_expires_at>statement_timestamp()
          AND (o.plan_id,o.status,o.paid_at)=('basic','analysis_in_progress',timestamptz '2026-12-02 20:47:48.572369+09')
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id AND
              (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                OR coalesce(e.refund_amount_krw,0)>0))
          AND (SELECT max(v.revision) FROM public.analysis_v2_paid_gender_reviews v WHERE v.request_id=r.id)=1
          AND (SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=r.id)=4
    );
$$;

CREATE FUNCTION public.assert_paid_basic_2047_feature_replay_reservation(
    p_request_id uuid,p_operation_key text,p_attempt int,p_job_key text DEFAULT NULL,
    p_claim_token uuid DEFAULT NULL,p_order_id text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
    allowed boolean;
BEGIN
    IF NOT EXISTS (SELECT FROM public.paid_basic_profile_2047_recoveries h WHERE h.request_id=p_request_id) THEN RETURN; END IF;
    IF p_job_key IS DISTINCT FROM 'track:approved-feature-recovery:2047'
       AND NOT EXISTS (SELECT FROM public.paid_basic_2047_feature_replays r
           WHERE (r.request_id,r.recovery_operation_key)=(p_request_id,p_operation_key))
       AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:2047')
             AND j.status IN ('pending','processing')) THEN RETURN; END IF;
    SELECT EXISTS (
        SELECT FROM public.paid_basic_2047_feature_replays r
        JOIN public.analysis_pipeline_jobs j ON j.request_id=r.request_id AND j.job_key='track:approved-feature-recovery:2047'
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.operation_key,a.attempt)=(r.source_request_id,r.source_operation_key,r.source_attempt)
        JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=
            (a.request_id::text,a.operation_key,a.attempt,r.order_id::text)
        WHERE (r.request_id,r.recovery_operation_key)=(p_request_id,p_operation_key)
           AND p_attempt=1 AND r.result_hash IS NULL
           AND (p_job_key,p_claim_token) IS NOT DISTINCT FROM
               (CASE WHEN p_order_id IS NULL THEN j.job_key END,CASE WHEN p_order_id IS NULL THEN j.lease_token END)
           AND (p_order_id IS NULL OR p_order_id=r.order_id::text)
           AND public.paid_basic_2047_feature_replay_open(j.request_id,j.job_key,j.lease_token)
           AND r.source_receipt_sha256=encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b))::text,'UTF8')),'hex')
           AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints z
               WHERE z.request_id IN (r.request_id,r.source_request_id,r.triage_request_id) AND z.operation_key=r.source_operation_key)
           AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations z
               WHERE z.request_id IN (r.request_id,r.source_request_id,r.triage_request_id) AND z.operation_key=r.source_operation_key
                 AND z.status='ready' AND z.result_json IS NOT NULL)
    ) INTO allowed;
    IF NOT allowed THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_REPLAY_NOT_APPROVED'; END IF;
END;
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);$old$,
         $new$    PERFORM public.assert_paid_basic_2047_feature_replay_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token);
    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key);$old$,
         $new$        PERFORM public.assert_paid_basic_2047_feature_replay_reservation(v_run_id::UUID,v_operation_key,p_attempt,NULL,NULL,v_order_id);
        PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key);$new$)
    ) AS changes(signature,anchor,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.anchor))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.anchor,patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.start_paid_basic_2047_feature_replays(uuid),
    public.paid_basic_2047_feature_replay_open(uuid,text,uuid),
    public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.start_paid_basic_2047_feature_replays(uuid) TO service_role;

CREATE FUNCTION public.load_paid_basic_2047_feature_replay_inputs(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT jsonb_agg(jsonb_build_object('orderId',r.order_id,'candidateId',r.candidate_id,
        'sourceOperationKey',r.source_operation_key,'recoveryOperationKey',r.recovery_operation_key,
        'profile',snapshot.profile_snapshot,'triage',selected.result,
        'triageAccountId',r.triage_account_id,
        'revisions',(SELECT jsonb_agg(proof ORDER BY proof->>'stage')
            FROM jsonb_array_elements(h.batches->c.batch->'revisions') proof
            WHERE proof->>'candidateId'=c.candidate_id AND proof->>'stage' IN ('triage','feature_remainder'))
    ) ORDER BY r.candidate_id)
    FROM public.paid_basic_2047_feature_replays r
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(r.request_id,p_job_key,p_input_hash)
    JOIN public.analysis_v2_candidate_feature_rows c ON (c.request_id,c.candidate_id)=(r.request_id,r.candidate_id)
    JOIN public.paid_basic_profile_2047_recoveries h ON (h.request_id,h.order_id)=(r.request_id,r.order_id)
    JOIN public.earlybird_orders o ON o.id=r.order_id
    JOIN public.analysis_v2_scheduler_operations t ON (t.request_id,t.operation_key)=(r.triage_request_id,r.triage_operation_key)
    CROSS JOIN LATERAL (SELECT item->'result' AS result FROM jsonb_array_elements(t.result_json->'results') item
        WHERE item->>'accountId'=r.triage_account_id AND item->>'source'='checkpoint') selected
    CROSS JOIN LATERAL (
        SELECT p.profile_snapshot FROM public.analysis_v2_profile_fetch_outcomes p
        JOIN public.analysis_requests source ON source.id=p.request_id AND source.user_id=o.user_id
        WHERE source.idempotency_key IN ('earlybird:'||o.id::text,'earlybird:'||o.id::text||'.r1')
          AND p.username=c.instagram_id AND p.job_key='track:profiles:batch:'||c.batch
          AND p.status='success' AND p.profile_snapshot->>'isPrivate'='false'
        ORDER BY (source.id=r.request_id) DESC,p.captured_at DESC LIMIT 1
    ) snapshot
    WHERE r.request_id=p_request_id AND public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token);
$$;

-- A known pre-dispatch failure may be redelivered only while every record of
-- the replacement attempt is absent. Existing receipts are never reopened.
CREATE FUNCTION public.list_unsent_paid_basic_2047_feature_replays(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text,p_operations text[]
) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT coalesce(array_agg(r.recovery_operation_key ORDER BY r.candidate_id),ARRAY[]::text[])
    FROM public.paid_basic_2047_feature_replays r
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(r.request_id,p_job_key,p_input_hash)
    WHERE r.request_id=p_request_id AND r.recovery_operation_key=ANY(p_operations)
      AND cardinality(p_operations) BETWEEN 1 AND 4
      AND public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token)
      AND r.result_hash IS NULL
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
          WHERE (a.request_id,a.operation_key)=(r.request_id,r.recovery_operation_key))
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
          WHERE (b.run_id,b.operation_key)=(r.request_id::text,r.recovery_operation_key))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
          WHERE (c.request_id,c.operation_key)=(r.request_id,r.recovery_operation_key));
$$;

-- Copy only new, settled worker checkpoints. Uncertain new attempts and every
-- historical candidate/checkpoint/receipt remain available for reconciliation.
CREATE FUNCTION public.finish_paid_basic_2047_feature_replays(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE affected integer;
BEGIN
    IF p_job_key IS DISTINCT FROM 'track:approved-feature-recovery:2047'
       OR NOT EXISTS (SELECT FROM public.paid_basic_2047_feature_replays r WHERE r.request_id=p_request_id)
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_FENCE_MISMATCH'; END IF;
    PERFORM 1 FROM public.analysis_requests r WHERE (r.id,r.status,r.error_message)=
        (p_request_id,'processing','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_FENCE_MISMATCH'; END IF;
    PERFORM 1 FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.input_hash)=(p_request_id,p_job_key,p_input_hash)
      AND (CASE WHEN p_claim_token IS NOT NULL THEN
          (j.lease_token,j.status,j.claim_workload_role,j.claim_contract_version)=(p_claim_token,'processing','paid',2)
          AND j.lease_expires_at>clock_timestamp()
      ELSE j.status IN ('pending','processing') AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())
          AND (j.attempt_count>=7 OR j.created_at<=clock_timestamp()-interval '20 minutes')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request_id
               AND l.state IN ('leased','quarantined') AND l.expires_at>clock_timestamp()) END)
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_FENCE_MISMATCH'; END IF;

    UPDATE public.paid_basic_2047_feature_replays r SET result_hash=c.result_hash,result_json=c.result_json
    FROM public.analysis_v2_ai_result_checkpoints c
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)=
        (c.request_id,c.job_key,c.operation_key,1)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt)=
        (a.request_id::text,a.operation_key,a.attempt)
    WHERE (r.request_id,r.recovery_operation_key)=(c.request_id,c.operation_key)
       AND (c.request_id,c.job_key,c.stage,c.source,c.attempt)=(p_request_id,p_job_key,'featureAnalysis','generated',1)
       AND r.result_hash IS NULL AND a.status='success' AND a.finish_reason='STOP' AND a.usage_complete
       AND b.order_id=r.order_id::text AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL
       AND c.input_hash=r.recovery_identity->>'input_hash' AND c.media_snapshot_hash=r.recovery_identity->>'media_snapshot_hash'
       AND public.analysis_v2_result_valid_public_copy(c.result_json->>'oneLineOverview',180);
    GET DIAGNOSTICS affected=ROW_COUNT;

    UPDATE public.analysis_pipeline_jobs SET status='completed', completed_at=clock_timestamp(),
        updated_at=clock_timestamp(), completion_token=coalesce(p_claim_token,gen_random_uuid()), completion_fanout_hash=md5('[]'),
        lease_token=NULL,lease_expires_at=NULL WHERE (request_id,job_key)=(p_request_id,p_job_key);
    UPDATE public.analysis_requests SET status='failed',background_processing=false WHERE id=p_request_id;
    RETURN affected;
END;
$$;

CREATE FUNCTION public.reap_stale_paid_basic_2047_feature_replays(p_request_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE job public.analysis_pipeline_jobs%ROWTYPE;
BEGIN
    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:2047')
      AND j.status IN ('pending','processing') AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())
      AND (j.attempt_count>=7 OR j.created_at<=clock_timestamp()-interval '20 minutes');
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM public.finish_paid_basic_2047_feature_replays(p_request_id,job.job_key,NULL,job.input_hash);
    RETURN true;
EXCEPTION WHEN lock_not_available THEN RETURN false;
WHEN raise_exception THEN
    IF SQLERRM='PAID_BASIC_2047_FEATURE_FENCE_MISMATCH' THEN RETURN false; END IF;
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.reap_stale_paid_basic_2047_feature_replays(uuid),
    public.load_paid_basic_2047_feature_replay_inputs(uuid,text,uuid,text),
    public.list_unsent_paid_basic_2047_feature_replays(uuid,text,uuid,text,text[]),
    public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.reap_stale_paid_basic_2047_feature_replays(uuid),
    public.load_paid_basic_2047_feature_replay_inputs(uuid,text,uuid,text),
    public.list_unsent_paid_basic_2047_feature_replays(uuid,text,uuid,text,text[]),
    public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text) TO service_role;
COMMIT;
