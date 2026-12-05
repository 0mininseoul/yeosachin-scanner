BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_basic_2047_c_rejected_receipt_v1(p_request uuid,p_order uuid,p_operation text,p_stage text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT (
      SELECT count(*) FROM public.analysis_v2_ai_attempts a
      JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)
        =(p_request::text,p_order::text,p_operation,1)
      WHERE (a.request_id,a.operation_key,a.stage,a.attempt,a.status,a.finish_reason,a.usage_complete)
         =(p_request,p_operation,p_stage,1,'rejected','REQUEST_HTTP_403',false)
       AND b.state='settled' AND b.usage_unknown AND b.actual_cost_usd IS NULL
       AND encode(sha256(convert_to(jsonb_build_array(to_jsonb(a)-ARRAY['created_at','updated_at','terminalized_at'],
           to_jsonb(b)-ARRAY['created_at','updated_at','settled_at','reserved_at','finalized_at'])::text,'UTF8')),'hex')
         =CASE p_stage WHEN 'genderTriage' THEN 'a6ffc32172cc889147251457b55151a7f4818563bf559a86764ba293656ee47e'
                       WHEN 'featureAnalysis' THEN '8eff081555d86c533d144263a401351e67f4f9dae783f2406e1c169e5d61bfa9' END
    )=1
    AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE (a.request_id,a.operation_key)=(p_request,p_operation))=1
    AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE (b.order_id,b.operation_key)=(p_order::text,p_operation))=1
    AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE (c.request_id,c.operation_key)=(p_request,p_operation));
$$;

