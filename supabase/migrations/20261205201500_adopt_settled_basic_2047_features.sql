BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

ALTER TABLE public.paid_basic_2047_feature_replays
  ADD COLUMN signed_feature_evidence jsonb,
  ADD COLUMN signed_feature_media_context jsonb,
  ADD COLUMN signed_feature_business boolean,
  ADD COLUMN signed_feature_bundle_sha text,
  ADD CHECK ((signed_feature_evidence IS NULL AND signed_feature_media_context IS NULL
              AND signed_feature_business IS NULL AND signed_feature_bundle_sha IS NULL)
          OR (jsonb_typeof(signed_feature_evidence)='object' AND jsonb_typeof(signed_feature_media_context)='object'
              AND signed_feature_business IS NOT NULL AND signed_feature_bundle_sha ~ '^[a-f0-9]{64}$') IS TRUE);

-- Match the complete signed native roster, including decisions outside the seven
-- supplements. Auxiliary work can append a cost-only audit snapshot.
CREATE FUNCTION public.paid_basic_2047_signed_review_matches(p_request uuid,p_bundle integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH native AS (
      SELECT f.candidate_id FROM public.analysis_v2_candidate_feature_rows f WHERE f.request_id=p_request
    ), latest AS (
      SELECT max(b.version) AS version FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_request
    )
    SELECT p_bundle=4 AND EXISTS (
      SELECT FROM public.earlybird_orders o
      JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(o.result_request_id,o.user_id,o.preflight_id)
      JOIN public.analysis_v2_paid_gender_reviews rev ON (rev.request_id,rev.revision,rev.bundle_version)=(r.id,1,4)
      WHERE (r.id,o.paid_at,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=
        (p_request,timestamptz '2026-12-02 20:47:48.572369+09','basic',3900,3900)
        AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
        AND NOT EXISTS (SELECT FROM public.analysis_v2_paid_gender_reviews newer WHERE newer.request_id=r.id AND newer.revision>1)
    ) AND (SELECT count(*) FROM native)=88 AND (
        SELECT count(*)=88 AND count(*) FILTER (WHERE (to_jsonb(s)-ARRAY['version','created_at'])=
                                                     (to_jsonb(c)-ARRAY['version','created_at']))=88
        FROM native n CROSS JOIN latest l
        JOIN public.analysis_order_audit_candidates s ON (s.request_id,s.version,s.candidate_id)=(p_request,4,n.candidate_id)
        JOIN public.analysis_order_audit_candidates c ON (c.request_id,c.version,c.candidate_id)=(p_request,l.version,n.candidate_id)
        WHERE l.version>=4
    );
$$;

-- One generated, paid and fully settled checkpoint for the replacement operation.
-- A positive charge without a validated result body cannot satisfy this join.
CREATE FUNCTION public.paid_basic_2047_settled_feature_checkpoint(p_request uuid,p_candidate text)
RETURNS SETOF public.analysis_v2_ai_result_checkpoints LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT c.*
    FROM public.paid_basic_2047_feature_replays r
    JOIN public.analysis_v2_ai_result_checkpoints c ON
      (c.request_id,c.operation_key,c.job_key,c.stage,c.source,c.attempt)=
      (r.request_id,r.recovery_operation_key,'track:approved-feature-recovery:2047','featureAnalysis','generated',1)
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt)=(c.request_id,c.job_key,c.operation_key,c.attempt)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=(a.request_id::text,a.operation_key,a.attempt,r.order_id::text)
    WHERE (r.request_id,r.candidate_id)=(p_request,p_candidate)
      AND (a.stage,a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('featureAnalysis','success','STOP',true,'settled',false)
      AND b.actual_cost_usd IS NOT NULL AND public.analysis_v2_result_valid_public_copy(c.result_json->>'oneLineOverview',180)
      AND (c.input_hash,c.media_snapshot_hash)=(r.recovery_identity->>'input_hash',r.recovery_identity->>'media_snapshot_hash')
      AND (r.result_hash IS NULL OR (r.result_hash,r.result_json)=(c.result_hash,c.result_json))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE (x.request_id,x.operation_key)=(r.request_id,r.recovery_operation_key) AND x.attempt<>1)
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE (x.run_id,x.operation_key)=(r.request_id::text,r.recovery_operation_key)
                     AND (x.attempt<>1 OR x.usage_unknown OR x.state<>'settled'));
$$;

