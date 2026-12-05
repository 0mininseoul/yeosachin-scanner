BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

-- Link the successor to the original operator signature, without copying it
-- as if the operator had reviewed the new request.
CREATE TABLE public.paid_basic_1939_review_applications (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE,
    revision integer NOT NULL CHECK (revision=1),
    bundle_version integer NOT NULL,
    source_digest text NOT NULL CHECK (source_digest~'^[a-f0-9]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (source_request_id,revision)
        REFERENCES public.analysis_v2_paid_gender_reviews(request_id,revision) ON DELETE CASCADE
);
ALTER TABLE public.paid_basic_1939_review_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_1939_review_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_1939_review_applications FROM PUBLIC,anon,authenticated,service_role;

-- Invoked after the normal result job fence, only by the first join reader.
CREATE FUNCTION public.apply_paid_basic_1939_successor_review_v1(p_request uuid)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    scope record;
    evidence jsonb;
    matched integer;
    female integer;
    male integer;
    unknown integer;
    changed integer;
    invalid integer;
BEGIN
    SELECT paid.id AS order_id,original.id AS source_request_id INTO scope
    FROM public.earlybird_orders paid
    JOIN public.analysis_requests original ON original.idempotency_key='earlybird:'||paid.id::text
    WHERE paid.result_request_id=p_request
      AND public.paid_basic_1939_reused_feature_source_v1(p_request,original.id);
    IF NOT FOUND THEN RETURN; END IF;
    evidence:=public.load_paid_basic_1939_retained_profile_source_v1(scope.order_id,scope.source_request_id);
    IF evidence IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_1939_SOURCE_DIGEST_DRIFT'; END IF;
    IF EXISTS (SELECT FROM public.paid_basic_1939_review_applications WHERE request_id=p_request) THEN
        IF NOT EXISTS (SELECT FROM public.paid_basic_1939_review_applications current_review
            WHERE (current_review.request_id,current_review.source_request_id,current_review.revision,
                current_review.bundle_version,current_review.source_digest)
              =(p_request,scope.source_request_id,1,(evidence->>'bundleVersion')::integer,evidence->>'sourceDigest')) THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_REVIEW_DRIFT';
        END IF;
        RETURN;
    END IF;

    WITH completed AS MATERIALIZED (
        SELECT c.batch_key,member.outcome
        FROM public.analysis_v2_ai_scoring_stage_checkpoints c
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status)
            =(c.request_id,'track:profile-ai:batch:'||c.batch_key,'completed')
        CROSS JOIN LATERAL jsonb_array_elements(c.payload->'outcomes') member(outcome)
        WHERE (c.request_id,c.stage_kind)=(p_request,'profile_ai_batch')
    ), checked AS (
        SELECT f.terminal_classification,source.person->>'operatorGender' AS decision,
            f.feature_operation_key,c.outcome->'feature'->'features' AS features,
            EXISTS (SELECT FROM public.analysis_v2_media_artifacts a WHERE (a.request_id,a.registration_job_key,a.artifact_kind)
                =(p_request,source.person->>'jobKey','media_bundle') AND a.deleted_at IS NULL AND a.expires_at>statement_timestamp()
                AND a.artifact_key=encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||
                    (f.media_context->>'bundleId'),'UTF8')),'hex')) AS has_media_bundle
        FROM jsonb_array_elements(evidence->'people') source(person)
        JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id,f.instagram_id)
            =(p_request,source.person->>'candidateId',source.person->>'username')
        JOIN completed c ON (c.batch_key,c.outcome->>'candidateId',c.outcome->>'instagramId')
            =(f.batch,f.candidate_id,f.instagram_id)
        WHERE (f.gender_operation_key,f.gender_result_hash,f.feature_operation_key,f.feature_result_hash)
            IS NOT DISTINCT FROM (source.person->>'triageOperationKey',source.person->>'triageResultHash',
                source.person->>'featureOperationKey',source.person->>'featureResultHash')
          AND (c.outcome->>'genderOperationKey',c.outcome->>'genderResultHash',c.outcome->>'featureOperationKey',c.outcome->>'featureResultHash')
            IS NOT DISTINCT FROM (f.gender_operation_key::text,f.gender_result_hash::text,f.feature_operation_key::text,f.feature_result_hash::text)
          AND c.outcome->>'status'=f.terminal_classification
          AND (f.feature_operation_key IS NULL OR (c.outcome->'feature'=source.person->'featurePayload'->'result'
            AND public.analysis_v2_feature_reuse_matches(p_request,source.person->>'jobKey',
                f.feature_operation_key,'featureAnalysis',f.feature_result_hash,ARRAY[]::uuid[])))
          AND f.pre_feature_admission IS NULL
    )
    SELECT count(*),
        count(*) FILTER (WHERE coalesce(decision,CASE terminal_classification WHEN 'verified_female' THEN 'female' END)='female'),
        count(*) FILTER (WHERE coalesce(decision,CASE terminal_classification WHEN 'verified_non_female' THEN 'male' END)='male'),
        count(*) FILTER (WHERE coalesce(decision,CASE WHEN terminal_classification IN ('unresolved','unresolved_stage_conflict') THEN 'unknown' END)='unknown'),
        count(*) FILTER (WHERE decision IS NOT NULL),
        count(*) FILTER (WHERE (decision='female' AND (feature_operation_key IS NULL OR NOT has_media_bundle
            OR NOT public.analysis_v2_result_valid_public_copy(features->>'oneLineOverview',180)))
            OR (decision='unknown' AND feature_operation_key IS NULL))
    INTO matched,female,male,unknown,changed,invalid FROM checked;
    IF (matched,female,male,unknown,invalid)<>(37,12,20,5,0) OR changed=0
       OR (SELECT count(*) FROM public.analysis_v2_candidate_feature_rows WHERE request_id=p_request)<>37 THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_REVIEW_EVIDENCE_INCOMPLETE';
    END IF;

    UPDATE public.analysis_v2_candidate_feature_rows f
    SET terminal_classification=CASE source.person->>'operatorGender'
            WHEN 'female' THEN 'verified_female' WHEN 'male' THEN 'verified_non_female' ELSE 'unresolved' END,
        classification_source='manual_review',
        appearance_grade=CASE WHEN source.person->>'operatorGender'='female'
            THEN coalesce(f.appearance_grade,(source.features->>'appearanceGrade')::smallint) END,
        exposure_score=CASE WHEN source.person->>'operatorGender'='female'
            THEN coalesce(f.exposure_score,(source.features->>'exposureScore')::smallint) END,
        is_business_account=CASE WHEN source.person->>'operatorGender'='female' THEN coalesce(f.is_business_account,
            coalesce((source.person->>'accountContext') IN ('individual_creator','official_group_or_brand'),false)) END,
        feature_partner_evidence_strong=CASE WHEN source.person->>'operatorGender'='female' THEN coalesce(f.feature_partner_evidence_strong,
            coalesce(source.features->>'partnerExclusionContext'='none' AND
                (source.features->>'marriageEvidence'='strong' OR source.features->>'partnerEvidence'='strong'),false)) END,
        one_line_overview=CASE WHEN source.person->>'operatorGender'='female'
            THEN coalesce(f.one_line_overview,source.features->>'oneLineOverview') END
    FROM (SELECT value AS person,value->'featurePayload'->'result'->'features' AS features
          FROM jsonb_array_elements(evidence->'people') WHERE value->>'operatorGender' IS NOT NULL) source
    WHERE (f.request_id,f.candidate_id)=(p_request,source.person->>'candidateId');
    GET DIAGNOSTICS matched=ROW_COUNT;
    IF matched<>changed THEN RAISE EXCEPTION 'PAID_BASIC_1939_REVIEW_EVIDENCE_INCOMPLETE'; END IF;

    INSERT INTO public.paid_basic_1939_review_applications(request_id,source_request_id,revision,bundle_version,source_digest)
    VALUES (p_request,scope.source_request_id,1,(evidence->>'bundleVersion')::integer,evidence->>'sourceDigest');
