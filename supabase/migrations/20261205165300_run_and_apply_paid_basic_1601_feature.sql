BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

ALTER TABLE public.paid_basic_1601_feature_replay_approval
    ADD COLUMN evidence jsonb,
    ADD COLUMN media_context jsonb,
    ADD COLUMN is_business_account boolean,
    ADD CHECK (((evidence IS NULL AND media_context IS NULL AND is_business_account IS NULL)
            OR (jsonb_typeof(evidence)='object' AND jsonb_typeof(media_context)='object' AND is_business_account IS NOT NULL)) IS TRUE);

CREATE FUNCTION public.start_paid_basic_1601_feature_replay(p_request_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    v_job_key constant text := 'track:approved-feature-recovery:1601';
    fingerprint text;
    capacity integer;
BEGIN
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p WHERE p.singleton FOR UPDATE NOWAIT;
    IF capacity IS NULL OR capacity<=0 THEN RETURN 'waiting'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,o.result_request_id)
    WHERE o.result_request_id=p_request_id AND o.paid_at>=timestamptz '2026-12-05 16:01:10+09'
      AND o.paid_at<timestamptz '2026-12-05 16:01:11+09'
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
       OR (SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=p_request_id) IS DISTINCT FROM 2
       OR NOT EXISTS (SELECT FROM public.paid_basic_1601_feature_replay_approval v WHERE (v.request_id,v.order_id)=(p_request_id,paid.id))
       OR EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries e WHERE e.order_id=paid.id)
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

    SELECT encode(sha256(convert_to('paid-basic-1601-feature-replay-v1'||chr(10)||
        v.recovery_operation_key,'UTF8')),'hex') INTO fingerprint
    FROM public.paid_basic_1601_feature_replay_approval v WHERE v.request_id=p_request_id;
    INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,track,kind,input_hash)
    VALUES(p_request_id,v_job_key,'relationship_ai','approved_feature_recovery',fingerprint);
    UPDATE public.analysis_requests r SET status='processing',background_processing=true
        WHERE r.id=p_request_id;
    RETURN 'started';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

-- Finishing auxiliary work may refresh the audit for its additional cost.
-- Preserve the signed review only when every candidate row has stayed identical.
CREATE FUNCTION public.paid_basic_1601_feature_review_unchanged(p_request_id uuid,p_bundle_version integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH current_bundle AS (
        SELECT max(b.version) AS version FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_request_id
    )
    SELECT p_bundle_version=2 AND EXISTS (
        SELECT FROM public.paid_basic_1601_feature_replay_approval r
        JOIN public.analysis_v2_paid_gender_reviews v ON (v.request_id,v.revision,v.bundle_version)=(r.request_id,1,2)
        WHERE r.request_id=p_request_id AND v.decisions->>r.candidate_id='female'
          AND v.revision=(SELECT max(s.revision) FROM public.analysis_v2_paid_gender_reviews s WHERE s.request_id=v.request_id)
    ) AND EXISTS (
        SELECT FROM current_bundle b WHERE b.version>=2 AND (
            b.version=2 OR (
                SELECT count(*)=107 AND count(*) FILTER (WHERE signed.candidate_id IS NOT NULL AND current_row.candidate_id IS NOT NULL
                  AND (to_jsonb(signed)-ARRAY['version','created_at'])=(to_jsonb(current_row)-ARRAY['version','created_at']))=107
                FROM (SELECT a.* FROM public.analysis_order_audit_candidates a
                      JOIN public.analysis_v2_candidate_feature_rows f USING (request_id,candidate_id)
                      WHERE (a.request_id,a.version)=(p_request_id,2)) signed
                FULL JOIN (SELECT a.* FROM public.analysis_order_audit_candidates a
                           JOIN public.analysis_v2_candidate_feature_rows f USING (request_id,candidate_id)
                           WHERE (a.request_id,a.version)=(p_request_id,b.version)) current_row USING (candidate_id)
            )
        )
    );
$$;

CREATE FUNCTION public.paid_basic_1601_feature_replay_open(p_request_id uuid,p_job_key text,p_claim_token uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_job_key='track:approved-feature-recovery:1601' AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        JOIN public.paid_basic_1601_feature_replay_approval a ON a.request_id=j.request_id
        JOIN public.analysis_requests r ON (r.id,r.status,r.error_message)=
            (j.request_id,'processing','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
        JOIN public.earlybird_orders o ON (o.id,o.result_request_id,o.user_id)=(a.order_id,r.id,r.user_id)
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id,f.status)=(o.id,r.id,'manual_review')
        WHERE (j.request_id,j.job_key,j.status,j.lease_token)=(p_request_id,p_job_key,'processing',p_claim_token)
          AND (j.claim_workload_role,j.claim_contract_version)=('paid',2) AND j.lease_expires_at>statement_timestamp()
          AND (o.plan_id,o.status)=('basic','analysis_in_progress')
          AND NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries e WHERE e.order_id=o.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id AND
              (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw,0)>0))
          AND (SELECT max(v.revision) FROM public.analysis_v2_paid_gender_reviews v WHERE v.request_id=r.id)=1
          AND public.paid_basic_1601_feature_review_unchanged(r.id,2)
    );