-- Return the actual first-stage result and preserve its origin. The one known
-- scheduler fallback is a checked conservative routing result. Its failed
-- provider attempt and unsettled cost remain separate and untouched.
CREATE FUNCTION public.paid_basic_2047_retained_triage_for_review(p_request uuid,p_candidate text)
RETURNS TABLE(triage jsonb,origin text) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT outcome->'result','checkpoint'::text
    FROM public.paid_basic_2047_feature_replays r JOIN public.earlybird_orders o ON (o.id,o.result_request_id)=(r.order_id,r.request_id)
    JOIN public.analysis_requests source ON (source.id,source.user_id)=(r.triage_request_id,o.user_id)
    JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id,f.batch)=(r.request_id,r.candidate_id,1)
    JOIN public.analysis_v2_scheduler_operations s ON
      (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=(source.id,'track:profile-ai:batch:1',r.triage_operation_key,'genderTriage','ready')
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage,a.status)=(s.request_id,s.job_key,s.operation_key,'genderTriage','success')
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt,b.order_id)=(a.request_id::text,a.operation_key,a.attempt,o.id::text)
    CROSS JOIN LATERAL jsonb_array_elements(s.result_json->'results') outcome
    WHERE (r.request_id,r.candidate_id)=(p_request,p_candidate)
      AND source.idempotency_key IN ('earlybird:'||o.id::text,'earlybird:'||o.id::text||'.r1')
      AND a.usage_complete AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL
      AND (outcome->>'accountId',outcome->>'source',outcome->'result'->>'routingDecision')=(r.triage_account_id,'checkpoint','route_to_feature_analysis')
    UNION ALL
    SELECT source->'triage',source->>'triageSource'
    FROM public.paid_basic_2047_feature_replays r
    JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id)=(r.request_id,r.candidate_id)
    CROSS JOIN LATERAL public.paid_basic_2047_followup_feature_source_v1(r.request_id,r.candidate_id) source
    WHERE (r.request_id,r.candidate_id)=(p_request,p_candidate) AND f.batch IN (0,2)
      AND (source->>'orderId',source->>'candidateId',source->>'sourceOperationKey',source->>'recoveryOperationKey',
           source->>'triageOperationKey',source->>'triageAccountId')=
          (r.order_id::text,r.candidate_id,r.source_operation_key,r.recovery_operation_key,r.triage_operation_key,r.triage_account_id)
      AND (f.batch,source->>'triageSource') IN ((0,'safe_fallback'),(2,'checkpoint'));
$$;

CREATE FUNCTION public.paid_basic_2047_signed_materialization_open(p_request uuid,p_job text,p_token uuid,p_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_job='track:approved-feature-recovery:2047' AND public.paid_basic_2047_signed_review_matches(p_request,4)
      AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        JOIN public.analysis_requests r ON (r.id,r.status,r.error_message)=(j.request_id,'processing','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
        JOIN public.earlybird_orders o ON (o.result_request_id,o.user_id,o.preflight_id)=(r.id,r.user_id,r.preflight_id)
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id,f.status)=(o.id,r.id,'manual_review')
        WHERE (j.request_id,j.job_key,j.input_hash,j.lease_token,j.status,j.claim_workload_role,j.claim_contract_version)=
              (p_request,p_job,p_hash,p_token,'processing','paid',2)
          AND j.dispatch_generation=7 AND j.lease_expires_at>clock_timestamp()
          AND (j.track,j.kind,j.dispatch_workload_role,j.dispatch_contract_version)=('relationship_ai','approved_feature_recovery','paid',2)
          AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND o.status='analysis_in_progress'
          AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id AND
              (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results z WHERE z.request_id=r.id)
      ) AND (SELECT count(*) FROM public.paid_basic_2047_feature_replays r WHERE r.request_id=p_request)=7;
$$;

