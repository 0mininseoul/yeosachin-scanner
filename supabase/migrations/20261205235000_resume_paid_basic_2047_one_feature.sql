BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Retain the issued key and its uncertain charge. The active replay pointer
-- may use a second key for exactly the one newly approved candidate.
DO $migration$
DECLARE old_constraint name;
BEGIN
    SELECT c.conname INTO STRICT old_constraint FROM pg_constraint c
    WHERE c.conrelid='public.paid_basic_2047_feature_replays'::regclass AND c.contype='c'
      AND pg_get_constraintdef(c.oid) LIKE '%paid-basic-2047-feature-replay-v1%';
    EXECUTE format('ALTER TABLE public.paid_basic_2047_feature_replays DROP CONSTRAINT %I',old_constraint);
END;
$migration$;
ALTER TABLE public.paid_basic_2047_feature_replays ADD CONSTRAINT paid_basic_2047_recovery_prompt
CHECK (recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v1'
    OR (recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v2'
       AND encode(sha256(convert_to(candidate_id,'UTF8')),'hex')=
           '640b49460c0c95bac19732d2418546b8ef1786d297d27302a64dd4853dd31af7'));

CREATE FUNCTION public.paid_basic_2047_one_feature_marker(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-basic-2047-one-feature-v1'||chr(10)||p_request::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.paid_basic_2047_g7_rejection_sha(p_request uuid,p_order uuid,p_old_operation text)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b))::text,'UTF8')),'hex')
    FROM public.analysis_v2_ai_attempts a
    JOIN public.vertex_ai_budget_reservations b ON
       (b.run_id,b.order_id,b.operation_key,b.attempt)=(a.request_id::text,p_order::text,a.operation_key,a.attempt)
    WHERE (a.request_id,a.job_key,a.operation_key,a.attempt,a.stage,a.status,a.finish_reason,a.usage_complete)=
       (p_request,'track:approved-feature-recovery:2047',p_old_operation,1,'featureAnalysis','rejected','REQUEST_HTTP_403',false)
      AND a.terminalized_at IS NOT NULL
      AND b.state='settled' AND b.usage_unknown AND b.actual_cost_usd IS NULL
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts x WHERE (x.request_id,x.operation_key)=(p_request,p_old_operation))=1
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations x WHERE (x.run_id,x.operation_key)=(p_request::text,p_old_operation))=1
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE (c.request_id,c.operation_key)=(p_request,p_old_operation));
$$;

CREATE FUNCTION public.paid_basic_2047_current_followup_source(p_request uuid,p_candidate text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE source jsonb; enrollment public.maintenance_jobs%ROWTYPE; replay public.paid_basic_2047_feature_replays%ROWTYPE;
BEGIN
    source:=public.paid_basic_2047_followup_feature_source_v1(p_request,p_candidate);
    IF source IS NULL THEN RETURN NULL; END IF;
    SELECT p.* INTO replay FROM public.paid_basic_2047_feature_replays p WHERE (p.request_id,p.candidate_id)=(p_request,p_candidate);
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF replay.recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v1' THEN RETURN source; END IF;

    SELECT m.* INTO enrollment FROM public.maintenance_jobs m
    WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_basic_2047_one_feature_marker(p_request),'succeeded');
    IF NOT FOUND OR enrollment.content_hash<>encode(sha256(convert_to(enrollment.payload::text,'UTF8')),'hex')
       OR (enrollment.payload->>'candidateId',enrollment.payload->>'oldOperation',enrollment.payload->>'newOperation') IS DISTINCT FROM
          (p_candidate,source->>'recoveryOperationKey',replay.recovery_operation_key)
       OR enrollment.payload->'oldIdentity' IS DISTINCT FROM
          jsonb_set(replay.recovery_identity,'{prompt_version}','"paid-basic-2047-feature-replay-v1"')
       OR coalesce(enrollment.payload->>'oldReceiptSha','')!~'^[a-f0-9]{64}$'
       OR public.paid_basic_2047_g7_rejection_sha(p_request,replay.order_id,source->>'recoveryOperationKey') IS DISTINCT FROM
           enrollment.payload->>'oldReceiptSha'
    THEN RETURN NULL; END IF;
    RETURN source || jsonb_build_object('recoveryOperationKey',replay.recovery_operation_key,'repeatFeatureReplay',true);
END;
$$;

