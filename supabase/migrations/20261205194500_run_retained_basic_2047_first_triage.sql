BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_basic_2047_first_triage_source(p_request uuid,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH paid AS (
        SELECT paid.id,paid.user_id FROM public.earlybird_orders paid
        WHERE (paid.result_request_id,paid.paid_at,paid.plan_id)=(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic')
    ), lineage AS (
        SELECT r.id FROM paid JOIN public.analysis_requests r ON r.user_id=paid.user_id
        WHERE r.idempotency_key='earlybird:'||paid.id::text
           OR r.idempotency_key~('^earlybird:'||paid.id::text||'[.]r[0-9]+$')
    )
    SELECT encode(sha256(convert_to(p_operation,'UTF8')),'hex')=
      '7444033c306d7ac667deb3a26591991682ee6b1d64b304f0a56c79c3441b617e'
      AND (SELECT count(*) FROM lineage l
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.operation_key,a.stage)=(l.id,p_operation,'genderTriage')
        JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt)=
            (l.id::text,a.operation_key,a.attempt) AND b.order_id=(SELECT id::text FROM paid)
        JOIN public.analysis_v2_scheduler_operations s ON (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=
            (l.id,a.job_key,a.operation_key,a.stage,'terminal_unavailable')
        WHERE (a.attempt,a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=
          (1,'success','STOP',true,'settled',false) AND b.actual_cost_usd IS NOT NULL AND s.result_json IS NULL
          AND encode(sha256(convert_to(jsonb_build_array(to_jsonb(a)-ARRAY['created_at','updated_at','terminalized_at'],
              to_jsonb(b)-ARRAY['created_at','updated_at','settled_at','reserved_at','finalized_at'])::text,'UTF8')),'hex')=
             'da4b72a61fc9ea225dff8ff839ff0fa80e26d016c8315e1a2dba7ab7ea845c61')=1
      AND (SELECT count(*) FROM lineage l JOIN public.analysis_v2_ai_attempts a
             ON (a.request_id,a.operation_key)=(l.id,p_operation))=1
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.operation_key=p_operation
             AND (b.run_id IN (SELECT id::text FROM lineage) OR b.order_id IN (SELECT id::text FROM paid)))=1
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_ai_result_checkpoints c
          ON (c.request_id,c.operation_key)=(l.id,p_operation))
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_scheduler_operations s
          ON (s.request_id,s.operation_key)=(l.id,p_operation) WHERE s.result_json IS NOT NULL)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_global_result_cache g WHERE ('gender-triage:'||g.cache_key)=p_operation)
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_ai_scoring_stage_checkpoints s
          ON s.request_id=l.id AND s.stage_kind='profile_ai_batch'
        CROSS JOIN LATERAL jsonb_array_elements(s.payload->'outcomes') item
        WHERE item->>'genderOperationKey'=p_operation AND jsonb_typeof(item->'triage')='object');
$$;

