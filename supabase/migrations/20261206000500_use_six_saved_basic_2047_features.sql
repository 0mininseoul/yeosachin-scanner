BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_basic_2047_saved_six_marker(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-basic-2047-saved-six-v1:'||p_request::text,'UTF8')),'hex');
$$;

-- The operator's signed female decision remains intact. The one uncovered
-- candidate never enters scoring or any dependent collection/model stage.
CREATE FUNCTION public.paid_basic_2047_omitted_candidate(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p.candidate_id
    FROM public.maintenance_jobs m JOIN public.paid_basic_2047_feature_replays p
     ON (p.request_id,p.candidate_id,p.recovery_operation_key)=(p_request,m.payload->>'candidateId',m.payload->>'operation')
    WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_basic_2047_saved_six_marker(p_request),'succeeded')
      AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
      AND p.recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v2'
      AND encode(sha256(convert_to(p.candidate_id,'UTF8')),'hex')=
          '640b49460c0c95bac19732d2418546b8ef1786d297d27302a64dd4853dd31af7'
      AND p.result_hash IS NULL AND p.signed_feature_evidence IS NULL
      AND coalesce(m.payload->>'priorReceiptSha','')~'^[a-f0-9]{64}$'
      AND public.paid_basic_2047_g7_rejection_sha(p_request,p.order_id,p.recovery_operation_key)=m.payload->>'priorReceiptSha';
$$;

CREATE FUNCTION public.paid_basic_2047_scoring_decisions(p_request uuid,p_decisions jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_decisions - coalesce(public.paid_basic_2047_omitted_candidate(p_request),'');
$$;

CREATE FUNCTION public.paid_basic_2047_annotate_omitted_feature(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT coalesce((SELECT jsonb_set(p_envelope,'{paidGenderReview,omitted2047Feature}',to_jsonb(proof.candidate))
        FROM (SELECT public.paid_basic_2047_omitted_candidate(p_request) AS candidate) proof
        WHERE proof.candidate IS NOT NULL AND p_envelope ? 'paidGenderReview'
          AND EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') x
                    WHERE (x->>'candidateId',x->>'status',x->>'unavailableReason')=
                        (proof.candidate,'analysis_unavailable','ai_response'))),p_envelope);
$$;

CREATE FUNCTION public.resume_paid_basic_2047_saved_six(p_request uuid,p_task_sha text,p_receipt_sha text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE; previous public.analysis_pipeline_jobs%ROWTYPE;
    omission public.paid_basic_2047_feature_replays%ROWTYPE; marker jsonb;
    job constant text:='track:approved-feature-recovery:2047';
BEGIN
    IF p_request IS NULL OR coalesce(p_task_sha,'')!~'^[a-f0-9]{64}$'
       OR coalesce(p_receipt_sha,'')!~'^[a-f0-9]{64}$' THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;

    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
       ('rearm',public.paid_basic_2047_saved_six_marker(p_request))) THEN RETURN 'already_resumed'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(p_request,o.user_id,o.preflight_id)
    WHERE (o.result_request_id,o.paid_at,o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.status,f.status,r.status,r.error_message)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900,'analysis_in_progress','manual_review','failed',
          'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND f.capacity_first_started_at IS NOT NULL
      AND r.idempotency_key='earlybird:'||o.id::text||'.r1' FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.paid_basic_2047_signed_review_matches(p_request,4)
       OR NOT public.paid_basic_2047_one_feature_registered(p_request)
       OR NOT public.admin_paid_gender_review_eligible_v1(p_request)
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
          =(p_request,job,'completed','delivered',8,'paid',2,8)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.completion_token IS NOT NULL
      AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_task_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO omission FROM public.paid_basic_2047_feature_replays p
    WHERE (p.request_id,p.order_id)=(p_request,paid.id) AND p.result_hash IS NULL AND p.signed_feature_evidence IS NULL
      AND p.recovery_identity->>'prompt_version'='paid-basic-2047-feature-replay-v2'
      AND encode(sha256(convert_to(p.candidate_id,'UTF8')),'hex')='640b49460c0c95bac19732d2418546b8ef1786d297d27302a64dd4853dd31af7';
    IF NOT FOUND OR public.paid_basic_2047_g7_rejection_sha(p_request,paid.id,omission.recovery_operation_key)
                    IS DISTINCT FROM p_receipt_sha THEN RETURN 'blocked'; END IF;
    marker:=jsonb_build_object('candidateId',omission.candidate_id,'operation',omission.recovery_operation_key,
        'priorReceiptSha',p_receipt_sha,'priorTaskSha',p_task_sha);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',public.paid_basic_2047_saved_six_marker(p_request),'succeeded',clock_timestamp(),marker,
         encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,
        completed_at=NULL,completion_token=NULL,completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (request_id,job_key)=(p_request,job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,job,previous.dispatch_generation,
        previous.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=9 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_SAVED_SIX_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

CREATE FUNCTION public.load_paid_basic_2047_saved_feature_inputs(p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT jsonb_agg(source-'triageSource')
    FROM public.paid_basic_2047_feature_replays r
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.dispatch_generation)=(r.request_id,p_job_key,9)
    CROSS JOIN LATERAL public.paid_basic_2047_current_followup_source(r.request_id,r.candidate_id) source
    WHERE r.request_id=p_request_id AND source->>'triageSource'='checkpoint'
      AND (source->>'recoveryOperationKey',source->'profile'->>'postsCount')=(r.recovery_operation_key,'0')
      AND r.result_hash IS NOT NULL
      AND public.paid_basic_2047_signed_materialization_open(p_request_id,p_job_key,p_claim_token,p_input_hash)
    HAVING count(*)=1;
$$;

DO $migration$
DECLARE patch record; definition text;
        six_count constant text:='(CASE WHEN public.paid_basic_2047_omitted_candidate(p_request) IS NULL THEN 7 ELSE 6 END)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.paid_basic_2047_feature_replay_open(uuid,text,uuid)','AND (j.dispatch_generation<>8',
       'AND j.dispatch_generation<>9 AND (j.dispatch_generation<>8'),
      ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
       '    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE'||chr(10)||
       '       (j.request_id,j.job_key)=(p_request_id,''track:approved-feature-recovery:2047'') AND j.dispatch_generation IN (7,8)',
       $new$    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
       (j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',9)
       AND (p_job_key=j.job_key OR j.status IN ('pending','processing'))) THEN
        RAISE EXCEPTION 'PAID_BASIC_2047_SAVED_SIX_NO_MODEL';
    END IF;
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
       (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:2047') AND j.dispatch_generation IN (7,8)$new$),
      ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
       'j.dispatch_generation IN (6,7,8)','j.dispatch_generation IN (6,7,8,9)'),
      ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
       'j.dispatch_generation IN (6,7,8)','j.dispatch_generation IN (6,7,8,9)'),
      ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)','SELECT CASE WHEN j.dispatch_generation=8 THEN',
       $new$SELECT CASE WHEN j.dispatch_generation=9 THEN
           (SELECT m.terminal_at FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
                 ('rearm',public.paid_basic_2047_saved_six_marker(j.request_id)))
           WHEN j.dispatch_generation=8 THEN$new$),
      ('public.reap_stale_paid_basic_2047_feature_replays(uuid)','SELECT CASE WHEN j.dispatch_generation=8 THEN',
       $new$SELECT CASE WHEN j.dispatch_generation=9 THEN
           (SELECT m.terminal_at FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
                 ('rearm',public.paid_basic_2047_saved_six_marker(j.request_id)))
           WHEN j.dispatch_generation=8 THEN$new$),
      ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)','CASE WHEN j.dispatch_generation=8 THEN 9 ELSE 7 END',
       'CASE j.dispatch_generation WHEN 9 THEN 11 WHEN 8 THEN 9 ELSE 7 END'),
      ('public.reap_stale_paid_basic_2047_feature_replays(uuid)','CASE WHEN j.dispatch_generation=8 THEN 9 ELSE 7 END',
       'CASE j.dispatch_generation WHEN 9 THEN 11 WHEN 8 THEN 9 ELSE 7 END'),
      ('public.paid_basic_2047_signed_materialization_open(uuid,text,uuid,text)',
       '(j.dispatch_generation=7 OR (j.dispatch_generation=8 AND public.paid_basic_2047_one_feature_registered(p_request)))',
       '(j.dispatch_generation=7 OR (j.dispatch_generation=8 AND public.paid_basic_2047_one_feature_registered(p_request)) OR '
       ||'(j.dispatch_generation=9 AND public.paid_basic_2047_omitted_candidate(p_request) IS NOT NULL))'),
      ('public.load_paid_basic_2047_feature_materialization(uuid,text,uuid,text)',
       'count(*)=7 AND count(DISTINCT r.candidate_id)=7',
       'count(*)='||six_count||' AND count(DISTINCT r.candidate_id)='||six_count),
      ('public.seal_paid_basic_2047_feature_materialization(uuid,text,uuid,text,jsonb)',
       'jsonb_array_length(p_proofs)<>7','jsonb_array_length(p_proofs)<>'||six_count),
      ('public.seal_paid_basic_2047_feature_materialization(uuid,text,uuid,text,jsonb)',
       'FROM jsonb_array_elements(p_proofs) v)<>7','FROM jsonb_array_elements(p_proofs) v)<>'||six_count),
      ('public.materialize_paid_basic_2047_signed_features(uuid,integer,integer)',
       'IF changed<>7 THEN','IF changed<>'||six_count||' THEN'),
      ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
       '    SELECT CASE'||chr(10)||'        WHEN o.paid_at',
       '    review.decisions:=public.paid_basic_2047_scoring_decisions(p_request_id,review.decisions);'||chr(10)||
       '    SELECT CASE'||chr(10)||'        WHEN o.paid_at'),
      ('public.paid_basic_2047_signed_features_for_batch(uuid,jsonb)',
       'SELECT coalesce((SELECT jsonb_set','SELECT public.paid_basic_2047_annotate_omitted_feature(p_request,coalesce((SELECT jsonb_set'),
      ('public.analysis_v2_paid_gender_review_for_batch(uuid,jsonb)',
       'FROM jsonb_each(r.decisions) d','FROM jsonb_each(public.paid_basic_2047_scoring_decisions(p_request_id,r.decisions)) d'),
      ('public.analysis_v2_populate_result_gender_stats()',
       'ELSE raw.terminal_classification END AS terminal_classification,',
       $new$WHEN raw.terminal_classification IN ('unavailable','media_unavailable')
                AND review.decisions->>raw.candidate_id='female'
                AND raw.candidate_id=public.paid_basic_2047_omitted_candidate(raw.request_id) THEN 'verified_female'
            ELSE raw.terminal_classification END AS terminal_classification,$new$)
    ) v(signature,anchor,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.anchor))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_SAVED_SIX_ROUTINE_DRIFT %',patch.signature; END IF;
        definition:=replace(definition,patch.anchor,patch.replacement);
        IF patch.signature='public.paid_basic_2047_signed_features_for_batch(uuid,jsonb)' THEN
            IF cardinality(string_to_array(definition,'HAVING count(*)>0),p_envelope);'))<>2
            THEN RAISE EXCEPTION 'PAID_BASIC_2047_SAVED_SIX_ENVELOPE_DRIFT'; END IF;
            definition:=replace(definition,'HAVING count(*)>0),p_envelope);','HAVING count(*)>0),p_envelope));');
        END IF;
        EXECUTE definition;
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_2047_saved_six_marker(uuid),
    public.paid_basic_2047_omitted_candidate(uuid),
    public.paid_basic_2047_scoring_decisions(uuid,jsonb),
    public.paid_basic_2047_annotate_omitted_feature(uuid,jsonb),
    public.resume_paid_basic_2047_saved_six(uuid,text,text),
    public.load_paid_basic_2047_saved_feature_inputs(uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_2047_saved_feature_inputs(uuid,text,uuid,text) TO service_role;
COMMIT;