CREATE FUNCTION public.paid_basic_2047_one_feature_registered(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT count(*)=1 FROM public.paid_basic_2047_feature_replays p
    WHERE p.request_id=p_request AND p.recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v2'
      AND public.paid_basic_2047_current_followup_source(p.request_id,p.candidate_id)->>'recoveryOperationKey'=p.recovery_operation_key;
$$;

CREATE FUNCTION public.resume_paid_basic_2047_one_feature(p_request uuid,p_old_task_sha text,p_old_receipt_sha text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    previous public.analysis_pipeline_jobs%ROWTYPE;
    replay public.paid_basic_2047_feature_replays%ROWTYPE;
    source jsonb; marker jsonb; new_identity jsonb; new_operation text;
    job constant text:='track:approved-feature-recovery:2047';
BEGIN
    IF p_request IS NULL OR coalesce(p_old_task_sha,'')!~'^[a-f0-9]{64}$'
       OR coalesce(p_old_receipt_sha,'')!~'^[a-f0-9]{64}$' THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
         ('rearm',public.paid_basic_2047_one_feature_marker(p_request))) THEN RETURN 'already_resumed'; END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(p_request,o.user_id,o.preflight_id)
    WHERE (o.result_request_id,o.paid_at,o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.status,f.status,r.status,r.error_message)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900,'analysis_in_progress','manual_review','failed',
          'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND f.capacity_first_started_at IS NOT NULL
      AND r.idempotency_key='earlybird:'||o.id::text||'.r1' FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.paid_basic_2047_signed_review_matches(p_request,4)
       OR NOT public.paid_basic_2047_followup_registered_v1(p_request)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key<>job
                  AND (j.status='processing' OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request
                  AND l.state IN ('leased','quarantined') AND l.expires_at>statement_timestamp())
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays p WHERE p.request_id=p_request)<>7
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays p
           CROSS JOIN LATERAL public.paid_basic_2047_settled_feature_checkpoint(p.request_id,p.candidate_id) c
           WHERE p.request_id=p_request AND (p.result_hash,p.result_json)=(c.result_hash,c.result_json))<>6
    THEN RETURN 'blocked'; END IF;
    SELECT j.* INTO previous FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version,j.attempt_count)
          =(p_request,job,'completed','delivered',7,'paid',2,7)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.completion_token IS NOT NULL
      AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_old_task_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT p.* INTO replay FROM public.paid_basic_2047_feature_replays p
    WHERE (p.request_id,p.order_id)=(p_request,paid.id) AND p.result_hash IS NULL AND p.signed_feature_evidence IS NULL
      AND encode(sha256(convert_to(p.candidate_id,'UTF8')),'hex')='640b49460c0c95bac19732d2418546b8ef1786d297d27302a64dd4853dd31af7'
      AND p.recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v1' FOR UPDATE NOWAIT;
    IF NOT FOUND OR public.paid_basic_2047_g7_rejection_sha(p_request,paid.id,replay.recovery_operation_key)
        IS DISTINCT FROM p_old_receipt_sha THEN RETURN 'blocked'; END IF;
    source:=public.paid_basic_2047_followup_feature_source_v1(p_request,replay.candidate_id);
    IF source IS NULL OR (source->>'recoveryOperationKey',source->>'triageSource') IS DISTINCT FROM
        (replay.recovery_operation_key,'safe_fallback') THEN RETURN 'blocked'; END IF;

    new_identity:=jsonb_set(replay.recovery_identity,'{prompt_version}','"paid-basic-2047-feature-replay-v2"');
    new_operation:=public.analysis_v2_ai_result_operation_key(new_identity);
    IF NOT public.paid_basic_2047_first_feature_source_unused(p_request,new_operation) THEN RETURN 'blocked'; END IF;
    marker:=jsonb_build_object('candidateId',replay.candidate_id,'oldIdentity',replay.recovery_identity,
        'oldOperation',replay.recovery_operation_key,'newOperation',new_operation,'oldReceiptSha',p_old_receipt_sha,'oldTaskSha',p_old_task_sha);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',public.paid_basic_2047_one_feature_marker(p_request),'succeeded',clock_timestamp(),marker,
         encode(sha256(convert_to(marker::text,'UTF8')),'hex'));

    UPDATE public.paid_basic_2047_feature_replays SET recovery_identity=new_identity
    WHERE (request_id,candidate_id)=(p_request,replay.candidate_id);
    IF NOT public.paid_basic_2047_one_feature_registered(p_request)
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_ONE_FEATURE_MARKER_DRIFT'; END IF;
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,
        completed_at=NULL,completion_token=NULL,completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (request_id,job_key)=(p_request,job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,job,previous.dispatch_generation,
        previous.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=8 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_ONE_FEATURE_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

DO $migration$
DECLARE p record; definition text;
BEGIN
    FOR p IN SELECT * FROM (VALUES
      ('public.paid_basic_2047_feature_replay_open(uuid,text,uuid)',
       'AND (j.dispatch_generation<>7 OR public.paid_basic_2047_followup_registered_v1(j.request_id))',
       $text$AND (j.dispatch_generation<>7 OR public.paid_basic_2047_followup_registered_v1(j.request_id))
          AND (j.dispatch_generation<>8 OR public.paid_basic_2047_one_feature_registered(j.request_id))$text$),
      ('public.load_paid_basic_2047_followup_feature_inputs(uuid,text,uuid,text)',
       'ON (j.request_id,j.job_key,j.input_hash,j.dispatch_generation)'||chr(10)||'        =(p.request_id,p_job_key,p_input_hash,7)',
       'ON (j.request_id,j.job_key,j.input_hash)=(p.request_id,p_job_key,p_input_hash) AND j.dispatch_generation IN (7,8)'),
      ('public.load_paid_basic_2047_followup_feature_inputs(uuid,text,uuid,text)',
       'public.paid_basic_2047_followup_feature_source_v1(p.request_id,p.candidate_id)',
       'public.paid_basic_2047_current_followup_source(p.request_id,p.candidate_id)'),
      ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
       $old$(j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',7)$old$,
       $new$(j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:2047') AND j.dispatch_generation IN (7,8)$new$),
      ('public.assert_paid_basic_2047_followup_feature_reservation(uuid,text,int,text,uuid,text)',
       $old$ON (j.request_id,j.job_key,j.dispatch_generation)
          =(p.request_id,'track:approved-feature-recovery:2047',7)$old$,
       $new$ON (j.request_id,j.job_key)=(p.request_id,'track:approved-feature-recovery:2047')
          AND (j.dispatch_generation=7 OR (j.dispatch_generation=8 AND p.recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v2'))$new$),
      ('public.assert_paid_basic_2047_followup_feature_reservation(uuid,text,int,text,uuid,text)',
       'public.paid_basic_2047_followup_feature_source_v1(p.request_id,p.candidate_id)',
       'public.paid_basic_2047_current_followup_source(p.request_id,p.candidate_id)'),
      ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
       'j.dispatch_generation IN (6,7)','j.dispatch_generation IN (6,7,8)'),
      ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
       'j.dispatch_generation IN (6,7)','j.dispatch_generation IN (6,7,8)'),
      ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)',
       'SELECT CASE WHEN j.dispatch_generation=7 THEN',
       $new$SELECT CASE WHEN j.dispatch_generation=8 THEN
           (SELECT m.terminal_at FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
                 ('rearm',public.paid_basic_2047_one_feature_marker(j.request_id)))
           WHEN j.dispatch_generation=7 THEN$new$),
      ('public.reap_stale_paid_basic_2047_feature_replays(uuid)',
       'SELECT CASE WHEN j.dispatch_generation=7 THEN',
       $new$SELECT CASE WHEN j.dispatch_generation=8 THEN
           (SELECT m.terminal_at FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
                 ('rearm',public.paid_basic_2047_one_feature_marker(j.request_id)))
           WHEN j.dispatch_generation=7 THEN$new$),
      ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)','j.attempt_count>=7',
       'j.attempt_count>=CASE WHEN j.dispatch_generation=8 THEN 9 ELSE 7 END'),
      ('public.reap_stale_paid_basic_2047_feature_replays(uuid)','j.attempt_count>=7',
       'j.attempt_count>=CASE WHEN j.dispatch_generation=8 THEN 9 ELSE 7 END'),
      ('public.paid_basic_2047_retained_triage_for_review(uuid,text)',
       'public.paid_basic_2047_followup_feature_source_v1(r.request_id,r.candidate_id)',
       'public.paid_basic_2047_current_followup_source(r.request_id,r.candidate_id)'),
      ('public.paid_basic_2047_signed_materialization_open(uuid,text,uuid,text)',
       'j.dispatch_generation=7 AND j.lease_expires_at',
       '(j.dispatch_generation=7 OR (j.dispatch_generation=8 AND public.paid_basic_2047_one_feature_registered(p_request))) AND j.lease_expires_at')
    ) p(signature,anchor,replacement) LOOP
        definition:=pg_get_functiondef(p.signature::regprocedure);
        IF cardinality(string_to_array(definition,p.anchor))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_ONE_FEATURE_ROUTINE_DRIFT %',p.signature;
        END IF;
        EXECUTE replace(definition,p.anchor,p.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_2047_one_feature_marker(uuid),
    public.paid_basic_2047_g7_rejection_sha(uuid,uuid,text),
    public.paid_basic_2047_current_followup_source(uuid,text),
    public.paid_basic_2047_one_feature_registered(uuid),
    public.resume_paid_basic_2047_one_feature(uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