CREATE FUNCTION public.paid_basic_2047_first_triage_scope(p_request uuid)
RETURNS TABLE(order_id uuid,candidate_id text,source_operation_key text,operation_key text,profile jsonb,started_at timestamptz)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT paid.id,c.candidate_id::text,input.value->>'sourceOperationKey',input.value->>'operationKey',pm.profile_snapshot,proof.terminal_at
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id,r.idempotency_key)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1')
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)=(r.id,1,4)
    JOIN public.paid_basic_profile_2047_recoveries h ON (h.request_id,h.order_id)=(r.id,paid.id)
    JOIN public.maintenance_jobs proof ON (proof.kind,proof.target_key_hash,proof.state)=('rearm',
        encode(sha256(convert_to('paid-basic-2047-first-triage:v1'||chr(10)||r.id::text,'UTF8')),'hex'),'succeeded')
    CROSS JOIN LATERAL jsonb_array_elements(proof.payload->'inputs') input(value)
    JOIN public.analysis_v2_candidate_feature_rows c ON (c.request_id,c.candidate_id)
        =(r.id,input.value->>'candidateId')
    JOIN public.analysis_order_audit_candidates original ON (original.request_id,original.candidate_id,original.version)
        =(r.id,c.candidate_id,4)
    JOIN public.analysis_order_audit_candidates latest ON (latest.request_id,latest.candidate_id,latest.version)
        =(r.id,c.candidate_id,(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=r.id))
    JOIN public.analysis_v2_profile_fetch_outcomes pm ON (pm.request_id,pm.job_key,pm.username,pm.status)
         =(r.id,'track:profiles:batch:'||c.batch,c.instagram_id,'success')
    WHERE (paid.result_request_id,paid.paid_at,paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.status)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900,'analysis_in_progress')
      AND f.status='manual_review' AND r.status IN ('failed','processing') AND NOT r.public_display_name_triage
      AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND public.paid_basic_2047_feature_review_unchanged(r.id)
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
        AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
      AND proof.content_hash=encode(sha256(convert_to(proof.payload::text,'UTF8')),'hex')
      AND encode(sha256(convert_to(c.candidate_id,'UTF8')),'hex')='32532d994f39d05b471860996f91f776ec602bf0d4ab535997d3f5f182f35207'
      AND encode(sha256(convert_to(input.value->>'operationKey','UTF8')),'hex')='28f62115ce2373d2d9f836c08071c4cc17cf36cf48648bd7573ca6f45648a28f'
      AND public.paid_basic_2047_first_triage_source(r.id,input.value->>'sourceOperationKey')
      AND review.decisions->>c.candidate_id='female' AND c.terminal_classification='unavailable'
      AND c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL
      AND (to_jsonb(original)-ARRAY['version','created_at'])=(to_jsonb(latest)-ARRAY['version','created_at'])
      AND (pm.profile_snapshot->>'isPrivate',pm.profile_snapshot->>'postsCount')=('false','0')
      AND jsonb_array_length(coalesce(pm.profile_snapshot->'latestPosts','[]'::jsonb))=0
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(h.batches->c.batch->'revisions') v WHERE v->>'candidateId'=c.candidate_id);
$$;

-- A missing grouped response alone does not authorize a new operation. Check
-- every attempt, checkpoint, scheduler envelope and financial row for the exact key.
CREATE FUNCTION public.paid_basic_2047_first_triage_prior_unused(p_request uuid,p_key text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH scope AS (
        SELECT paid.id,paid.user_id FROM public.earlybird_orders paid
        WHERE (paid.result_request_id,paid.paid_at,paid.plan_id)=(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic')
    ), lineage AS (
        SELECT r.id FROM scope paid JOIN public.analysis_requests r ON r.user_id=paid.user_id
        WHERE r.idempotency_key='earlybird:'||paid.id::text
           OR r.idempotency_key~('^earlybird:'||paid.id::text||'[.]r[0-9]+$')
    )
    SELECT EXISTS (SELECT FROM scope) AND p_key~'^gender-triage:[a-f0-9]{64}$'
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_ai_attempts a
          ON (a.request_id,a.operation_key)=(l.id,p_key))
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_ai_result_checkpoints c
          ON (c.request_id,c.operation_key)=(l.id,p_key))
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_v2_scheduler_operations s
          ON (s.request_id,s.operation_key)=(l.id,p_key))
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
          WHERE b.operation_key=p_key AND (b.run_id IN (SELECT id::text FROM lineage)
            OR b.order_id IN (SELECT id::text FROM scope)));
$$;

