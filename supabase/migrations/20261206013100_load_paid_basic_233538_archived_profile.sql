BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.rehydrate_paid_basic_233538_profile_batch_v1(
    p_order uuid,p_source uuid,p_successor uuid,p_job text,p_claim uuid,p_input_hash text,p_source_digest text
) RETURNS integer LANGUAGE plpgsql SET search_path='' SET TimeZone = 'UTC' AS $$
DECLARE
    evidence jsonb;
    batch_number integer;
    batch_people jsonb;
    expected_size integer;
    wanted_count integer;
    operation record;
    prior public.analysis_v2_scheduler_operations%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
BEGIN
    IF p_source IS NOT DISTINCT FROM p_successor OR coalesce(p_job,'')!~'^track:profile-ai:batch:[0-9]{1,2}$'
       OR coalesce(p_source_digest,'')!~'^[a-f0-9]{64}$' THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_PROFILE_REPLAY_INVALID';
    END IF;
    evidence:=public.load_paid_basic_233538_retained_source_v1(p_order,p_source);
    IF evidence->>'sourceDigest' IS DISTINCT FROM p_source_digest THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_SOURCE_DIGEST_DRIFT';
    END IF;

    job:=public.analysis_v2_assert_result_job_fence(p_successor,p_job,p_claim,p_input_hash);
    IF (job.claim_workload_role,job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2) OR NOT EXISTS (
        SELECT FROM public.paid_basic_233538_replay_scope_v1(p_successor) scope
        WHERE (scope.order_id,scope.source_request_id,scope.marker->>'sourceDigest')=(p_order,p_source,p_source_digest)
    ) THEN RAISE EXCEPTION 'PAID_BASIC_233538_SUCCESSOR_FENCE_INVALID'; END IF;

    batch_number:=split_part(p_job,':',4)::integer;
    SELECT current_batch.item_count INTO expected_size
    FROM public.analysis_v2_dag_batch_topology current_batch
    JOIN public.analysis_v2_dag_batch_topology old_batch
      ON (old_batch.request_id,old_batch.topology_kind,old_batch.batch,old_batch.input_hash,old_batch.item_count)
       =(p_source,current_batch.topology_kind,current_batch.batch,current_batch.input_hash,current_batch.item_count)
    WHERE (current_batch.request_id,current_batch.topology_kind,current_batch.batch)=(p_successor,'profile',batch_number);
    SELECT jsonb_agg(value) INTO batch_people FROM jsonb_array_elements(evidence->'people')
    WHERE value->>'jobKey'=p_job;
    IF expected_size IS NULL OR expected_size<=0 OR jsonb_array_length(batch_people) IS DISTINCT FROM expected_size THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_PROFILE_TOPOLOGY_DRIFT';
    END IF;

    wanted_count:=0;
    FOR operation IN
        SELECT 'genderTriage' AS stage,b.value->>'triageOperationKey' AS key,
            (b.value->>'triageSourceAttempt')::smallint AS attempt,
            jsonb_agg(b.value->'triageMember' ORDER BY b.value->'triageMember'->>'accountId') AS payload
        FROM jsonb_array_elements(batch_people) b(value) WHERE b.value->>'triageOperationKey' IS NOT NULL GROUP BY 2,3
        UNION ALL
        SELECT 'featureAnalysis',b.value->>'featureOperationKey',(b.value->>'featureSourceAttempt')::smallint,b.value->'featurePayload'
        FROM jsonb_array_elements(batch_people) b(value) WHERE b.value->>'featureOperationKey' IS NOT NULL
    LOOP
        SELECT * INTO STRICT prior FROM public.analysis_v2_scheduler_operations s
        WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=(p_source,p_job,operation.key,operation.stage,'ready');
        IF operation.payload IS DISTINCT FROM (CASE WHEN operation.stage='genderTriage' THEN
            (SELECT jsonb_agg(member ORDER BY member->>'accountId') FROM jsonb_array_elements(prior.result_json->'results') member)
            ELSE prior.result_json END) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_OPERATION_PAYLOAD_DRIFT';
        END IF;
        INSERT INTO public.analysis_v2_scheduler_operations (
            request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,result_json,completed_at
        ) VALUES (p_successor,p_job,operation.key,operation.stage,'ready',p_claim,job.lease_expires_at,prior.result_json,clock_timestamp())
        ON CONFLICT (request_id,operation_key) DO NOTHING;
        IF NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations existing
            WHERE (existing.request_id,existing.job_key,existing.operation_key,existing.stage,existing.status,existing.result_json)
              =(p_successor,p_job,operation.key,operation.stage,'ready',prior.result_json)) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_SUCCESSOR_OPERATION_CONFLICT';
        END IF;
        INSERT INTO public.paid_coupon_ai_result_reuses(request_id,operation_key,source_request_id,source_attempt)
        VALUES (p_successor,operation.key,p_source,operation.attempt) ON CONFLICT (request_id,operation_key) DO NOTHING;
        IF NOT EXISTS (SELECT FROM public.paid_coupon_ai_result_reuses saved
            WHERE (saved.request_id,saved.operation_key,saved.source_request_id,saved.source_attempt)
              =(p_successor,operation.key,p_source,operation.attempt)) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_SUCCESSOR_ATTEMPT_CONFLICT';
        END IF;
        wanted_count:=wanted_count+1;
    END LOOP;
    IF job.lease_expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'ANALYSIS_V2_RESULT_FENCE_MISMATCH'; END IF;
    RETURN wanted_count;