END;
$$;

CREATE FUNCTION public.paid_basic_1939_gender_review_for_batch_v1(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_envelope || coalesce((SELECT jsonb_build_object('paidGenderReview',jsonb_build_object(
        'rosterSize',37,'minimumDetermined',21,'retainedMediaReady',true,
        'decisions',coalesce((SELECT jsonb_object_agg(d.key,d.value) FROM jsonb_each(review.decisions) d
            WHERE EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') o
                WHERE o->>'candidateId'=d.key)),'{}'::jsonb)))
        FROM public.paid_basic_1939_review_applications a
        JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)
          =(a.source_request_id,a.revision,a.bundle_version)
        WHERE a.request_id=p_request AND public.paid_basic_1939_reused_feature_source_v1(p_request,a.source_request_id)
    ),'{}'::jsonb);
$$;

DO $migration$
DECLARE
    definition text:=pg_get_functiondef('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)'::regprocedure);
    fence constant text:='    SELECT COALESCE(';
    projection constant text:='public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))';
BEGIN
    IF cardinality(string_to_array(definition,fence))<>2 OR cardinality(string_to_array(definition,projection))<>2
       OR strpos(definition,'analysis_v2_assert_ai_scoring_stage_consumer')=0
       OR (strpos(definition,'analysis_v2_assert_result_job_fence')=0
           AND strpos(definition,'analysis_v2_assert_scoring_read_job_fence')=0) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PROFILE_READER_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(replace(definition,fence,$new$    IF p_job_key='coordinator:join:primary-evidence' THEN
        PERFORM public.apply_paid_basic_1939_successor_review_v1(p_request_id);
    END IF;
    SELECT COALESCE($new$),projection,'public.paid_basic_1939_gender_review_for_batch_v1(p_request_id,'||projection||')');
END;
$migration$;

REVOKE ALL ON FUNCTION public.apply_paid_basic_1939_successor_review_v1(uuid),
    public.paid_basic_1939_gender_review_for_batch_v1(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