$$;

CREATE FUNCTION public.assert_paid_basic_1601_feature_replay_reservation(
    p_request_id uuid,p_operation_key text,p_attempt integer,p_job_key text DEFAULT NULL,
    p_claim_token uuid DEFAULT NULL,p_order_id text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' SET timezone='UTC' AS $$
DECLARE
    approved public.paid_basic_1601_feature_replay_approval%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
BEGIN
    SELECT r.* INTO approved FROM public.paid_basic_1601_feature_replay_approval r WHERE r.request_id=p_request_id;
    IF NOT FOUND THEN
        IF p_job_key='track:approved-feature-recovery:1601' THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_REPLAY_NOT_APPROVED'; END IF;
        RETURN;
    END IF;
    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:1601');
    IF p_job_key IS DISTINCT FROM 'track:approved-feature-recovery:1601'
      AND p_operation_key IS DISTINCT FROM approved.recovery_operation_key
      AND coalesce(job.status NOT IN ('pending','processing'),true) THEN RETURN; END IF;
    IF p_attempt IS DISTINCT FROM 1 OR p_operation_key IS DISTINCT FROM approved.recovery_operation_key OR approved.evidence IS NOT NULL
       OR NOT coalesce(public.paid_basic_1601_feature_replay_open(p_request_id,job.job_key,job.lease_token),false)
       OR (p_job_key,p_claim_token) IS DISTINCT FROM
           (CASE WHEN p_order_id IS NULL THEN job.job_key END,CASE WHEN p_order_id IS NULL THEN job.lease_token END)
       OR (p_order_id IS NOT NULL AND p_order_id<>approved.order_id::text)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints z
            WHERE z.request_id=p_request_id AND z.operation_key IN (approved.source_operation_key,approved.recovery_operation_key))
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations z
            WHERE (z.request_id,z.operation_key)=(p_request_id,approved.source_operation_key) AND z.result_json IS NOT NULL)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts z
            WHERE (z.request_id,z.operation_key)=(p_request_id,approved.source_operation_key) AND z.attempt<>approved.source_attempt)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations z
            WHERE (z.run_id,z.operation_key)=(p_request_id::text,approved.source_operation_key) AND z.attempt<>approved.source_attempt)
       OR (p_order_id IS NULL AND EXISTS (SELECT FROM public.analysis_v2_ai_attempts z
            WHERE (z.request_id,z.operation_key)=(p_request_id,p_operation_key)))
       OR (p_order_id IS NOT NULL AND EXISTS (SELECT FROM public.vertex_ai_budget_reservations z
            WHERE (z.run_id,z.operation_key)=(p_request_id::text,p_operation_key)))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
            JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=
                (a.request_id::text,a.operation_key,a.attempt,approved.order_id::text)
            WHERE (a.request_id,a.operation_key,a.attempt)=(approved.request_id,approved.source_operation_key,approved.source_attempt)
              AND approved.source_receipt_hash=encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b))::text,'UTF8')),'hex'))
    THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_REPLAY_NOT_APPROVED'; END IF;
END;
$$;

CREATE FUNCTION public.paid_basic_1601_feature_replay_checkpoint(p_request_id uuid)
RETURNS SETOF public.analysis_v2_ai_result_checkpoints LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT c.* FROM public.paid_basic_1601_feature_replay_approval r
    JOIN public.analysis_v2_ai_result_checkpoints c ON (c.request_id,c.operation_key)=(r.request_id,r.recovery_operation_key)
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)=
        (c.request_id,c.job_key,c.operation_key,1)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=
        (a.request_id::text,a.operation_key,a.attempt,r.order_id::text)
    WHERE r.request_id=p_request_id AND (c.job_key,c.stage,c.source,c.attempt)=('track:approved-feature-recovery:1601','featureAnalysis','generated',1)
      AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
      AND b.actual_cost_usd IS NOT NULL AND c.input_hash=r.recovery_identity->>'input_hash'
      AND c.media_snapshot_hash=r.recovery_identity->>'media_snapshot_hash'
      AND public.analysis_v2_result_valid_public_copy(c.result_json->>'oneLineOverview',180);