CREATE FUNCTION public.resume_paid_basic_2047_first_triage(p_request uuid,p_proof jsonb,p_previous_task_sha text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='Asia/Seoul' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE; job public.analysis_pipeline_jobs%ROWTYPE;
    payload jsonb; seal text;
    v_job_key constant text:='track:approved-feature-recovery:2047';
BEGIN
    IF p_request IS NULL OR coalesce(p_previous_task_sha,'')!~'^[a-f0-9]{64}$'
       OR jsonb_typeof(p_proof) IS DISTINCT FROM 'array' OR jsonb_array_length(p_proof)<>1
       OR EXISTS (SELECT FROM jsonb_array_elements(p_proof) p WHERE
          jsonb_typeof(p) IS DISTINCT FROM 'object' OR NOT (p ?& ARRAY['candidateId','sourceOperationKey','operationKey'])
          OR p-ARRAY['candidateId','sourceOperationKey','operationKey']<>'{}'::jsonb
          OR (p->>'candidateId'~'^candidate:[a-f0-9]{40}$' AND p->>'sourceOperationKey'~'^gender-triage:[a-f0-9]{64}$'
             AND p->>'operationKey'~'^gender-triage:[a-f0-9]{64}$') IS NOT TRUE)
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.idempotency_key)=(p_request,o.user_id,'earlybird:'||o.id::text||'.r1')
    WHERE (o.result_request_id,o.paid_at,o.plan_id,o.actual_amount_krw,o.status,f.status,r.status)
        =(p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,'analysis_in_progress','manual_review','failed')
      AND r.error_message='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM jsonb_array_elements(p_proof) input WHERE
          public.paid_basic_2047_first_triage_prior_unused(p_request,input->>'operationKey') IS NOT TRUE)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs a WHERE a.request_id=p_request AND a.job_key<>v_job_key
          AND (a.status='processing' OR a.lease_token IS NOT NULL OR a.lease_expires_at IS NOT NULL))
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays v
         JOIN public.analysis_v2_ai_result_checkpoints c ON (c.request_id,c.job_key,c.operation_key,c.result_hash,c.result_json)
             =(v.request_id,v_job_key,v.recovery_operation_key,v.result_hash,v.result_json)
         JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)
             =(c.request_id,c.job_key,c.operation_key,1)
         JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)
             =(a.request_id::text,v.order_id::text,a.operation_key,a.attempt)
         WHERE (v.request_id,v.order_id)=(p_request,paid.id)
           AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
           AND b.actual_cost_usd IS NOT NULL)<>5
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO job FROM public.analysis_pipeline_jobs j WHERE
      (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)
      =(p_request,v_job_key,'completed','delivered',5,'paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.completion_token IS NOT NULL
      AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_previous_task_sha
      FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-2047-first-triage:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN RETURN 'already_resumed'; END IF;
    payload:=jsonb_build_object('version',1,'inputs',p_proof,'oldTaskSha',p_previous_task_sha,
       'priorJobSha',encode(sha256(convert_to(to_jsonb(job)::text,'UTF8')),'hex'));
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal,'succeeded',clock_timestamp(),payload,encode(sha256(convert_to(payload::text,'UTF8')),'hex'));
    IF (SELECT count(*) FROM public.paid_basic_2047_first_triage_scope(p_request))<>1
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_TRIAGE_EVIDENCE_DRIFT'; END IF;
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (request_id,job_key)=(p_request,v_job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,v_job_key,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=6 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_TRIAGE_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

CREATE FUNCTION public.load_paid_basic_2047_first_triage_inputs(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT jsonb_agg(jsonb_build_object('orderId',s.order_id,'candidateId',s.candidate_id,
        'sourceOperationKey',s.source_operation_key,'recoveryOperationKey',s.operation_key,
        'profile',s.profile,'avatarSha','7e97f7d95bc40f062e21eb70fb8f0648da302c400207339ef00cd50aea533719'))
    FROM public.paid_basic_2047_first_triage_scope(p_request_id) s
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.dispatch_generation)
        =(p_request_id,p_job_key,p_input_hash,6)
    WHERE public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token)
    HAVING count(*)=1;
$$;

CREATE FUNCTION public.list_unsent_paid_basic_2047_first_triage(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text,p_operations text[]
) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT coalesce(array_agg(s.operation_key ORDER BY s.candidate_id),ARRAY[]::text[])
    FROM public.paid_basic_2047_first_triage_scope(p_request_id) s
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.dispatch_generation)
        =(p_request_id,p_job_key,p_input_hash,6)
    WHERE s.operation_key=ANY(p_operations) AND cardinality(p_operations)=1
      AND public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token)
      AND public.paid_basic_2047_first_triage_prior_unused(p_request_id,s.operation_key);
$$;

CREATE FUNCTION public.assert_paid_basic_2047_first_triage_reservation(
    p_request uuid,p_operation text,p_attempt integer,p_job text,p_token uuid,p_order text
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM public.paid_basic_2047_first_triage_scope(p_request) s
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.dispatch_generation)
            =(p_request,'track:approved-feature-recovery:2047',6)
        WHERE s.operation_key=p_operation AND p_attempt=1
          AND (p_job,p_token) IS NOT DISTINCT FROM (CASE WHEN p_order IS NULL THEN j.job_key END,
               CASE WHEN p_order IS NULL THEN j.lease_token END)
          AND (p_order IS NULL OR p_order=s.order_id::text)
          AND public.paid_basic_2047_feature_replay_open(j.request_id,j.job_key,j.lease_token)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
             WHERE (a.request_id,a.operation_key)=(p_request,p_operation))
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
             WHERE (c.request_id,c.operation_key)=(p_request,p_operation))
          AND (p_order IS NULL OR public.paid_basic_2047_first_triage_prior_unused(p_request,p_operation))
    ) THEN RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_TRIAGE_RESERVATION_DENIED'; END IF;