-- All seven rows are read from the same claim. No settlement, model reservation,
-- dispatch, or publication happens in this RPC.
CREATE FUNCTION public.load_paid_basic_2047_feature_materialization(p_request uuid,p_job text,p_token uuid,p_hash text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT CASE WHEN count(*)=7 AND count(DISTINCT r.candidate_id)=7 THEN
      jsonb_agg(jsonb_build_object('candidateId',r.candidate_id,'sourceOperationKey',r.source_operation_key,
        'operationKey',c.operation_key,'triageOperationKey',r.triage_operation_key,'resultHash',c.result_hash,'result',c.result_json,
        'originalOutcome',original,'triageOrigin',t.origin,'historicalInput',CASE WHEN f.batch=1 THEN jsonb_build_object(
          'orderId',r.order_id,'candidateId',r.candidate_id,'sourceOperationKey',r.source_operation_key,
          'recoveryOperationKey',r.recovery_operation_key,'triageAccountId',r.triage_account_id,'profile',snapshot.profile_snapshot,
          'triage',t.triage,'revisions',(SELECT jsonb_agg(v ORDER BY v->>'stage') FROM jsonb_array_elements(h.batches->f.batch->'revisions') v
            WHERE (v->>'candidateId')=r.candidate_id AND v->>'stage' IN ('triage','feature_remainder'))) END) ORDER BY r.candidate_id)
      END
    FROM public.paid_basic_2047_feature_replays r
    JOIN public.analysis_v2_paid_gender_reviews rev ON (rev.request_id,rev.revision,rev.bundle_version)=(r.request_id,1,4)
    JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id)=(r.request_id,r.candidate_id)
    JOIN public.paid_basic_profile_2047_recoveries h ON (h.request_id,h.order_id)=(r.request_id,r.order_id)
    JOIN public.analysis_v2_ai_scoring_stage_checkpoints batch ON (batch.request_id,batch.stage_kind,batch.batch_key)=(r.request_id,'profile_ai_batch',f.batch)
    LEFT JOIN LATERAL (
      SELECT p.profile_snapshot FROM public.analysis_v2_profile_fetch_outcomes p
      JOIN public.analysis_requests source ON source.id=p.request_id
      JOIN public.earlybird_orders paid ON paid.id=r.order_id AND paid.user_id=source.user_id
      WHERE f.batch=1 AND source.idempotency_key IN ('earlybird:'||r.order_id::text,'earlybird:'||r.order_id::text||'.r1')
        AND p.username=f.instagram_id AND p.job_key='track:profiles:batch:'||f.batch
        AND p.status='success' AND p.profile_snapshot->>'isPrivate'='false'
      ORDER BY (source.id=r.request_id) DESC,p.captured_at DESC LIMIT 1
    ) snapshot ON true
    CROSS JOIN LATERAL jsonb_array_elements(batch.payload->'outcomes') original
    CROSS JOIN LATERAL public.paid_basic_2047_settled_feature_checkpoint(r.request_id,r.candidate_id) c
    CROSS JOIN LATERAL public.paid_basic_2047_retained_triage_for_review(r.request_id,r.candidate_id) t
    WHERE (f.batch<>1 OR snapshot.profile_snapshot IS NOT NULL)
      AND r.request_id=p_request AND public.paid_basic_2047_signed_materialization_open(p_request,p_job,p_token,p_hash)
      AND (original->>'candidateId',original->>'instagramId',original->>'status',original->>'unavailableReason')=
          (r.candidate_id,f.instagram_id,'analysis_unavailable','ai_response')
      AND (original->'profile'->>'username',original->'profile'->>'isPrivate')=(f.instagram_id,'false')
      AND original->'feature'='null'::jsonb AND original->'triage'='null'::jsonb
      AND (f.terminal_classification,f.unavailable_reason)=('unavailable','ai_response')
      AND f.feature_operation_key IS NULL AND f.feature_result_hash IS NULL AND rev.decisions->>r.candidate_id='female';
$$;