$$;

CREATE FUNCTION public.load_paid_basic_1601_feature_replay_input(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT jsonb_build_object('orderId',r.order_id,'candidateId',r.candidate_id,'sourceOperationKey',r.source_operation_key,
        'recoveryOperationKey',r.recovery_operation_key,'triageOperationKey',r.triage_operation_key,'triageAccountId',r.triage_account_id,
        'profile',snapshot.profile_snapshot,'triage',triage.value,'archiveSha256',r.archive_sha256,
        'unavailableOutcome',original.value,'checkpoint',checkpoint.result_json,
        'action',CASE
            WHEN r.evidence IS NOT NULL THEN 'done'
            WHEN checkpoint.result_json IS NOT NULL THEN 'restore'
            WHEN EXISTS (SELECT FROM public.analysis_v2_ai_attempts v WHERE (v.request_id,v.operation_key)=(r.request_id,r.recovery_operation_key))
              OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations v WHERE (v.run_id,v.operation_key)=(r.request_id::text,r.recovery_operation_key))
              OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints v WHERE (v.request_id,v.operation_key)=(r.request_id,r.recovery_operation_key))
            THEN 'done' ELSE 'generate' END)
    FROM public.paid_basic_1601_feature_replay_approval r
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(r.request_id,p_job_key,p_input_hash)
    JOIN public.analysis_v2_candidate_feature_rows c ON (c.request_id,c.candidate_id)=(r.request_id,r.candidate_id)
    JOIN public.analysis_v2_scheduler_operations t ON (t.request_id,t.operation_key)=(r.request_id,r.triage_operation_key)
    JOIN LATERAL (SELECT item->'result' AS value FROM jsonb_array_elements(t.result_json->'results') item
        WHERE (item->>'accountId',item->>'source')=(r.triage_account_id,'checkpoint')) triage ON true
    JOIN LATERAL (SELECT item AS value FROM public.analysis_v2_ai_scoring_stage_checkpoints s
        CROSS JOIN LATERAL jsonb_array_elements(s.payload->'outcomes') item
        WHERE (s.request_id,s.stage_kind,s.batch_key)=(r.request_id,'profile_ai_batch',c.batch)
          AND (item->>'candidateId',item->>'status')=(r.candidate_id,'analysis_unavailable')) original ON true
    JOIN LATERAL (SELECT p.profile_snapshot FROM public.analysis_v2_profile_fetch_outcomes p
        WHERE (p.request_id,p.job_key,p.username,p.status)=(r.request_id,'track:profiles:batch:'||c.batch,c.instagram_id,'success')
        ORDER BY p.captured_at DESC LIMIT 1) snapshot ON true
    LEFT JOIN LATERAL public.paid_basic_1601_feature_replay_checkpoint(r.request_id) checkpoint ON true
    WHERE r.request_id=p_request_id AND public.paid_basic_1601_feature_replay_open(p_request_id,p_job_key,p_claim_token);
$$;