END;
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_basic_2047_feature_replay_open(uuid,text,uuid)',
         'AND public.paid_basic_2047_feature_review_unchanged(r.id)',
         $new$AND public.paid_basic_2047_feature_review_unchanged(r.id)
          AND j.dispatch_generation<>7
          AND (j.dispatch_generation<>6 OR (SELECT count(*) FROM public.paid_basic_2047_first_triage_scope(r.id))=1)$new$),
        ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
         $old$    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
           (j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',5)$old$,
         $new$    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
       (j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',7)
       AND (p_job_key=j.job_key OR j.status IN ('pending','processing'))) THEN
        RAISE EXCEPTION 'PAID_BASIC_2047_FOLLOWUP_NOT_ACTIVATED';
    END IF;
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
       (j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',6)
       AND (p_job_key=j.job_key OR j.status IN ('pending','processing'))) THEN
        PERFORM public.assert_paid_basic_2047_first_triage_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token,p_order_id);
        RETURN;
    END IF;
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
           (j.request_id,j.job_key,j.dispatch_generation)=(p_request_id,'track:approved-feature-recovery:2047',5)$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.recovery_operation_key)=(v_run_id::UUID,v_operation_key)) THEN$old$,
         $new$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.recovery_operation_key)=(v_run_id::UUID,v_operation_key))
           OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
                (j.request_id,j.job_key)=(v_run_id::uuid,'track:approved-feature-recovery:2047') AND j.dispatch_generation IN (6,7)
                AND j.status IN ('pending','processing')) THEN$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
        WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key)) THEN$old$,
         $new$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
        WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
            (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:2047') AND j.dispatch_generation IN (6,7)
            AND (p_job_key=j.job_key OR j.status IN ('pending','processing'))) THEN$new$),
        ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)',
         $old$coalesce((SELECT min(p.retry_started_at) FROM public.paid_basic_2047_feature_replays p
              WHERE p.request_id=j.request_id AND (p.source_attempt IS NULL)=(j.dispatch_generation=5)),j.created_at)$old$,
         $new$coalesce((SELECT CASE WHEN j.dispatch_generation=6 THEN
              (SELECT min(s.started_at) FROM public.paid_basic_2047_first_triage_scope(j.request_id) s)
              ELSE (SELECT min(p.retry_started_at) FROM public.paid_basic_2047_feature_replays p
                WHERE p.request_id=j.request_id AND (p.source_attempt IS NULL)=(j.dispatch_generation=5))
              END),j.created_at)$new$),
        ('public.reap_stale_paid_basic_2047_feature_replays(uuid)',
         $old$coalesce((SELECT min(p.retry_started_at) FROM public.paid_basic_2047_feature_replays p
              WHERE p.request_id=j.request_id AND (p.source_attempt IS NULL)=(j.dispatch_generation=5)),j.created_at)$old$,
         $new$coalesce((SELECT CASE WHEN j.dispatch_generation=6 THEN
              (SELECT min(s.started_at) FROM public.paid_basic_2047_first_triage_scope(j.request_id) s)
              ELSE (SELECT min(p.retry_started_at) FROM public.paid_basic_2047_feature_replays p
                WHERE p.request_id=j.request_id AND (p.source_attempt IS NULL)=(j.dispatch_generation=5))
              END),j.created_at)$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_FIRST_TRIAGE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_2047_first_triage_source(uuid,text),
    public.paid_basic_2047_first_triage_scope(uuid),
    public.paid_basic_2047_first_triage_prior_unused(uuid,text),
    public.resume_paid_basic_2047_first_triage(uuid,jsonb,text),
    public.load_paid_basic_2047_first_triage_inputs(uuid,text,uuid,text),
    public.list_unsent_paid_basic_2047_first_triage(uuid,text,uuid,text,text[]),
    public.assert_paid_basic_2047_first_triage_reservation(uuid,text,int,text,uuid,text)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_2047_first_triage_inputs(uuid,text,uuid,text),
    public.list_unsent_paid_basic_2047_first_triage(uuid,text,uuid,text,text[]) TO service_role;
COMMIT;
