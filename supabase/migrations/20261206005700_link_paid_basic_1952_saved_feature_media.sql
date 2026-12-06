BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- The original profile batches retained the feature evidence even when they
-- did not need a narrative bundle. Recover only the five signed selections.
CREATE FUNCTION public.paid_basic_1952_saved_feature_media_sources(p_request uuid)
RETURNS TABLE(candidate_sha text,feature_key text,job_key text,legacy_key text,selection_key text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT encode(sha256(convert_to(f.candidate_id,'UTF8')),'hex'),f.feature_operation_key::text,j.job_key::text,
        encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||bundle.id,'UTF8')),'hex'),
        encode(sha256(convert_to('analysis-v2-media-bundle-key:v2'||chr(10)||'['||
            to_json(bundle.id)::text||','||replace(selections.keys::text,', ',',')||']','UTF8')),'hex')
    FROM public.analysis_v2_paid_gender_reviews g
    JOIN public.analysis_v2_candidate_feature_rows f ON f.request_id=g.request_id
    JOIN public.analysis_v2_ai_scoring_stage_checkpoints b
        ON (b.request_id,b.stage_kind,b.batch_key)=(f.request_id,'profile_ai_batch',f.batch)
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.completion_token,j.status)=
        (b.request_id,b.producer_job_key,b.producer_input_hash,b.producer_claim_token,'completed')
    CROSS JOIN LATERAL jsonb_array_elements(b.payload->'outcomes') raw(outcome)
    CROSS JOIN LATERAL (SELECT 'bundle:'||encode(sha256(convert_to(
        'analysis-v2-candidate-bundle-v1'||chr(10)||f.candidate_id,'UTF8')),'hex') AS id) bundle
    CROSS JOIN LATERAL (
        SELECT jsonb_agg(encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||chr(10)||btrim(s.value),
                   'UTF8')),'hex') ORDER BY s.n) AS keys
        FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(raw.outcome->'feature'->'analyzedSelectionIds')='array'
            THEN raw.outcome->'feature'->'analyzedSelectionIds' ELSE '[]'::jsonb END) WITH ORDINALITY s(value,n)
        HAVING count(*) BETWEEN 1 AND 11 AND count(DISTINCT btrim(s.value))=count(*) AND min(length(btrim(s.value)))>0
    ) selections
    WHERE (g.request_id,g.revision,g.bundle_version)=(p_request,2,4)
      AND public.paid_basic_1952_profile_only_order(p_request) IS NOT NULL
      AND g.decisions->>f.candidate_id='female' AND f.pre_feature_admission IS NULL
      AND j.job_key='track:profile-ai:batch:'||f.batch
      AND (raw.outcome->>'candidateId',raw.outcome->>'instagramId',raw.outcome->>'featureOperationKey',raw.outcome->>'featureResultHash')=
          (f.candidate_id,f.instagram_id,f.feature_operation_key,f.feature_result_hash)
      AND raw.outcome->>'status' IN ('unresolved','unresolved_stage_conflict')
      AND (raw.outcome->'profile'->>'isPrivate')='false'
      AND public.analysis_v2_valid_ai_result_envelope(raw.outcome->'feature'->'features',
          public.analysis_v2_ai_canonical_json_text(raw.outcome->'feature'->'features'),f.feature_result_hash)
      AND EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
          JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt,a.reservation_token)=
              (c.request_id,c.job_key,c.operation_key,c.attempt,c.reservation_token)
          JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)=
              (a.request_id::text,public.paid_basic_1952_profile_only_order(p_request)::text,a.operation_key,a.attempt)
          WHERE (c.request_id,c.job_key,c.operation_key,c.stage,c.result_hash,c.result_json,c.source)=
              (p_request,j.job_key,f.feature_operation_key,'featureAnalysis',f.feature_result_hash,
                  raw.outcome->'feature'->'features','generated')
            AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
            AND a.terminalized_at IS NOT NULL AND b.actual_cost_usd IS NOT NULL
            AND b.reservation_key=b.run_id||':'||b.operation_key||':'||b.attempt
            AND public.analysis_v2_valid_ai_result_envelope(c.result_json,c.result_canonical_json,c.result_hash));
$$;

