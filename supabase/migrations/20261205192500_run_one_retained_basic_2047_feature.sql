BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Null original-attempt fields identify a verified first feature evaluation.
-- The original four approved replays retain their receipt requirements.
ALTER TABLE public.paid_basic_2047_feature_replays
    ALTER COLUMN source_attempt DROP NOT NULL,
    ALTER COLUMN source_receipt_sha256 DROP NOT NULL,
    ADD CONSTRAINT paid_basic_2047_feature_replay_source_pair
        CHECK ((source_attempt IS NULL)=(source_receipt_sha256 IS NULL));

CREATE FUNCTION public.paid_basic_2047_first_feature_source_unused(
    p_request uuid,p_source_operation text
) RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH scope AS (
        SELECT paid.id,paid.user_id FROM public.earlybird_orders paid
        WHERE (paid.result_request_id,paid.paid_at,paid.plan_id,paid.actual_amount_krw)
              =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900)
    ), lineage AS (
        SELECT r.id FROM scope paid JOIN public.analysis_requests r ON r.user_id=paid.user_id
        WHERE r.idempotency_key='earlybird:'||paid.id::text
           OR r.idempotency_key~('^earlybird:'||paid.id::text||'[.]r[0-9]+$')
    )
    SELECT p_source_operation~'^feature-analysis:[a-f0-9]{64}$'
      AND EXISTS (SELECT FROM scope)
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_ai_attempts a ON
          (a.request_id,a.operation_key)=(l.id,p_source_operation))
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_ai_result_checkpoints c ON
          (c.request_id,c.operation_key)=(l.id,p_source_operation))
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_scheduler_operations s ON
          (s.request_id,s.operation_key)=(l.id,p_source_operation))
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
          WHERE b.operation_key=p_source_operation AND (b.order_id IN (SELECT id::text FROM scope)
              OR b.run_id IN (SELECT id::text FROM lineage)));
$$;

CREATE FUNCTION public.resume_paid_basic_2047_first_feature(
    p_request uuid,p_proof jsonb,p_previous_task_sha text
) RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='Asia/Seoul' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    previous public.analysis_pipeline_jobs%ROWTYPE;
    seal text;
    payload jsonb;
    ready integer;
    v_job_key constant text:='track:approved-feature-recovery:2047';
    candidate_sha constant text:='a4de76961b5403678c6f39a93073bf2c2518a556be25735c04451c227ff1cfda';
    prompt_alias constant jsonb:='"paid-basic-2047-feature-replay-v1"';