-- Exact signed and paid source scope. This reader is deliberately independent
-- of the current claim so the accepted evidence survives completion of g7.
CREATE FUNCTION public.paid_basic_2047_followup_feature_source_v1(p_request uuid,p_candidate_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
    proof jsonb; saved record; source jsonb; source_account jsonb; assessment jsonb; triage jsonb; revisions jsonb;
    triage_source text; profile_key text; projected_key text; feature_source_id text; candidate_sha text;
    job constant text:='track:approved-feature-recovery:2047';
BEGIN
    candidate_sha:=encode(sha256(convert_to(p_candidate_id,'UTF8')),'hex');
    IF candidate_sha NOT IN ('32532d994f39d05b471860996f91f776ec602bf0d4ab535997d3f5f182f35207',
           '640b49460c0c95bac19732d2418546b8ef1786d297d27302a64dd4853dd31af7') THEN RETURN NULL; END IF;
    SELECT a.value INTO STRICT proof FROM public.maintenance_jobs m
    CROSS JOIN LATERAL jsonb_array_elements(m.payload->'inputs') a(value)
    WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
       encode(sha256(convert_to('paid-basic-2047-followup-features:v1'||chr(10)||p_request::text,'UTF8')),'hex'))
       AND encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')=m.content_hash AND a.value->>'candidateId'=p_candidate_id;
    SELECT paid.id AS order_id,c.batch,c.instagram_id,h.batches,pm.profile_snapshot AS profile
    INTO STRICT saved
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id,r.idempotency_key)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1')
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)=(r.id,1,4)
    JOIN public.paid_basic_profile_2047_recoveries h ON (h.request_id,h.order_id)=(r.id,paid.id)
    JOIN public.analysis_v2_candidate_feature_rows c ON (c.request_id,c.candidate_id)=(r.id,p_candidate_id)
    JOIN public.analysis_order_audit_candidates original ON (original.request_id,original.candidate_id,original.version)=(r.id,c.candidate_id,4)
    JOIN public.analysis_order_audit_candidates latest ON (latest.request_id,latest.candidate_id,latest.version)
        =(r.id,c.candidate_id,(SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=r.id))
    JOIN public.analysis_v2_profile_fetch_outcomes pm ON (pm.request_id,pm.job_key,pm.username,pm.status)
        =(r.id,'track:profiles:batch:'||c.batch,c.instagram_id,'success')
    WHERE (paid.result_request_id,paid.paid_at,paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.status)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900,'analysis_in_progress')
      AND f.status='manual_review' AND r.status IN ('failed','processing') AND NOT r.public_display_name_triage
      AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11' AND pm.profile_snapshot->>'isPrivate'='false'
      AND (SELECT max(v.revision) FROM public.analysis_v2_paid_gender_reviews v WHERE v.request_id=r.id)=1
      AND public.paid_basic_2047_feature_review_unchanged(r.id)
      AND review.decisions->>c.candidate_id='female'
      AND (to_jsonb(original)-ARRAY['version','created_at'])=(to_jsonb(latest)-ARRAY['version','created_at'])
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
        AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')));
    profile_key:='profile:'||saved.instagram_id;
    IF candidate_sha='32532d994f39d05b471860996f91f776ec602bf0d4ab535997d3f5f182f35207' THEN
        IF proof->>'avatarArchiveSha' IS DISTINCT FROM 'e522e6701c756e2c8ce3fb38bb26d88cdd70bb1222523c7db7c61a20a166e65d'
           OR encode(sha256(convert_to(proof->>'triageAccountId','UTF8')),'hex') IS DISTINCT FROM
             '0a26080c990f32b8f69fdb943bae93215caf274d101dedf11025fbd1cf996c5e'
           OR encode(sha256(convert_to(proof->>'sourceOperationKey','UTF8')),'hex') IS DISTINCT FROM 'c6bc672944976016b426dc4ba600c8782d091fc359454915516c7c8af635a816'
           OR encode(sha256(convert_to(proof->>'recoveryOperationKey','UTF8')),'hex') IS DISTINCT FROM 'a421e600259289dd53c2a1b4b29af47c01cf2e4df289c3643ce10937bf6a466e'
           OR public.paid_basic_2047_first_feature_source_unused(p_request,proof->>'sourceOperationKey') IS NOT TRUE
        THEN RETURN NULL; END IF;
        SELECT checkpoint.result_json INTO STRICT source
        FROM public.maintenance_jobs m
        CROSS JOIN LATERAL jsonb_array_elements(m.payload->'inputs') original(value)
        JOIN public.analysis_v2_ai_result_checkpoints checkpoint
          ON (checkpoint.request_id,checkpoint.job_key,checkpoint.operation_key,checkpoint.attempt,checkpoint.stage,checkpoint.source)
            =(p_request,job,original.value->>'operationKey',1,'genderTriage','generated')
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)
            =(checkpoint.request_id,checkpoint.job_key,checkpoint.operation_key,checkpoint.attempt)
        JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)
            =(p_request::text,saved.order_id::text,checkpoint.operation_key,1)
        WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
          encode(sha256(convert_to('paid-basic-2047-first-triage:v1'||chr(10)||p_request::text,'UTF8')),'hex'))
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
          AND (original.value->>'candidateId',original.value->>'operationKey')=(p_candidate_id,proof->>'triageOperationKey')
          AND public.paid_basic_2047_first_triage_source(p_request,original.value->>'sourceOperationKey')
          AND encode(sha256(convert_to(checkpoint.operation_key,'UTF8')),'hex')=
             '28f62115ce2373d2d9f836c08071c4cc17cf36cf48648bd7573ca6f45648a28f'
          AND checkpoint.result_hash=proof->>'triageBodyHash'
          AND checkpoint.prompt_version='paid-basic-2047-gender-triage-replay-v1'
          AND public.analysis_v2_valid_ai_result_envelope(checkpoint.result_json,checkpoint.result_canonical_json,checkpoint.result_hash)
          AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
          AND b.actual_cost_usd IS NOT NULL AND saved.profile->>'postsCount'='0';
        IF jsonb_array_length(source->'accounts') IS DISTINCT FROM 1 THEN RETURN NULL; END IF;
        source_account:=source->'accounts'->0;
        IF source_account->>'accountId' IS DISTINCT FROM proof->>'triageAccountId'
           OR coalesce(source_account->>'status','') NOT IN ('ok','uncertain') THEN RETURN NULL; END IF;
        IF source_account->>'status'='uncertain' THEN
            assessment:='{"inferredGender":"unknown","confidence":"low","ownerConsistency":"not_visible","evidenceSelectionIds":[]}'::jsonb;
            source_account:=jsonb_set(source_account,'{accountContext}','"uncertain"'::jsonb);
        ELSE
            IF jsonb_typeof(source_account->'assessment') IS DISTINCT FROM 'object'
               OR source_account->>'accountContext' IS NULL THEN RETURN NULL; END IF;
            assessment:=source_account->'assessment';
        END IF;
        -- Mirror the existing one-image model projection, retaining no new claim
        -- about the signed decision from an inadmissible model output.
        IF (assessment->>'inferredGender',assessment->>'confidence',assessment->>'ownerConsistency')
             =('male','high','same_person') THEN RETURN NULL; END IF;
        projected_key:='batch-media:'||right(proof->>'triageAccountId',16)||':1';
        IF (assessment->'evidenceSelectionIds') IS DISTINCT FROM '[]'::jsonb
            AND (assessment->'evidenceSelectionIds') IS DISTINCT FROM jsonb_build_array(projected_key) THEN RETURN NULL; END IF;
        assessment:=jsonb_set(assessment,'{evidenceSelectionIds}',
            CASE WHEN assessment->'evidenceSelectionIds'='[]'::jsonb THEN '[]'::jsonb ELSE jsonb_build_array(profile_key) END);
        triage:=jsonb_build_object('assessment',assessment,'routingDecision','route_to_feature_analysis',
            'routingReason','conserve_female_recall','analyzedSelectionIds',jsonb_build_array(profile_key),
            'v29AccountContext',source_account->>'accountContext');
        revisions:=jsonb_build_array(jsonb_build_object('candidateId',p_candidate_id,'stage','triage',
            'contentSha256',proof->>'avatarArchiveSha','artifactKeys',jsonb_build_array(
              encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||chr(10)||profile_key,'UTF8')),'hex'))));
        triage_source:='checkpoint';
    ELSE
        feature_source_id:=proof->>'sourceOperationKey';
        IF encode(sha256(convert_to(feature_source_id,'UTF8')),'hex') IS DISTINCT FROM
           '86280ba38ab41a8ebcf7347d270b788693a4ddacde861fc83decdc1dceda1312'
           OR encode(sha256(convert_to(proof->>'recoveryOperationKey','UTF8')),'hex') IS DISTINCT FROM
           '63a1f00c626b106da06a2ff373291f23779f375b44643924fb1f0762bcc26a48'
           OR encode(sha256(convert_to(proof->>'triageOperationKey','UTF8')),'hex') IS DISTINCT FROM
           'b42e52bb06e89d2d4e60de77a49bf5216a77056b631eaae4fc77300ad44b9d94'
           OR NOT public.paid_basic_2047_c_rejected_receipt_v1(p_request,saved.order_id,proof->>'triageOperationKey','genderTriage')
           OR NOT public.paid_basic_2047_c_rejected_receipt_v1(p_request,saved.order_id,feature_source_id,'featureAnalysis') THEN RETURN NULL; END IF;
        SELECT s.result_json INTO STRICT source FROM public.analysis_v2_scheduler_operations s
        WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)
           =(p_request,'track:profile-ai:batch:'||saved.batch,proof->>'triageOperationKey','genderTriage','ready')
          AND encode(sha256(convert_to(s.result_json::text,'UTF8')),'hex')='c011be7cac1fb230a7c453c69fa1c26d0a30d8bf4cdc70d94271749cc8157458'
          AND EXISTS (SELECT FROM public.analysis_v2_scheduler_operations prior WHERE
             (prior.request_id,prior.job_key,prior.operation_key,prior.stage,prior.status)=
             (p_request,s.job_key,feature_source_id,'featureAnalysis','terminal_unavailable') AND prior.result_json IS NULL);
        IF jsonb_array_length(source->'results') IS DISTINCT FROM 1 THEN RETURN NULL; END IF;
        source_account:=source->'results'->0;
        triage:=source_account->'result';
        IF (source_account->>'accountId',source_account->>'source',triage->>'routingDecision')
            IS DISTINCT FROM (proof->>'triageAccountId','safe_fallback','route_to_feature_analysis')
           OR NOT (triage->'analyzedSelectionIds' ? profile_key) THEN RETURN NULL; END IF;
        SELECT jsonb_agg(v ORDER BY v->>'stage') INTO revisions
        FROM jsonb_array_elements(saved.batches->saved.batch->'revisions') v
        WHERE v->>'candidateId'=p_candidate_id AND v->>'stage' IN ('triage','feature_remainder')
          AND v->>'contentSha256'~'^[a-f0-9]{64}$';
        IF jsonb_array_length(revisions) IS DISTINCT FROM 2 THEN RETURN NULL; END IF;
        triage_source:='safe_fallback';
    END IF;
    RETURN jsonb_build_object('orderId',saved.order_id,'candidateId',p_candidate_id,'firstFeatureReplay',true,
       'sourceOperationKey',proof->>'sourceOperationKey','recoveryOperationKey',proof->>'recoveryOperationKey',
       'triageAccountId',proof->>'triageAccountId','triageOperationKey',proof->>'triageOperationKey',
       'triageSource',triage_source,'triage',triage,'profile',saved.profile,'revisions',revisions);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RETURN NULL;