CREATE FUNCTION public.seal_paid_basic_2047_feature_materialization(p_request uuid,p_job text,p_token uuid,p_hash text,p_proofs jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    original jsonb; proof jsonb; evidence jsonb; media jsonb; matches integer;
    bundle text; artifact_v1 text; artifact_v2 text;
BEGIN
    PERFORM 1 FROM public.analysis_pipeline_jobs j
      WHERE (j.request_id,j.job_key,j.lease_token,j.input_hash)=(p_request,p_job,p_token,p_hash) FOR UPDATE NOWAIT;
    IF NOT FOUND OR jsonb_typeof(p_proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(p_proofs)<>7
       OR (SELECT count(DISTINCT v->'evidence'->>'candidateId') FROM jsonb_array_elements(p_proofs) v)<>7
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_MATERIALIZATION_INCOMPLETE'; END IF;
    original:=public.load_paid_basic_2047_feature_materialization(p_request,p_job,p_token,p_hash);
    IF original IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_2047_MATERIALIZATION_INCOMPLETE'; END IF;
    FOR proof IN SELECT value FROM jsonb_array_elements(p_proofs) LOOP
        evidence:=proof->'evidence'; media:=proof->'mediaContext'; bundle:=media->>'bundleId';
        IF NOT coalesce(public.analysis_v2_result_valid_media_context(media),false)
          OR jsonb_typeof(proof->'isBusinessAccount') IS DISTINCT FROM 'boolean'
          OR evidence->>'scope' IS DISTINCT FROM 'paid-basic-2047-feature-replay-v1'
          OR coalesce(evidence->>'triageResultHash','')!~'^[a-f0-9]{64}$'
          OR bundle IS DISTINCT FROM 'bundle:'||encode(sha256(convert_to('analysis-v2-candidate-bundle-v1'||chr(10)||(evidence->>'candidateId'),'UTF8')),'hex')
          OR (media->'selectionIds',media->'featureAnalyzedSelectionIds',media->'triageAnalyzedSelectionIds',media->>'triageEvidenceBasis')
             IS DISTINCT FROM (evidence->'feature'->'analyzedSelectionIds',evidence->'feature'->'analyzedSelectionIds',
                               evidence->'triage'->'analyzedSelectionIds',evidence->'triage'->>'evidenceBasis')
          OR (SELECT count(*) FROM jsonb_array_elements(original) v
            WHERE (v->>'candidateId',v->>'sourceOperationKey',v->>'operationKey',v->>'resultHash',v->'result',v->>'triageOperationKey')=
              (evidence->>'candidateId',evidence->>'sourceOperationKey',evidence->>'operationKey',evidence->>'resultHash',
                  evidence->'feature'->'features',evidence->>'triageOperationKey'))<>1
          OR (SELECT count(*) FROM public.paid_basic_2047_retained_triage_for_review(p_request,evidence->>'candidateId') t
              WHERE t.triage=evidence->'triage' AND t.origin=evidence->>'triageOrigin'
                AND (t.origin<>'safe_fallback' OR evidence->>'triageResultHash'='77a0ce397b1fe4c9fa89be71fc4ad95652280f0e8ba490fa383269b30d641d7d'))<>1
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_MATERIALIZATION_DRIFT'; END IF;
        artifact_v1:=encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||bundle,'UTF8')),'hex');
        SELECT encode(sha256(convert_to('analysis-v2-media-bundle-key:v2'||chr(10)||'["'||bundle||'",['||
             string_agg('"'||encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||chr(10)||id,'UTF8')),'hex')||'"',',' ORDER BY n)||']]','UTF8')),'hex')
        INTO artifact_v2 FROM jsonb_array_elements_text(media->'selectionIds') WITH ORDINALITY AS item(id,n);
        IF (evidence->>'bundleArtifactKey' IN (artifact_v1,artifact_v2)) IS NOT TRUE OR NOT EXISTS (
          SELECT FROM public.analysis_v2_media_artifacts m WHERE (m.request_id,m.artifact_key,m.artifact_kind,m.content_sha256,m.registration_job_key)=
            (p_request,evidence->>'bundleArtifactKey','media_bundle',proof->>'contentSha256',p_job)
            AND m.deleted_at IS NULL AND m.expires_at>statement_timestamp())
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_MATERIALIZATION_BUNDLE_DRIFT'; END IF;
        UPDATE public.paid_basic_2047_feature_replays r SET signed_feature_evidence=evidence,signed_feature_media_context=media,
          signed_feature_business=(proof->>'isBusinessAccount')::boolean,signed_feature_bundle_sha=proof->>'contentSha256'
        WHERE (r.request_id,r.candidate_id)=(p_request,evidence->>'candidateId') AND (r.signed_feature_evidence IS NULL OR
          (r.signed_feature_evidence,r.signed_feature_media_context,r.signed_feature_business,r.signed_feature_bundle_sha)=
          (evidence,media,(proof->>'isBusinessAccount')::boolean,proof->>'contentSha256'));
        GET DIAGNOSTICS matches=ROW_COUNT;
        IF matches<>1 THEN RAISE EXCEPTION 'PAID_BASIC_2047_MATERIALIZATION_DRIFT'; END IF;
    END LOOP;
    RETURN true;
END;
$$;