CREATE FUNCTION public.link_paid_basic_1952_saved_feature_media(p_request uuid,p_proofs jsonb)
RETURNS text LANGUAGE plpgsql SET search_path='' SET TimeZone='UTC' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders;
    proof_hash text;
    marker_key text;
    proofs jsonb;
    linked integer;
    registered_at timestamptz:=clock_timestamp();
BEGIN
    IF p_request IS NULL OR jsonb_typeof(p_proofs) IS DISTINCT FROM 'array' THEN RETURN 'blocked'; END IF;
    IF jsonb_array_length(p_proofs)<>5 OR EXISTS (
        SELECT FROM jsonb_array_elements(p_proofs) x(item)
        WHERE jsonb_typeof(x.item) IS DISTINCT FROM 'object'
           OR x.item-ARRAY['candidate_sha','artifact_key','digest','size','generation','feature_key']<>'{}'::jsonb
           OR coalesce(x.item->>'candidate_sha','') !~ '^[a-f0-9]{64}$'
           OR coalesce(x.item->>'artifact_key','') !~ '^[a-f0-9]{64}$'
           OR coalesce(x.item->>'digest','') !~ '^[a-f0-9]{64}$'
           OR coalesce(x.item->>'size','') !~ '^[1-9][0-9]{1,7}$'
           OR coalesce(x.item->>'generation','') !~ '^[1-9][0-9]{0,31}$'
           OR coalesce(x.item->>'feature_key','') !~ '^feature-analysis:[a-f0-9]{64}$')
    THEN RETURN 'blocked'; END IF;
    SELECT jsonb_agg(jsonb_build_object('candidate_sha',x.item->>'candidate_sha',
        'artifact_key',x.item->>'artifact_key','digest',x.item->>'digest','size',(x.item->>'size')::integer,
        'generation',x.item->>'generation','feature_key',x.item->>'feature_key') ORDER BY x.item->>'candidate_sha')
    INTO proofs FROM jsonb_array_elements(p_proofs) x(item);
    IF (SELECT count(DISTINCT p.candidate_sha)=5 AND count(DISTINCT p.artifact_key)=5 AND count(DISTINCT p.feature_key)=5
             AND bool_and(p.size BETWEEN 16 AND 33554432)
        FROM jsonb_to_recordset(proofs) AS p(candidate_sha text,artifact_key text,feature_key text,size integer)) IS NOT TRUE
    THEN RETURN 'blocked'; END IF;

    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    WHERE o.id=public.paid_basic_1952_profile_only_order(p_request) AND f.status='manual_review'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,f NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights p
        WHERE (p.id,p.user_id,p.consumed_request_id)=(paid.preflight_id,paid.user_id,p_request)
          AND p.admission_status='ready' AND p.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r WHERE (r.id,r.status,r.error_message)=
        (p_request,'failed','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE') FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_basic_1952_profile_only_roster_unchanged(p_request)
       OR NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request
            AND (j.status IN ('pending','processing') OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request
            AND l.state IN ('leased','quarantined') AND l.expires_at>registered_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
    THEN RETURN 'blocked'; END IF;

    proof_hash:=encode(sha256(convert_to(proofs::text,'UTF8')),'hex');
    marker_key:=encode(sha256(convert_to('paid-basic-1952-saved-feature-media:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('recovery',marker_key)) THEN
        IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash,m.state,m.content_hash,m.payload->'proofs')=
              ('recovery',marker_key,'succeeded',proof_hash,proofs))
           AND public.paid_basic_1952_saved_feature_media_live(p_request,proofs)
        THEN RETURN 'already_linked'; END IF;
        RETURN 'blocked';
    END IF;

    WITH evidence AS MATERIALIZED (
        SELECT * FROM public.paid_basic_1952_saved_feature_media_sources(p_request)
    )
    INSERT INTO public.analysis_v2_media_artifacts(request_id,artifact_key,registration_job_key,artifact_kind,
        content_sha256,content_type,object_name,object_generation,byte_size,expires_at,created_at)
    SELECT p_request,x.artifact_key,s.job_key,'media_bundle',x.digest,'application/octet-stream',
        'analysis-v2/'||p_request::text||'/'||x.artifact_key||'/'||x.digest||'.bin',x.generation,x.size,
        registered_at+interval '6 hours',registered_at
    FROM jsonb_to_recordset(proofs) x(candidate_sha text,artifact_key text,digest text,size integer,generation text,feature_key text)
    JOIN evidence s ON (s.candidate_sha,s.feature_key)=(x.candidate_sha,x.feature_key)
      AND x.artifact_key=s.legacy_key
    WHERE (SELECT count(*) FROM evidence)=5
      AND NOT EXISTS (SELECT FROM public.analysis_v2_media_artifacts a WHERE a.request_id=p_request
          AND a.artifact_key IN (s.legacy_key,s.selection_key) AND a.deleted_at IS NULL);
    GET DIAGNOSTICS linked=ROW_COUNT;
    IF linked<>5 THEN RAISE EXCEPTION 'PAID_BASIC_1952_SAVED_FEATURE_MEDIA_SCOPE_DRIFT'; END IF;

    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES('recovery',marker_key,'succeeded',registered_at,jsonb_build_object('proofs',proofs),proof_hash);
    RETURN 'linked';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
          WHEN unique_violation THEN RETURN 'blocked';
END;
$$;

CREATE FUNCTION public.paid_basic_1952_saved_feature_media_live(p_request uuid,p_proofs jsonb)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT count(*)=5 AND count(DISTINCT x.candidate_sha)=5 AND count(DISTINCT a.artifact_key)=5
    FROM jsonb_to_recordset(p_proofs) x(candidate_sha text,artifact_key text,digest text,size integer,generation text,feature_key text)
    JOIN public.analysis_v2_media_artifacts a ON
        (a.request_id,a.artifact_key,a.content_sha256,a.byte_size,a.object_generation,a.artifact_kind,a.content_type)=
        (p_request,x.artifact_key,x.digest,x.size,x.generation,'media_bundle','application/octet-stream')
    WHERE a.object_name='analysis-v2/'||p_request::text||'/'||x.artifact_key||'/'||x.digest||'.bin'
      AND a.deleted_at IS NULL AND a.cleanup_token IS NULL AND a.expires_at>statement_timestamp();
$$;

CREATE FUNCTION public.paid_basic_1952_saved_media_for_batch(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN (p_envelope->>'stageKind',p_envelope->>'batch') IN (('profile_ai_batch','0'),('profile_ai_batch','1'))
          AND (p_envelope->'paidGenderReview'->>'rosterSize',p_envelope->'paidGenderReview'->>'minimumDetermined')=('45','25')
          AND public.paid_basic_1952_profile_only_order(p_request) IS NOT NULL
          AND EXISTS (SELECT FROM public.analysis_v2_paid_gender_applications a
            WHERE (a.request_id,a.revision,a.bundle_version,a.roster_size,a.minimum_determined)=(p_request,2,4,45,25))
          AND EXISTS (SELECT FROM public.maintenance_jobs m
            WHERE (m.kind,m.target_key_hash,m.state)=('recovery',
                encode(sha256(convert_to('paid-basic-1952-saved-feature-media:v1'||chr(10)||p_request::text,'UTF8')),'hex'),'succeeded')
              AND m.content_hash=encode(sha256(convert_to((m.payload->'proofs')::text,'UTF8')),'hex')
              AND public.paid_basic_1952_saved_feature_media_live(p_request,m.payload->'proofs'))
        THEN jsonb_set(p_envelope,'{paidGenderReview,retainedMediaReady}','true'::jsonb)
        ELSE p_envelope END;
$$;

DO $migration$
DECLARE
    routine constant regprocedure:='public.paid_basic_010351_results_for_batch(uuid,jsonb)';
    definition text:=pg_get_functiondef(routine);
    start_anchor constant text:='    SELECT coalesce((';
    close_anchor constant text:='    ),p_envelope);';
BEGIN
    IF cardinality(string_to_array(definition,start_anchor))<>2
       OR cardinality(string_to_array(definition,close_anchor))<>2
       OR strpos(definition,'public.paid_basic_010351_feature_scope_size(p_request)')=0
    THEN RAISE EXCEPTION 'PAID_BASIC_1952_SAVED_FEATURE_MEDIA_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(replace(definition,start_anchor,'    SELECT public.paid_basic_1952_saved_media_for_batch(p_request,coalesce(('),
        close_anchor,'    ),p_envelope));');
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_1952_saved_feature_media_sources(uuid),
    public.link_paid_basic_1952_saved_feature_media(uuid,jsonb),public.paid_basic_1952_saved_feature_media_live(uuid,jsonb),
    public.paid_basic_1952_saved_media_for_batch(uuid,jsonb)
FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