END;
$$;

CREATE FUNCTION public.resume_paid_basic_2047_followup_features(p_request uuid,p_proof jsonb,p_previous_task_sha text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE; previous public.analysis_pipeline_jobs%ROWTYPE; item jsonb;
    source jsonb; payload jsonb; seal text; source_attempt smallint; source_sha text; role text;
    job constant text:='track:approved-feature-recovery:2047';
    alias_version constant jsonb:='"paid-basic-2047-feature-replay-v1"';
BEGIN
    IF p_request IS NULL OR coalesce(p_previous_task_sha,'')!~'^[a-f0-9]{64}$'
       OR jsonb_typeof(p_proof) IS DISTINCT FROM 'array' OR jsonb_array_length(p_proof)<>2
       OR (SELECT count(DISTINCT a->>'candidateId') FROM jsonb_array_elements(p_proof) a)<>2
       OR (SELECT count(DISTINCT a->>'recoveryOperationKey') FROM jsonb_array_elements(p_proof) a)<>2
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.idempotency_key)=(p_request,o.user_id,'earlybird:'||o.id::text||'.r1')
    WHERE (o.result_request_id,o.paid_at,o.plan_id,o.actual_amount_krw,o.expected_amount_krw,o.status,f.status,r.status)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900,'analysis_in_progress','manual_review','failed')
      AND r.error_message='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-2047-followup-features:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN RETURN 'already_resumed'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key<>job
          AND (j.status='processing' OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays v WHERE v.request_id=p_request)<>5
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays v
          JOIN public.analysis_v2_ai_result_checkpoints c ON (c.request_id,c.job_key,c.operation_key,c.result_hash,c.result_json)
             =(v.request_id,job,v.recovery_operation_key,v.result_hash,v.result_json)
          JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)=(c.request_id,c.job_key,c.operation_key,1)
          JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)
             =(a.request_id::text,v.order_id::text,a.operation_key,a.attempt)
          WHERE (v.request_id,v.order_id)=(p_request,paid.id)
            AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
            AND b.actual_cost_usd IS NOT NULL)<>5
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO previous FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)
        =(p_request,job,'completed','delivered',6,'paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.completion_token IS NOT NULL
      AND j.dispatch_reservation_token IS NOT NULL AND j.attempt_count<7
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_previous_task_sha
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    payload:=jsonb_build_object('version',1,'oldTaskSha',p_previous_task_sha,'inputs',p_proof,
       'priorJobSha',encode(sha256(convert_to(to_jsonb(previous)::text,'UTF8')),'hex'));
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
       VALUES ('rearm',seal,'succeeded',clock_timestamp(),payload,encode(sha256(convert_to(payload::text,'UTF8')),'hex'));
    FOR item IN SELECT value FROM jsonb_array_elements(p_proof) LOOP
        IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR NOT (item ?& ARRAY['candidateId','triageOperationKey','triageAccountId',
          'triageBodyHash','avatarArchiveSha','sourceOperationKey','recoveryOperationKey','sourceIdentity','recoveryIdentity'])
          OR item-ARRAY['candidateId','triageOperationKey','triageAccountId','triageBodyHash','avatarArchiveSha',
            'sourceOperationKey','recoveryOperationKey','sourceIdentity','recoveryIdentity']<>'{}'::jsonb
          OR (item->>'triageAccountId'~'^account:[a-f0-9]{64}$' AND item->>'triageOperationKey'~'^gender-triage:[a-f0-9]{64}$') IS NOT TRUE
          OR public.analysis_v2_valid_ai_result_identity(item->'sourceIdentity') IS NOT TRUE
          OR (item->'sourceIdentity'->>'stage',item->'sourceIdentity'->>'cache_scope') IS DISTINCT FROM ('featureAnalysis','request')
          OR item->'sourceIdentity'->'prompt_version'=alias_version
          OR public.analysis_v2_ai_result_operation_key(item->'sourceIdentity') IS DISTINCT FROM item->>'sourceOperationKey'
          OR item->'recoveryIdentity' IS DISTINCT FROM jsonb_set(item->'sourceIdentity','{prompt_version}',alias_version)
          OR public.analysis_v2_ai_result_operation_key(item->'recoveryIdentity') IS DISTINCT FROM item->>'recoveryOperationKey'
          OR NOT public.paid_basic_2047_first_feature_source_unused(p_request,item->>'recoveryOperationKey')
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_IDENTITY_DRIFT'; END IF;
        source:=public.paid_basic_2047_followup_feature_source_v1(p_request,item->>'candidateId');
        IF source IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_EVIDENCE_DRIFT'; END IF;
        role:=source->>'triageSource';
        IF role='checkpoint' THEN
            IF (item->>'triageBodyHash'~'^[a-f0-9]{64}$' AND item->>'avatarArchiveSha'~'^[a-f0-9]{64}$') IS NOT TRUE
               OR NOT public.paid_basic_2047_first_feature_source_unused(p_request,item->>'sourceOperationKey')
            THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_FIRST_FEATURE_DRIFT'; END IF;
            source_attempt:=NULL;
            source_sha:=NULL;
        ELSE
            IF item->'triageBodyHash' IS DISTINCT FROM 'null'::jsonb OR item->'avatarArchiveSha' IS DISTINCT FROM 'null'::jsonb
            THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_ARCHIVE_FIELD_DRIFT'; END IF;
            source_attempt:=1;
            source_sha:='8eff081555d86c533d144263a401351e67f4f9dae783f2406e1c169e5d61bfa9';
        END IF;
        INSERT INTO public.paid_basic_2047_feature_replays(request_id,order_id,candidate_id,source_request_id,
            source_operation_key,source_attempt,source_receipt_sha256,recovery_identity,
            triage_request_id,triage_operation_key,triage_account_id,retry_started_at)
        VALUES (p_request,paid.id,item->>'candidateId',p_request,item->>'sourceOperationKey',source_attempt,source_sha,
           item->'recoveryIdentity',p_request,item->>'triageOperationKey',item->>'triageAccountId',clock_timestamp());
    END LOOP;
    IF (SELECT count(*) FROM public.paid_basic_2047_feature_replays v WHERE v.request_id=p_request)<>7
       OR NOT public.paid_basic_2047_feature_review_unchanged(p_request)
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_REVIEW_DRIFT'; END IF;
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
         completion_token=NULL,completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (request_id,job_key)=(p_request,job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,job,previous.dispatch_generation,
        previous.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=7 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

CREATE FUNCTION public.paid_basic_2047_followup_registered_v1(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT count(*)=2 AND count(DISTINCT p.candidate_id)=2
    FROM public.paid_basic_2047_feature_replays p
    CROSS JOIN LATERAL (SELECT public.paid_basic_2047_followup_feature_source_v1(p.request_id,p.candidate_id) AS source) exact
    WHERE p.request_id=p_request
      AND (exact.source->>'orderId',exact.source->>'recoveryOperationKey',exact.source->>'sourceOperationKey')=
          (p.order_id::text,p.recovery_operation_key,p.source_operation_key)
      AND (exact.source->>'triageOperationKey',exact.source->>'triageAccountId')=(p.triage_operation_key,p.triage_account_id)
      AND CASE exact.source->>'triageSource'
          WHEN 'checkpoint' THEN p.source_attempt IS NULL AND p.source_receipt_sha256 IS NULL
          WHEN 'safe_fallback' THEN p.source_attempt=1 AND p.source_receipt_sha256=
            '8eff081555d86c533d144263a401351e67f4f9dae783f2406e1c169e5d61bfa9'
          ELSE false END;
$$;

CREATE FUNCTION public.load_paid_basic_2047_followup_feature_inputs(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT jsonb_agg(exact.source-'triageSource' ORDER BY p.candidate_id)
    FROM public.paid_basic_2047_feature_replays p
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.dispatch_generation)
        =(p.request_id,p_job_key,p_input_hash,7)
    CROSS JOIN LATERAL (SELECT public.paid_basic_2047_followup_feature_source_v1(p.request_id,p.candidate_id) AS source) exact
    WHERE p.request_id=p_request_id AND exact.source IS NOT NULL
      AND exact.source->>'recoveryOperationKey'=p.recovery_operation_key
      AND public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token)
    HAVING count(*)=2;
$$;

CREATE FUNCTION public.list_unsent_paid_basic_2047_followup_features(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text,p_operations text[]
) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT coalesce(array_agg(row->>'recoveryOperationKey' ORDER BY row->>'candidateId'),ARRAY[]::text[])
    FROM jsonb_array_elements(public.load_paid_basic_2047_followup_feature_inputs(
        p_request_id,p_job_key,p_claim_token,p_input_hash)) row
    WHERE cardinality(p_operations) BETWEEN 1 AND 2 AND (row->>'recoveryOperationKey')=ANY(p_operations)
       AND public.paid_basic_2047_first_feature_source_unused(p_request_id,row->>'recoveryOperationKey');
$$;

CREATE FUNCTION public.assert_paid_basic_2047_followup_feature_reservation(
    p_request uuid,p_operation text,p_attempt integer,p_job text,p_token uuid,p_order text
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM public.paid_basic_2047_feature_replays p
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.dispatch_generation)
          =(p.request_id,'track:approved-feature-recovery:2047',7)
        CROSS JOIN LATERAL (SELECT public.paid_basic_2047_followup_feature_source_v1(p.request_id,p.candidate_id) AS source) exact
        WHERE (p.request_id,p.recovery_operation_key)=(p_request,p_operation) AND p_attempt=1
          AND exact.source->>'recoveryOperationKey'=p_operation
          AND (p_job,p_token) IS NOT DISTINCT FROM (CASE WHEN p_order IS NULL THEN j.job_key END,
                CASE WHEN p_order IS NULL THEN j.lease_token END)
          AND (p_order IS NULL OR p_order=p.order_id::text)
          AND public.paid_basic_2047_feature_replay_open(j.request_id,j.job_key,j.lease_token)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE (a.request_id,a.operation_key)=(p_request,p_operation))
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE (c.request_id,c.operation_key)=(p_request,p_operation))
          AND (p_order IS NULL OR public.paid_basic_2047_first_feature_source_unused(p_request,p_operation))
    ) THEN RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_RESERVATION_DENIED'; END IF;