BEGIN
    IF p_request IS NULL OR coalesce(p_previous_task_sha,'')!~'^[a-f0-9]{64}$'
       OR jsonb_typeof(p_proof) IS DISTINCT FROM 'object'
       OR NOT (p_proof ?& ARRAY['candidateId','sourceOperationKey','sourceIdentity','recoveryOperationKey',
           'recoveryIdentity','triageRequestId','triageOperationKey','triageAccountId'])
       OR p_proof-ARRAY['candidateId','sourceOperationKey','sourceIdentity','recoveryOperationKey',
           'recoveryIdentity','triageRequestId','triageOperationKey','triageAccountId']<>'{}'::jsonb
       OR encode(sha256(convert_to(p_proof->>'candidateId','UTF8')),'hex') IS DISTINCT FROM candidate_sha
       OR encode(sha256(convert_to(p_proof->>'sourceOperationKey','UTF8')),'hex') IS DISTINCT FROM
          '30c1366276352e49cedaf1ccc57c3daf568e8766da6643d3d8f567cb1dc8a589'
       OR encode(sha256(convert_to(p_proof->>'recoveryOperationKey','UTF8')),'hex') IS DISTINCT FROM
          '892d21802e5dec8b1c613dd3b1cd9088e7762ea21298bdf1b198737dac369eab'
       OR (p_proof->'sourceIdentity'->>'input_hash',p_proof->'sourceIdentity'->>'media_snapshot_hash')
            IS DISTINCT FROM ('f9f57315e3c73a565015b846acd5354105b450acefc2317c3de2647ff9d25e69',
                '99c9d10e0a688e69c240295836e7d3221947db9a25303668854012a29f4acb3c')
       OR public.analysis_v2_valid_ai_result_identity(p_proof->'sourceIdentity') IS NOT TRUE
       OR (p_proof->'sourceIdentity'->>'stage',p_proof->'sourceIdentity'->>'cache_scope')
           IS DISTINCT FROM ('featureAnalysis','request')
       OR p_proof->'sourceIdentity'->'prompt_version'=prompt_alias
       OR public.analysis_v2_ai_result_operation_key(p_proof->'sourceIdentity') IS DISTINCT FROM p_proof->>'sourceOperationKey'
       OR p_proof->'recoveryIdentity' IS DISTINCT FROM jsonb_set(p_proof->'sourceIdentity','{prompt_version}',prompt_alias)
       OR public.analysis_v2_ai_result_operation_key(p_proof->'recoveryIdentity') IS DISTINCT FROM p_proof->>'recoveryOperationKey'
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id,r.idempotency_key)=(p_request,o.user_id,o.preflight_id,'earlybird:'||o.id::text||'.r1')
    WHERE (o.result_request_id,o.paid_at,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900)
      AND (o.status,f.status,r.status)=('analysis_in_progress','manual_review','failed')
      AND r.error_message='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
      AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-2047-first-feature:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN RETURN 'already_resumed'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR NOT public.paid_basic_2047_feature_review_unchanged(p_request)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR NOT public.paid_basic_2047_first_feature_source_unused(p_request,p_proof->>'sourceOperationKey')
       OR NOT public.paid_basic_2047_first_feature_source_unused(p_request,p_proof->>'recoveryOperationKey')
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs a WHERE a.request_id=p_request AND a.job_key<>v_job_key
            AND (a.status='processing' OR a.lease_token IS NOT NULL OR a.lease_expires_at IS NOT NULL))
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO previous FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)
        =(p_request,v_job_key,'completed','delivered',4,'paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.completion_token IS NOT NULL
      AND j.dispatch_reservation_token IS NOT NULL AND j.attempt_count BETWEEN 1 AND 6
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_previous_task_sha
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT count(*) INTO ready
    FROM public.paid_basic_2047_feature_replays v
    JOIN public.analysis_v2_ai_attempts old ON (old.request_id,old.operation_key,old.attempt)
        =(v.source_request_id,v.source_operation_key,v.source_attempt)
    JOIN public.vertex_ai_budget_reservations prior ON (prior.run_id,prior.order_id,prior.operation_key,prior.attempt)
        =(old.request_id::text,v.order_id::text,old.operation_key,old.attempt)
    JOIN public.analysis_v2_ai_result_checkpoints c ON (c.request_id,c.job_key,c.operation_key,c.result_hash,c.result_json)
        =(v.request_id,v_job_key,v.recovery_operation_key,v.result_hash,v.result_json)
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)
        =(c.request_id,c.job_key,c.operation_key,1)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)
        =(a.request_id::text,v.order_id::text,a.operation_key,a.attempt)
    WHERE (v.request_id,v.order_id)=(p_request,paid.id)
      AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
      AND b.actual_cost_usd IS NOT NULL
      AND v.source_receipt_sha256=encode(sha256(convert_to(jsonb_build_array(to_jsonb(old),to_jsonb(prior))::text,'UTF8')),'hex');
    IF ready<>4 OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays v WHERE v.request_id=p_request)<>4
    THEN RETURN 'blocked'; END IF;

    INSERT INTO public.paid_basic_2047_feature_replays(request_id,order_id,candidate_id,source_request_id,
        source_operation_key,source_attempt,source_receipt_sha256,recovery_identity,triage_request_id,triage_operation_key,
        triage_account_id,retry_started_at)
    SELECT p_request,paid.id,c.candidate_id,p_request,p_proof->>'sourceOperationKey',NULL,NULL,
        p_proof->'recoveryIdentity',t.request_id,t.operation_key,p_proof->>'triageAccountId',clock_timestamp()
    FROM public.analysis_v2_candidate_feature_rows c
    JOIN public.analysis_v2_paid_gender_reviews rev ON (rev.request_id,rev.revision,rev.bundle_version)=(c.request_id,1,4)
    JOIN public.paid_basic_profile_2047_recoveries h ON h.request_id=c.request_id
    JOIN public.analysis_order_audit_candidates old ON (old.request_id,old.candidate_id,old.version)=(c.request_id,c.candidate_id,4)
    JOIN public.analysis_order_audit_candidates latest ON (latest.request_id,latest.candidate_id,latest.version)=
        (c.request_id,c.candidate_id,(SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=c.request_id))
    JOIN public.analysis_requests tr ON tr.id=(p_proof->>'triageRequestId')::uuid AND tr.user_id=paid.user_id
    JOIN public.analysis_v2_scheduler_operations t ON (t.request_id,t.job_key,t.operation_key,t.stage,t.status)=
        (tr.id,'track:profile-ai:batch:'||c.batch,p_proof->>'triageOperationKey','genderTriage','ready')
    JOIN public.analysis_v2_ai_attempts ta ON (ta.request_id,ta.job_key,ta.operation_key,ta.stage,ta.status)=
        (t.request_id,t.job_key,t.operation_key,'genderTriage','success')
    JOIN public.vertex_ai_budget_reservations tb ON (tb.run_id,tb.operation_key,tb.attempt,tb.order_id)=
        (ta.request_id::text,ta.operation_key,ta.attempt,paid.id::text)
    WHERE (c.request_id,c.candidate_id,c.terminal_classification)=(p_request,p_proof->>'candidateId','unavailable')
      AND c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL AND c.pre_feature_admission IS NULL
      AND rev.decisions->>c.candidate_id='female' AND (to_jsonb(old)-ARRAY['version','created_at'])=(to_jsonb(latest)-ARRAY['version','created_at'])
      AND tr.idempotency_key IN ('earlybird:'||paid.id::text,'earlybird:'||paid.id::text||'.r1')
      AND ta.usage_complete AND tb.state='settled' AND NOT tb.usage_unknown AND tb.actual_cost_usd IS NOT NULL
      AND (SELECT count(*) FROM jsonb_array_elements(t.result_json->'results') item
           WHERE item->>'accountId'=p_proof->>'triageAccountId' AND item->>'source'='checkpoint'
             AND item->'result'->>'routingDecision'='route_to_feature_analysis')=1
      AND (SELECT count(DISTINCT proof->>'stage') FROM jsonb_array_elements(h.batches->c.batch->'revisions') proof
           WHERE proof->>'candidateId'=c.candidate_id AND proof->>'stage' IN ('triage','feature_remainder')
             AND proof->>'contentSha256'~'^[a-f0-9]{64}$')=2;
    GET DIAGNOSTICS ready=ROW_COUNT;
    IF ready<>1 THEN RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_FEATURE_SOURCE_DRIFT'; END IF;

    payload:=jsonb_build_object('version',1,'oldTaskSha',p_previous_task_sha,'candidateSha',candidate_sha,
        'priorJobSha',encode(sha256(convert_to(to_jsonb(previous)::text,'UTF8')),'hex'),
        'sourceOperationSha',encode(sha256(convert_to(p_proof->>'sourceOperationKey','UTF8')),'hex'),
        'recoveryOperationSha',encode(sha256(convert_to(p_proof->>'recoveryOperationKey','UTF8')),'hex'));
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal,'succeeded',clock_timestamp(),payload,encode(sha256(convert_to(payload::text,'UTF8')),'hex'));
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
         completion_token=NULL,completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (request_id,job_key)=(p_request,v_job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,v_job_key,previous.dispatch_generation,
        previous.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=5 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_FEATURE_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_basic_2047_feature_review_unchanged(uuid)',
         'WHERE p.request_id=p_request_id AND b.version>=4',
         'WHERE p.request_id=p_request_id AND p.source_attempt IS NOT NULL AND b.version>=4'),
        ('public.paid_basic_2047_feature_review_unchanged(uuid)',
         $old$AND (to_jsonb(original)-ARRAY['version','created_at'])=(to_jsonb(current_row)-ARRAY['version','created_at']))=4;$old$,
         $new$AND (to_jsonb(original)-ARRAY['version','created_at'])=(to_jsonb(current_row)-ARRAY['version','created_at']))=4
       AND NOT EXISTS (
           SELECT FROM public.paid_basic_2047_feature_replays first_feature
           WHERE first_feature.request_id=p_request_id AND first_feature.source_attempt IS NULL
             AND NOT EXISTS (
                 SELECT FROM public.analysis_order_audit_candidates original
                 CROSS JOIN current_bundle b
                 JOIN public.analysis_order_audit_candidates latest ON
                   (latest.request_id,latest.candidate_id,latest.version)
                    =(first_feature.request_id,first_feature.candidate_id,b.version)
                 WHERE (original.request_id,original.candidate_id,original.version)
                      =(first_feature.request_id,first_feature.candidate_id,4)
                   AND (to_jsonb(original)-ARRAY['version','created_at'])=(to_jsonb(latest)-ARRAY['version','created_at'])
             )
       );$new$),
        ('public.load_paid_basic_2047_feature_replay_inputs(uuid,text,uuid,text)',
         $old$'sourceOperationKey',r.source_operation_key,$old$,
         $new$'firstFeatureReplay',r.source_attempt IS NULL,'sourceOperationKey',r.source_operation_key,$new$),
        ('public.load_paid_basic_2047_feature_replay_inputs(uuid,text,uuid,text)',
         'WHERE r.request_id=p_request_id AND public.paid_basic_2047_feature_replay_open',
         'WHERE r.request_id=p_request_id AND (r.source_attempt IS NULL)=(j.dispatch_generation=5)
         AND public.paid_basic_2047_feature_replay_open'),
        ('public.list_unsent_paid_basic_2047_feature_replays(uuid,text,uuid,text,text[])',
         'AND CASE WHEN j.dispatch_generation>=4 THEN',
         $new$AND (r.source_attempt IS NULL)=(j.dispatch_generation=5)
      AND CASE WHEN j.dispatch_generation=5 THEN
          NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
              WHERE (b.run_id,b.operation_key)=(r.request_id::text,r.recovery_operation_key))
          WHEN j.dispatch_generation>=4 THEN$new$),
        ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
         '    SELECT EXISTS (',
         $new$    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
           (j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',5)
           AND (p_job_key='track:approved-feature-recovery:2047'
                OR j.status IN ('pending','processing')
                OR EXISTS (SELECT FROM public.paid_basic_2047_feature_replays x WHERE
                    (x.request_id,x.recovery_operation_key)=(p_request_id,p_operation_key)))) THEN
        IF NOT EXISTS (
            SELECT FROM public.paid_basic_2047_feature_replays r
            JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.dispatch_generation)=
                (r.request_id,'track:approved-feature-recovery:2047',5)
            JOIN public.maintenance_jobs seal ON (seal.kind,seal.target_key_hash,seal.state)=('rearm',
                encode(sha256(convert_to('paid-basic-2047-first-feature:v1'||chr(10)||p_request_id::text,'UTF8')),'hex'),'succeeded')
            WHERE (r.request_id,r.recovery_operation_key)=(p_request_id,p_operation_key)
              AND p_attempt=1 AND r.source_attempt IS NULL AND r.source_receipt_sha256 IS NULL AND r.result_hash IS NULL
              AND (p_job_key,p_claim_token) IS NOT DISTINCT FROM (CASE WHEN p_order_id IS NULL THEN j.job_key END,
                   CASE WHEN p_order_id IS NULL THEN j.lease_token END)
              AND (p_order_id IS NULL OR p_order_id=r.order_id::text)
              AND seal.content_hash=encode(sha256(convert_to(seal.payload::text,'UTF8')),'hex')
              AND seal.payload->>'recoveryOperationSha'=encode(sha256(convert_to(r.recovery_operation_key,'UTF8')),'hex')
              AND seal.payload->>'sourceOperationSha'=encode(sha256(convert_to(r.source_operation_key,'UTF8')),'hex')
              AND seal.payload->>'candidateSha'=encode(sha256(convert_to(r.candidate_id,'UTF8')),'hex')
              AND public.paid_basic_2047_feature_replay_open(j.request_id,j.job_key,j.lease_token)
              AND public.paid_basic_2047_first_feature_source_unused(p_request_id,r.source_operation_key)
              AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
                  WHERE (a.request_id,a.operation_key)=(r.request_id,r.recovery_operation_key))
        ) THEN RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_FEATURE_RESERVATION_DENIED'; END IF;
        RETURN;
    END IF;
    SELECT EXISTS ($new$),
        ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)',
         'WHERE p.request_id=j.request_id),j.created_at)',
         'WHERE p.request_id=j.request_id AND (p.source_attempt IS NULL)=(j.dispatch_generation=5)),j.created_at)'),
        ('public.reap_stale_paid_basic_2047_feature_replays(uuid)',
         'WHERE p.request_id=j.request_id),j.created_at)',
         'WHERE p.request_id=j.request_id AND (p.source_attempt IS NULL)=(j.dispatch_generation=5)),j.created_at)')
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_FEATURE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_2047_first_feature_source_unused(uuid,text),
    public.resume_paid_basic_2047_first_feature(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