CREATE FUNCTION public.seal_paid_basic_1601_feature_replay(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text,
    p_evidence jsonb,p_media_context jsonb,p_business boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE affected integer;
BEGIN
    PERFORM 1 FROM public.analysis_requests r WHERE r.id=p_request_id FOR UPDATE NOWAIT;
    PERFORM 1 FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.input_hash)=(p_request_id,p_job_key,p_input_hash) FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT coalesce(public.paid_basic_1601_feature_replay_open(p_request_id,p_job_key,p_claim_token),false)
       OR jsonb_typeof(p_evidence) IS DISTINCT FROM 'object' OR p_business IS NULL
       OR NOT coalesce(public.analysis_v2_result_valid_media_context(p_media_context),false)
    THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_FENCE_MISMATCH'; END IF;
    UPDATE public.paid_basic_1601_feature_replay_approval r
    SET evidence=p_evidence,media_context=p_media_context,is_business_account=p_business
    FROM public.paid_basic_1601_feature_replay_checkpoint(p_request_id) c,
         public.analysis_v2_media_artifacts m,public.analysis_v2_scheduler_operations t
    WHERE (r.request_id,r.evidence IS NULL)=(p_request_id,true)
      AND (p_evidence->>'scope',p_evidence->>'candidateId',p_evidence->>'sourceOperationKey',p_evidence->>'operationKey',p_evidence->>'triageOperationKey')=
          ('paid-basic-1601-feature-replay-v1',r.candidate_id,r.source_operation_key,r.recovery_operation_key,r.triage_operation_key)
      AND (c.request_id,c.operation_key,c.result_hash,c.result_json)=(r.request_id,r.recovery_operation_key,p_evidence->>'resultHash',p_evidence->'feature'->'features')
      AND (t.request_id,t.operation_key,t.status)=(r.request_id,r.triage_operation_key,'ready')
      AND (SELECT count(*) FROM jsonb_array_elements(t.result_json->'results') item WHERE (item->>'accountId',item->>'source',item->'result')=
            (r.triage_account_id,'checkpoint',p_evidence->'triage'))=1
      AND p_evidence->>'triageResultHash' ~ '^[a-f0-9]{64}$'
      AND jsonb_array_length(p_evidence->'feature'->'analyzedSelectionIds')=4
      AND (p_media_context->'selectionIds',p_media_context->'featureAnalyzedSelectionIds',p_media_context->'triageAnalyzedSelectionIds',p_media_context->>'triageEvidenceBasis')=
          (p_evidence->'feature'->'analyzedSelectionIds',p_evidence->'feature'->'analyzedSelectionIds','[]'::jsonb,'display_name_only')
      AND p_media_context->>'bundleId'='bundle:'||encode(sha256(convert_to('analysis-v2-candidate-bundle-v1'||chr(10)||r.candidate_id,'UTF8')),'hex')
      AND m.artifact_key IN (
          encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||(p_media_context->>'bundleId'),'UTF8')),'hex'),
          (SELECT encode(sha256(convert_to('analysis-v2-media-bundle-key:v2'||chr(10)||'["'||(p_media_context->>'bundleId')||'",['||
               string_agg('"'||encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||chr(10)||id,'UTF8')),'hex')||'"',',' ORDER BY n)||
               ']]','UTF8')),'hex')
           FROM jsonb_array_elements_text(p_media_context->'selectionIds') WITH ORDINALITY AS selected(id,n))
      )
      AND (m.request_id,m.artifact_key,m.artifact_kind,m.content_sha256)=
          (r.request_id,p_evidence->>'bundleArtifactKey','media_bundle',r.archive_sha256)
      AND (m.registration_job_key=p_job_key OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
           WHERE (a.request_id,a.operation_key,a.attempt,a.job_key)=(r.request_id,r.source_operation_key,r.source_attempt,m.registration_job_key)))
      AND m.deleted_at IS NULL AND m.expires_at>statement_timestamp();
    GET DIAGNOSTICS affected=ROW_COUNT;
    IF affected=1 THEN RETURN true; END IF;
    RETURN EXISTS (SELECT FROM public.paid_basic_1601_feature_replay_approval r
        WHERE r.request_id=p_request_id AND (r.evidence,r.media_context,r.is_business_account)=(p_evidence,p_media_context,p_business));
END;
$$;