CREATE FUNCTION public.materialize_paid_basic_2047_signed_features(p_request uuid,p_revision integer,p_bundle integer)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE changed integer;
BEGIN
    IF NOT EXISTS (SELECT FROM public.paid_basic_2047_feature_replays r WHERE r.request_id=p_request) THEN RETURN; END IF;
    IF (p_revision,p_bundle) IS DISTINCT FROM (1,4) OR NOT public.paid_basic_2047_signed_review_matches(p_request,p_bundle)
       OR NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays r WHERE r.request_id=p_request)<>7
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j
         WHERE (j.request_id,j.job_key,j.status)=(p_request,'track:approved-feature-recovery:2047','completed')
           AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;
    WITH proven AS MATERIALIZED (
      SELECT r.*,r.result_json AS features FROM public.paid_basic_2047_feature_replays r
      JOIN public.analysis_v2_paid_gender_reviews v ON (v.request_id,v.revision,v.bundle_version)=(r.request_id,1,4)
      JOIN public.analysis_v2_media_artifacts m ON (m.request_id,m.artifact_key,m.artifact_kind,m.content_sha256,m.registration_job_key)=
        (r.request_id,r.signed_feature_evidence->>'bundleArtifactKey','media_bundle',r.signed_feature_bundle_sha,'track:approved-feature-recovery:2047')
      JOIN LATERAL public.paid_basic_2047_settled_feature_checkpoint(r.request_id,r.candidate_id) c ON
        (c.result_hash,c.result_json)=(r.result_hash,r.result_json)
      WHERE r.request_id=p_request AND v.decisions->>r.candidate_id='female'
        AND (r.signed_feature_evidence->>'candidateId',r.signed_feature_evidence->>'operationKey',r.signed_feature_evidence->>'resultHash',
             r.signed_feature_evidence->'feature'->'features')=(r.candidate_id,r.recovery_operation_key,r.result_hash,r.result_json)
        AND (SELECT count(*) FROM public.paid_basic_2047_retained_triage_for_review(r.request_id,r.candidate_id) t
             WHERE t.triage=r.signed_feature_evidence->'triage' AND t.origin=r.signed_feature_evidence->>'triageOrigin')=1
        AND m.deleted_at IS NULL AND m.expires_at>statement_timestamp()
    )
    UPDATE public.analysis_v2_candidate_feature_rows f SET terminal_classification='verified_female',
      unavailable_reason=NULL,classification_source='manual_review',gender_operation_key=p.triage_operation_key,
      gender_result_hash=p.signed_feature_evidence->>'triageResultHash',feature_operation_key=p.recovery_operation_key,
      feature_result_hash=p.result_hash,media_context=p.signed_feature_media_context,is_business_account=p.signed_feature_business,
      appearance_grade=(p.features->>'appearanceGrade')::smallint,exposure_score=(p.features->>'exposureScore')::smallint,
      feature_partner_evidence_strong=coalesce(p.features->>'partnerExclusionContext'='none' AND
          (p.features->>'marriageEvidence'='strong' OR p.features->>'partnerEvidence'='strong'),false),
      one_line_overview=p.features->>'oneLineOverview'
    FROM proven p WHERE (f.request_id,f.candidate_id,f.terminal_classification,f.unavailable_reason)=
        (p.request_id,p.candidate_id,'unavailable','ai_response')
      AND f.feature_operation_key IS NULL AND f.feature_result_hash IS NULL AND f.pre_feature_admission IS NULL;
    GET DIAGNOSTICS changed=ROW_COUNT;
    IF changed<>7 THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;
END;
$$;

CREATE FUNCTION public.paid_basic_2047_signed_features_for_batch(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT coalesce((SELECT jsonb_set(p_envelope,'{paidGenderReview,recovered2047Features}',
                             jsonb_agg(r.signed_feature_evidence ORDER BY r.candidate_id))
      FROM public.paid_basic_2047_feature_replays r
      JOIN public.analysis_v2_paid_gender_applications a ON (a.request_id,a.revision,a.bundle_version,a.roster_size,a.minimum_determined)=(r.request_id,1,4,88,46)
      JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id,f.feature_operation_key,f.feature_result_hash)=
          (r.request_id,r.candidate_id,r.recovery_operation_key,r.result_hash)
      WHERE r.request_id=p_request AND r.signed_feature_evidence IS NOT NULL AND p_envelope->'paidGenderReview'->'decisions'->>r.candidate_id='female'
        AND EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') original
            WHERE (original->>'candidateId',original->>'instagramId',original->>'status',original->>'unavailableReason')=
                  (r.candidate_id,f.instagram_id,'analysis_unavailable','ai_response'))
      HAVING count(*)>0),p_envelope);