END;
$$;

CREATE FUNCTION public.load_paid_basic_233538_profile_worker_v1(p_request uuid,p_job text,p_claim uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    scope record;
    input_hash text;
    media jsonb;
    evidence jsonb;
    people jsonb;
    triage jsonb;
    feature_operations jsonb;
    signed_women jsonb;
    manual_male text;
BEGIN
    SELECT * INTO scope FROM public.paid_basic_233538_replay_scope_v1(p_request);
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_233538_ARCHIVE_SCOPE_INVALID'; END IF;
    SELECT j.input_hash INTO STRICT input_hash FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.lease_token)=(p_request,p_job,p_claim) AND j.lease_expires_at>clock_timestamp();
    evidence:=public.load_paid_basic_233538_retained_source_v1(scope.order_id,scope.source_request_id);
    IF evidence->>'sourceDigest' IS DISTINCT FROM scope.marker->>'sourceDigest' THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_SOURCE_DIGEST_DRIFT';
    END IF;
    PERFORM public.rehydrate_paid_basic_233538_profile_batch_v1(scope.order_id,scope.source_request_id,p_request,
        p_job,p_claim,input_hash,scope.marker->>'sourceDigest');
    SELECT jsonb_agg(person) INTO people FROM jsonb_array_elements(evidence->'people') person WHERE person->>'jobKey'=p_job;
    SELECT jsonb_agg(revision) INTO media FROM public.earlybird_vertex_incident_checkpoint_recoveries archive
    CROSS JOIN LATERAL jsonb_array_elements(archive.media_manifest) revision
    WHERE archive.order_id=scope.order_id AND EXISTS (SELECT FROM jsonb_array_elements(people) p
        WHERE p->>'candidateId'=revision->>'candidateId');
    SELECT jsonb_agg(jsonb_build_object('accountId',person->'triageMember'->>'accountId',
        'operationKey',person->>'triageOperationKey','artifactKeys',revision->'artifactKeys')) INTO triage
    FROM jsonb_array_elements(people) person JOIN jsonb_array_elements(media) revision
      ON (revision->>'candidateId',revision->>'stage')=(person->>'candidateId','triage');
    SELECT coalesce(jsonb_object_agg(person->>'candidateId',person->'featureOperationKey'),'{}'::jsonb)
    INTO feature_operations FROM jsonb_array_elements(people) person WHERE person->>'manualOnly'='false';
    SELECT coalesce(jsonb_agg(person->>'candidateId'),'[]'::jsonb) INTO signed_women
    FROM jsonb_array_elements(people) person WHERE person->>'operatorGender'='female';
    SELECT person->>'candidateId' INTO STRICT manual_male
    FROM jsonb_array_elements(people) person WHERE person->>'manualOnly'='true' AND person->>'operatorGender'='male';
    RETURN jsonb_build_object('sourceRequestId',scope.source_request_id,'revisions',media,'triage',triage,
        'freshProfileResolverCandidates','[]'::jsonb,'retainedFeatureOperations',feature_operations,
        'retainedSignedFemaleMedia',signed_women,'retainedManualMaleWithoutModel',manual_male);
END;
$$;