CREATE FUNCTION public.finish_paid_basic_1601_feature_replay(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
BEGIN
    IF p_job_key IS DISTINCT FROM 'track:approved-feature-recovery:1601'
       OR NOT EXISTS (SELECT FROM public.paid_basic_1601_feature_replay_approval r WHERE r.request_id=p_request_id)
    THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_FENCE_MISMATCH'; END IF;
    PERFORM 1 FROM public.analysis_requests r WHERE (r.id,r.status,r.error_message)=
        (p_request_id,'processing','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_FENCE_MISMATCH'; END IF;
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
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_FENCE_MISMATCH'; END IF;
    UPDATE public.analysis_pipeline_jobs SET status='completed',completed_at=clock_timestamp(),updated_at=clock_timestamp(),
        completion_token=coalesce(p_claim_token,gen_random_uuid()),completion_fanout_hash=md5('[]'),lease_token=NULL,lease_expires_at=NULL
    WHERE (request_id,job_key)=(p_request_id,p_job_key);
    UPDATE public.analysis_requests SET status='failed',background_processing=false WHERE id=p_request_id;
    RETURN true;
END;
$$;

CREATE FUNCTION public.reap_stale_paid_basic_1601_feature_replay(p_request_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE job public.analysis_pipeline_jobs%ROWTYPE;
BEGIN
    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:1601')
      AND j.status IN ('pending','processing') AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())
      AND (j.attempt_count>=7 OR j.created_at<=clock_timestamp()-interval '20 minutes');
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN public.finish_paid_basic_1601_feature_replay(p_request_id,job.job_key,NULL,job.input_hash);
EXCEPTION WHEN lock_not_available THEN RETURN false;
WHEN raise_exception THEN
    IF SQLERRM='PAID_BASIC_1601_FEATURE_FENCE_MISMATCH' THEN RETURN false; END IF;
    RAISE;
END;
$$;

CREATE FUNCTION public.materialize_paid_basic_1601_feature_replay(
    p_request_id uuid,p_revision integer,p_bundle_version integer
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    approved public.paid_basic_1601_feature_replay_approval%ROWTYPE;
    features jsonb;
    affected integer;
BEGIN
    SELECT r.* INTO approved FROM public.paid_basic_1601_feature_replay_approval r WHERE r.request_id=p_request_id;
    IF NOT FOUND THEN RETURN; END IF;
    IF (p_revision,p_bundle_version) IS DISTINCT FROM (1,2) OR approved.evidence IS NULL
       OR NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_paid_gender_reviews r
            WHERE (r.request_id,r.revision,r.bundle_version)=(p_request_id,1,2) AND r.decisions->>approved.candidate_id='female')
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key,j.status)=
            (p_request_id,'track:approved-feature-recovery:1601','completed'))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_media_artifacts m
            WHERE (m.request_id,m.artifact_key,m.artifact_kind,m.content_sha256)=
                 (p_request_id,approved.evidence->>'bundleArtifactKey','media_bundle',approved.archive_sha256)
              AND m.deleted_at IS NULL AND m.expires_at>statement_timestamp())
       OR NOT EXISTS (SELECT FROM public.paid_basic_1601_feature_replay_checkpoint(p_request_id) c
            WHERE (c.operation_key,c.result_hash,c.result_json)=(approved.recovery_operation_key,approved.evidence->>'resultHash',approved.evidence->'feature'->'features'))
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;
    features:=approved.evidence->'feature'->'features';
    UPDATE public.analysis_v2_candidate_feature_rows f SET terminal_classification='verified_female',classification_source='manual_review',
        media_context=approved.media_context,gender_operation_key=approved.triage_operation_key,
        gender_result_hash=approved.evidence->>'triageResultHash',feature_operation_key=approved.recovery_operation_key,
        feature_result_hash=approved.evidence->>'resultHash',appearance_grade=(features->>'appearanceGrade')::smallint,
        exposure_score=(features->>'exposureScore')::smallint,is_business_account=approved.is_business_account,
        feature_partner_evidence_strong=coalesce(features->>'partnerExclusionContext'='none' AND
            (features->>'marriageEvidence'='strong' OR features->>'partnerEvidence'='strong'),false),
        one_line_overview=features->>'oneLineOverview'
    WHERE (f.request_id,f.candidate_id,f.terminal_classification)=(p_request_id,approved.candidate_id,'unavailable')
      AND f.feature_operation_key IS NULL AND f.feature_result_hash IS NULL AND f.pre_feature_admission IS NULL;
    GET DIAGNOSTICS affected=ROW_COUNT;
    IF affected<>1 THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;
END;
$$;