END;
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_basic_2047_feature_review_unchanged(uuid)',
         $old$WHERE p.request_id=p_request_id AND p.source_attempt IS NOT NULL AND b.version>=4$old$,
         $new$WHERE p.request_id=p_request_id AND p.source_attempt IS NOT NULL
            AND encode(sha256(convert_to(p.candidate_id,'UTF8')),'hex')<>
                '640b49460c0c95bac19732d2418546b8ef1786d297d27302a64dd4853dd31af7' AND b.version>=4$new$),
        ('public.paid_basic_2047_feature_replay_open(uuid,text,uuid)',
         $old$AND j.dispatch_generation<>7$old$,
         $new$AND (j.dispatch_generation<>7 OR public.paid_basic_2047_followup_registered_v1(j.request_id))$new$),
        ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
         $old$RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_NOT_ACTIVATED';$old$,
         $new$PERFORM public.assert_paid_basic_2047_followup_feature_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token,p_order_id);
        RETURN;$new$),
        ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)',
         $old$SELECT CASE WHEN j.dispatch_generation=6 THEN$old$,
         $new$SELECT CASE WHEN j.dispatch_generation=7 THEN
              (SELECT m.terminal_at FROM public.maintenance_jobs m
                 WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
                   encode(sha256(convert_to('paid-basic-2047-followup-features:v1'||chr(10)||j.request_id::text,'UTF8')),'hex')))
              WHEN j.dispatch_generation=6 THEN$new$),
        ('public.reap_stale_paid_basic_2047_feature_replays(uuid)',
         $old$SELECT CASE WHEN j.dispatch_generation=6 THEN$old$,
         $new$SELECT CASE WHEN j.dispatch_generation=7 THEN
              (SELECT m.terminal_at FROM public.maintenance_jobs m
                 WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
                   encode(sha256(convert_to('paid-basic-2047-followup-features:v1'||chr(10)||j.request_id::text,'UTF8')),'hex')))
              WHEN j.dispatch_generation=6 THEN$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_2047_c_rejected_receipt_v1(uuid,uuid,text,text),
    public.paid_basic_2047_followup_feature_source_v1(uuid,text),
    public.paid_basic_2047_followup_registered_v1(uuid),
    public.resume_paid_basic_2047_followup_features(uuid,jsonb,text),
    public.assert_paid_basic_2047_followup_feature_reservation(uuid,text,int,text,uuid,text),
    public.load_paid_basic_2047_followup_feature_inputs(uuid,text,uuid,text),
    public.list_unsent_paid_basic_2047_followup_features(uuid,text,uuid,text,text[])
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_2047_followup_feature_inputs(uuid,text,uuid,text),
    public.list_unsent_paid_basic_2047_followup_features(uuid,text,uuid,text,text[]) TO service_role;
COMMIT;