CREATE TABLE public.paid_basic_233538_review_applications (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE,
    revision integer NOT NULL CHECK (revision=1),
    bundle_version integer NOT NULL,
    source_digest text NOT NULL CHECK (source_digest~'^[a-f0-9]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (source_request_id,revision)
        REFERENCES public.analysis_v2_paid_gender_reviews(request_id,revision) ON DELETE CASCADE
);
ALTER TABLE public.paid_basic_233538_review_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_233538_review_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_233538_review_applications FROM PUBLIC,anon,authenticated,service_role;

-- Invoked after the normal result job fence, only by the first join reader.
CREATE FUNCTION public.apply_paid_basic_233538_successor_review_v1(p_request uuid)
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
    JOIN LATERAL public.paid_basic_233538_replay_scope_v1(p_request) proof ON paid.id=proof.order_id
    JOIN public.analysis_requests original ON original.id=proof.source_request_id
    WHERE paid.result_request_id=p_request;
    IF NOT FOUND THEN RETURN; END IF;
    evidence:=public.load_paid_basic_233538_retained_source_v1(scope.order_id,scope.source_request_id);
    IF evidence IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_233538_SOURCE_DIGEST_DRIFT'; END IF;
    IF EXISTS (SELECT FROM public.paid_basic_233538_review_applications WHERE request_id=p_request) THEN
        IF NOT EXISTS (SELECT FROM public.paid_basic_233538_review_applications current_review
            WHERE (current_review.request_id,current_review.source_request_id,current_review.revision,
                current_review.bundle_version,current_review.source_digest)
              =(p_request,scope.source_request_id,1,(evidence->>'bundleVersion')::integer,evidence->>'sourceDigest')) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_REVIEW_DRIFT';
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
          AND CASE c.outcome->>'status'
                WHEN 'fetch_unavailable' THEN 'unavailable'
                WHEN 'analysis_unavailable' THEN 'unavailable'
                ELSE c.outcome->>'status'
              END=f.terminal_classification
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
    IF (matched,female,male,unknown,invalid)<>(19,5,14,0,0) OR changed=0
       OR (SELECT count(*) FROM public.analysis_v2_candidate_feature_rows WHERE request_id=p_request)<>19 THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_REVIEW_EVIDENCE_INCOMPLETE';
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
    WHERE (f.request_id,f.candidate_id)=(p_request,source.person->>'candidateId')
      AND source.person->>'manualOnly'='false';
    GET DIAGNOSTICS matched=ROW_COUNT;
    IF matched<>changed-1 THEN RAISE EXCEPTION 'PAID_BASIC_233538_REVIEW_EVIDENCE_INCOMPLETE'; END IF;

    INSERT INTO public.paid_basic_233538_review_applications(request_id,source_request_id,revision,bundle_version,source_digest)
    VALUES (p_request,scope.source_request_id,1,(evidence->>'bundleVersion')::integer,evidence->>'sourceDigest');
END;
$$;

CREATE FUNCTION public.paid_basic_233538_gender_review_for_batch_v1(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_envelope || coalesce((SELECT jsonb_build_object('paidGenderReview',jsonb_build_object(
        'rosterSize',19,'minimumDetermined',11,'retainedMediaReady',true,
        'decisions',coalesce((SELECT jsonb_object_agg(d.key,d.value) FROM jsonb_each(review.decisions) d
            WHERE EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') o
                WHERE o->>'candidateId'=d.key)),'{}'::jsonb)))
        FROM public.paid_basic_233538_review_applications a
        JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)
          =(a.source_request_id,a.revision,a.bundle_version)
        WHERE a.request_id=p_request AND EXISTS (SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request) proof
            WHERE proof.source_request_id=a.source_request_id)
    ),'{}'::jsonb);
$$;

DO $migration$
DECLARE
    target record;
    definition text;
BEGIN
    FOR target IN SELECT * FROM (VALUES
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       '    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN',
       $new$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN
        RETURN public.load_paid_basic_233538_profile_worker_v1(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN$new$),
      ('public.analysis_v2_feature_reuse_matches(uuid,text,text,text,text,uuid[])',
       'OR (p_stage=''featureAnalysis'' AND public.paid_basic_1939_reused_feature_source_v1(p_request_id,reuse.source_request_id))',
       $new$OR (p_stage='featureAnalysis' AND public.paid_basic_1939_reused_feature_source_v1(p_request_id,reuse.source_request_id))
              OR (p_stage='featureAnalysis' AND EXISTS (SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request_id) proof
                   WHERE proof.source_request_id=reuse.source_request_id))$new$),
      ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
       $old$        PERFORM public.apply_paid_basic_1939_successor_review_v1(p_request_id);$old$,
       $new$        PERFORM public.apply_paid_basic_1939_successor_review_v1(p_request_id);
        PERFORM public.apply_paid_basic_233538_successor_review_v1(p_request_id);$new$),
      ('public.analysis_v2_populate_result_gender_stats()',
       '        SELECT CASE',
       $new$        SELECT CASE
            WHEN raw.terminal_classification IN ('unavailable','media_unavailable')
                 AND EXISTS (
                     SELECT FROM public.paid_basic_233538_review_applications archive
                     JOIN public.analysis_v2_paid_gender_reviews original
                       ON (original.request_id,original.revision,original.bundle_version)
                        =(archive.source_request_id,archive.revision,archive.bundle_version)
                     WHERE archive.request_id=raw.request_id
                       AND original.decisions->>raw.candidate_id='male'
                 ) THEN 'verified_non_female'$new$),
      ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
       'public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))',
       'public.paid_basic_233538_gender_review_for_batch_v1(p_request_id,public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint)))')
    ) AS t(routine, prior, replacement) LOOP
       definition:=pg_get_functiondef(target.routine::regprocedure);
       IF cardinality(string_to_array(definition,target.prior))<>2 THEN
           RAISE EXCEPTION 'PAID_BASIC_233538_PROFILE_ROUTINE_DRIFT %',target.routine;
       END IF;
       EXECUTE replace(definition,target.prior,target.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.rehydrate_paid_basic_233538_profile_batch_v1(uuid,uuid,uuid,text,uuid,text,text),
    public.load_paid_basic_233538_profile_worker_v1(uuid,text,uuid),
    public.apply_paid_basic_233538_successor_review_v1(uuid),
    public.paid_basic_233538_gender_review_for_batch_v1(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