CREATE FUNCTION public.paid_basic_1601_feature_replay_for_batch(p_request_id uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT coalesce((SELECT jsonb_set(p_envelope,'{paidGenderReview,recoveredFeature}',r.evidence)
        FROM public.paid_basic_1601_feature_replay_approval r
        JOIN public.analysis_v2_paid_gender_applications a ON (a.request_id,a.revision,a.bundle_version)=(r.request_id,1,2)
        JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id,f.feature_operation_key,f.feature_result_hash)=
            (r.request_id,r.candidate_id,r.recovery_operation_key,r.evidence->>'resultHash')
        WHERE r.request_id=p_request_id AND r.evidence IS NOT NULL
          AND p_envelope->'paidGenderReview'->'decisions'->>r.candidate_id='female'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') item
            WHERE (item->>'candidateId',item->>'status')=(r.candidate_id,'analysis_unavailable'))),p_envelope);
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)',
         $old$    IF p_job_key='track:approved-feature-recovery:2047' THEN
        RETURN public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF public.paid_standard_capacity_lineage_v1(p_request_id) THEN$old$,
         $new$    IF p_job_key='track:approved-feature-recovery:1601' THEN
        RETURN public.paid_basic_1601_feature_replay_open(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF p_job_key='track:approved-feature-recovery:2047' THEN
        RETURN public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF public.paid_standard_capacity_lineage_v1(p_request_id) THEN$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    PERFORM public.assert_paid_basic_2047_feature_replay_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token);
    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);$old$,
         $new$    PERFORM public.assert_paid_basic_1601_feature_replay_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token);
    PERFORM public.assert_paid_basic_2047_feature_replay_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token);
    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        PERFORM public.assert_paid_basic_2047_feature_replay_reservation(v_run_id::UUID,v_operation_key,p_attempt,NULL,NULL,v_order_id);
        PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key);$old$,
         $new$        PERFORM public.assert_paid_basic_1601_feature_replay_reservation(v_run_id::UUID,v_operation_key,p_attempt,NULL,NULL,v_order_id);
        PERFORM public.assert_paid_basic_2047_feature_replay_reservation(v_run_id::UUID,v_operation_key,p_attempt,NULL,NULL,v_order_id);
        PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key);$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$       OR p_bundle_version IS DISTINCT FROM (SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=p_request_id)$old$,
         $new$       OR (p_bundle_version IS DISTINCT FROM (SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=p_request_id)
           AND NOT coalesce(public.paid_basic_1601_feature_review_unchanged(p_request_id,p_bundle_version),false))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$       OR p_bundle_version IS DISTINCT FROM (SELECT max(a.version) FROM public.analysis_order_audit_bundles a
           WHERE a.request_id = p_request_id)$old$,
         $new$       OR (p_bundle_version IS DISTINCT FROM (SELECT max(a.version) FROM public.analysis_order_audit_bundles a
           WHERE a.request_id = p_request_id)
           AND NOT coalesce(public.paid_basic_1601_feature_review_unchanged(p_request_id,p_bundle_version),false))$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    WITH outcomes AS MATERIALIZED ($old$,
         $new$    PERFORM public.materialize_paid_basic_1601_feature_replay(p_request_id,p_revision,p_bundle_version);

    WITH outcomes AS MATERIALIZED ($new$),
        ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
         $old$public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))$old$,
         $new$public.paid_basic_1601_feature_replay_for_batch(p_request_id,
                    public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint)))$new$)
    ) AS changes(signature,anchor,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        -- The repository baseline ends immediately after the common claim fence.
        -- Production then adds the shared paid capacity lock for ordinary work.
        IF patch.signature='public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)'
           AND EXISTS (SELECT FROM pg_catalog.pg_proc p WHERE p.oid=patch.signature::regprocedure
               AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='44538881d3a47e5619259ed94b5e1b24d26b8139772e22eb6315ce85ff8d8a27') THEN
            CONTINUE;
        END IF;
        IF cardinality(string_to_array(definition,patch.anchor))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1601_FEATURE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.anchor,patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.start_paid_basic_1601_feature_replay(uuid),
    public.paid_basic_1601_feature_review_unchanged(uuid,integer),
    public.paid_basic_1601_feature_replay_open(uuid,text,uuid),
    public.assert_paid_basic_1601_feature_replay_reservation(uuid,text,int,text,uuid,text),
    public.paid_basic_1601_feature_replay_checkpoint(uuid),
    public.load_paid_basic_1601_feature_replay_input(uuid,text,uuid,text),
    public.seal_paid_basic_1601_feature_replay(uuid,text,uuid,text,jsonb,jsonb,boolean),
    public.finish_paid_basic_1601_feature_replay(uuid,text,uuid,text),
    public.reap_stale_paid_basic_1601_feature_replay(uuid),
    public.materialize_paid_basic_1601_feature_replay(uuid,integer,integer),
    public.paid_basic_1601_feature_replay_for_batch(uuid,jsonb)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.start_paid_basic_1601_feature_replay(uuid),
    public.load_paid_basic_1601_feature_replay_input(uuid,text,uuid,text),
    public.seal_paid_basic_1601_feature_replay(uuid,text,uuid,text,jsonb,jsonb,boolean),
    public.finish_paid_basic_1601_feature_replay(uuid,text,uuid,text),
    public.reap_stale_paid_basic_1601_feature_replay(uuid) TO service_role;
COMMIT;