$$;

DO $migration$
DECLARE patch record; definition text; matcher regprocedure;
    guard text:='AND NOT coalesce(public.paid_basic_1601_feature_review_unchanged(p_request_id,p_bundle_version),false)';
    match_anchor text:='      AND ai_result.result_hash = v_feature.feature_result_hash;';
    match_supplement text:=$proof$
    IF NOT FOUND AND v_feature.classification_source='manual_review' THEN
        SELECT checkpoint.* INTO v_feature_ai
          FROM public.paid_basic_2047_feature_replays r
          JOIN public.analysis_v2_paid_gender_applications a ON (a.request_id,a.revision,a.bundle_version,a.roster_size,a.minimum_determined)=(r.request_id,1,4,88,46)
          JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status)=(r.request_id,'track:approved-feature-recovery:2047','completed')
          JOIN LATERAL public.paid_basic_2047_settled_feature_checkpoint(r.request_id,r.candidate_id) checkpoint
             ON (checkpoint.result_hash,checkpoint.result_json)=(r.result_hash,r.result_json)
          WHERE (r.request_id,r.candidate_id)=(p_request_id,v_feature.candidate_id)
            AND (r.recovery_operation_key,r.result_hash,r.signed_feature_media_context)=(v_feature.feature_operation_key,v_feature.feature_result_hash,v_feature.media_context)
            AND (r.signed_feature_evidence->>'candidateId',r.signed_feature_evidence->>'operationKey',r.signed_feature_evidence->>'resultHash',r.signed_feature_evidence->'feature'->'features')=
                (r.candidate_id,r.recovery_operation_key,r.result_hash,r.result_json);
    END IF;$proof$;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',guard,
          guard||' AND NOT coalesce(public.paid_basic_2047_signed_review_matches(p_request_id,p_bundle_version),false)'),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',guard,
          guard||' AND NOT coalesce(public.paid_basic_2047_signed_review_matches(p_request_id,p_bundle_version),false)'),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
          'PERFORM public.materialize_paid_basic_1601_feature_replay(p_request_id,p_revision,p_bundle_version);',
          'PERFORM public.materialize_paid_basic_1601_feature_replay(p_request_id,p_revision,p_bundle_version);'||chr(10)||
          '    PERFORM public.materialize_paid_basic_2047_signed_features(p_request_id,p_revision,p_bundle_version);'),
        ('public.analysis_v2_paid_gender_review_for_batch(uuid,jsonb)','SELECT p_envelope || coalesce((',
          'SELECT public.paid_basic_2047_signed_features_for_batch(p_request_id,p_envelope || coalesce((')
    ) AS v(signature,anchor,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.anchor))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_2047_SIGNED_ROUTINE_DRIFT %',patch.signature; END IF;
        definition:=replace(definition,patch.anchor,patch.replacement);
        IF patch.signature='public.analysis_v2_paid_gender_review_for_batch(uuid,jsonb)' THEN
            IF cardinality(string_to_array(definition,'''{}''::jsonb);'))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_2047_SIGNED_ENVELOPE_DRIFT'; END IF;
            definition:=replace(definition,'''{}''::jsonb);','''{}''::jsonb));');
        END IF;
        EXECUTE definition;
    END LOOP;
    FOREACH matcher IN ARRAY ARRAY[
      'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::regprocedure,
      'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb,uuid[])'::regprocedure
    ] LOOP
        definition:=pg_get_functiondef(matcher);
        IF cardinality(string_to_array(definition,match_anchor))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_2047_PARTNER_LINEAGE_DRIFT'; END IF;
        EXECUTE replace(definition,match_anchor,match_anchor||match_supplement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_2047_signed_review_matches(uuid,integer),
  public.paid_basic_2047_settled_feature_checkpoint(uuid,text),public.paid_basic_2047_retained_triage_for_review(uuid,text),
  public.paid_basic_2047_signed_materialization_open(uuid,text,uuid,text), public.materialize_paid_basic_2047_signed_features(uuid,integer,integer),
  public.paid_basic_2047_signed_features_for_batch(uuid,jsonb),public.load_paid_basic_2047_feature_materialization(uuid,text,uuid,text),
  public.seal_paid_basic_2047_feature_materialization(uuid,text,uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_2047_feature_materialization(uuid,text,uuid,text),
  public.seal_paid_basic_2047_feature_materialization(uuid,text,uuid,text,jsonb) TO service_role;
COMMIT;
