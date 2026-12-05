BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.enqueue_paid_basic_204532_media_successor_v1(
    p_order uuid,p_source uuid,p_provider_sha text,p_old_task_sha text,p_receipt_sha text,
    p_profile_sha text,p_media jsonb
) RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    original_id uuid;
    proof jsonb;
    admitted text;
    matched integer;
BEGIN
    SELECT r.id INTO STRICT original_id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.user_id,r.idempotency_key)=(o.user_id,'earlybird:'||o.id::text)
    WHERE o.id=p_order;
    proof:=public.paid_basic_204532_profile_source_v1(p_order,original_id,p_source);
    IF proof IS NULL OR proof->>'digest' IS DISTINCT FROM p_profile_sha
       OR jsonb_typeof(p_media) IS DISTINCT FROM 'array' OR jsonb_array_length(p_media)<>174
       OR EXISTS (SELECT FROM jsonb_array_elements(p_media) m
        WHERE jsonb_typeof(m) IS DISTINCT FROM 'object'
          OR (m->>'contentSha256'~'^[a-f0-9]{64}$' AND m->>'candidateId'~'^candidate:[a-f0-9]{40}$'
              AND m->>'stage' IN ('triage','feature_remainder') AND jsonb_typeof(m->'artifactKeys')='array'
              AND (m-ARRAY['contentSha256','candidateId','stage','artifactKeys'])='{}'::jsonb) IS NOT TRUE)
       OR (SELECT count(DISTINCT (m->>'candidateId',m->>'stage')) FROM jsonb_array_elements(p_media) m)<>174
    THEN RETURN 'blocked'; END IF;

    WITH expected AS MATERIALIZED (
        SELECT person->>'candidateId' AS candidate, 'triage' AS stage,
            person->'triageMember'->'result'->'analyzedSelectionIds' AS selections
        FROM jsonb_array_elements(proof->'people') person WHERE person->>'triageOperationKey' IS NOT NULL
        UNION ALL
        SELECT person->>'candidateId','feature_remainder',
            (SELECT jsonb_agg(selection.value ORDER BY selection.ordinality)
             FROM jsonb_array_elements_text(person->'featurePayload'->'result'->'analyzedSelectionIds')
                WITH ORDINALITY selection(value,ordinality)
             WHERE NOT (person->'triageMember'->'result'->'analyzedSelectionIds' ? selection.value))
        FROM jsonb_array_elements(proof->'people') person WHERE person->>'featureResultHash' IS NOT NULL
    )
    SELECT count(*) INTO matched
    FROM jsonb_array_elements(p_media) m
    JOIN expected e ON (e.candidate,e.stage)=(m->>'candidateId',m->>'stage')
    WHERE m->'artifactKeys'=(SELECT jsonb_agg(encode(sha256(convert_to(
        'analysis-v2-media-artifact-key:v1'||chr(10)||selection.value,'UTF8')),'hex') ORDER BY selection.ordinality)
        FROM jsonb_array_elements_text(e.selections) WITH ORDINALITY selection(value,ordinality));
    IF matched<>173 OR NOT EXISTS (
        SELECT FROM jsonb_array_elements(p_media) m JOIN jsonb_array_elements(proof->'people') person
          ON (person->>'candidateId',person->>'correction')=(m->>'candidateId','true')
        WHERE m->>'stage'='feature_remainder' AND jsonb_array_length(m->'artifactKeys')=6
          AND m->>'contentSha256'='ae8b5775b61ca18ec2390132a177b2796d2acb4b7bf576713e79697b3e4c72f1'
          AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(m->'artifactKeys') selected
            WHERE selected !~ '^[a-f0-9]{64}$')
    ) THEN RETURN 'blocked'; END IF;

    admitted:=public.enqueue_paid_basic_204532_archive_successor_v1(p_order,p_source,p_provider_sha,p_old_task_sha,p_receipt_sha,
        encode(sha256(convert_to(p_media::text,'UTF8')),'hex'));
    IF admitted<>'admission_pending' THEN RETURN admitted; END IF;
    UPDATE public.paid_basic_204532_archive_enrollments e
    SET marker=e.marker||jsonb_build_object('profileDigest',p_profile_sha,'profileMedia',p_media,
        'correction',(SELECT jsonb_build_object('jobKey',person->>'jobKey','operationKey',person->>'featureOperationKey')
            FROM jsonb_array_elements(proof->'people') person WHERE person->>'correction'='true'))
    WHERE (e.order_id,e.source_request_id)=(p_order,p_source);
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_204532_MEDIA_ENROLLMENT_MISSING'; END IF;
    RETURN admitted;
END;
$$;

CREATE FUNCTION public.paid_basic_204532_feature_correction_allowed_v1(p_request uuid,p_job text,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request) s
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status,j.claim_workload_role,j.claim_contract_version)
            =(p_request,p_job,'processing','paid',2)
        WHERE j.lease_expires_at>statement_timestamp() AND p_job~'^track:profile-ai:batch:[0-5]$'
          AND (s.marker->'correction'->>'jobKey',s.marker->'correction'->>'operationKey')=(p_job,p_operation)
          AND encode(sha256(convert_to(p_operation,'UTF8')),'hex')
            ='6b108715850e13605d6d2ca1a73731ff64bc970c42e6cd77a7f91455790ceacf'
    );
$$;

CREATE FUNCTION public.load_paid_basic_204532_profile_worker_v1(p_request uuid,p_job text,p_claim uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    scope record;
    job public.analysis_pipeline_jobs%ROWTYPE;
    operation record;
    prior public.analysis_v2_scheduler_operations%ROWTYPE;
    proof jsonb;
    people jsonb;
    media jsonb;
    batch_no integer;
    batch_count integer;
BEGIN
    SELECT * INTO STRICT scope FROM public.paid_basic_204532_archive_scope_v1(p_request);
    SELECT * INTO STRICT job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.lease_token)=(p_request,p_job,p_claim);
    IF (job.status,job.claim_workload_role,job.claim_contract_version) IS DISTINCT FROM ('processing','paid',2)
       OR job.lease_expires_at<=statement_timestamp() OR p_job !~ '^track:profile-ai:batch:[0-5]$'
    THEN RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_CLAIM_INVALID'; END IF;
    job:=public.analysis_v2_assert_result_job_fence(p_request,p_job,p_claim,job.input_hash);
    batch_no:=split_part(p_job,':',4)::integer;
    SELECT t.item_count INTO batch_count FROM public.analysis_v2_dag_batch_topology t
    JOIN public.analysis_v2_dag_batch_topology old ON (old.request_id,old.topology_kind,old.batch,old.input_hash,old.item_count)
       =(scope.source_request_id,t.topology_kind,t.batch,t.input_hash,t.item_count)
    WHERE (t.request_id,t.topology_kind,t.batch)=(p_request,'profile',batch_no);
    proof:=public.paid_basic_204532_profile_source_v1(scope.order_id,scope.original_request_id,scope.source_request_id);
    SELECT jsonb_agg(person) INTO people FROM jsonb_array_elements(proof->'people') person WHERE person->>'jobKey'=p_job;
    IF proof IS NULL OR proof->>'digest' IS DISTINCT FROM scope.marker->>'profileDigest'
       OR encode(sha256(convert_to((scope.marker->'profileMedia')::text,'UTF8')),'hex')
             IS DISTINCT FROM scope.marker->>'mediaDigest'
       OR batch_count IS DISTINCT FROM (CASE WHEN batch_no=5 THEN 1 ELSE 30 END)
       OR jsonb_array_length(people) IS DISTINCT FROM batch_count
    THEN RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_PROOF_DRIFT'; END IF;

    FOR operation IN
        SELECT 'genderTriage' AS stage,person->>'triageOperationKey' AS key,
            (person->>'triageSourceAttempt')::smallint AS attempt,scope.source_request_id AS source_id,
            jsonb_agg(person->'triageMember' ORDER BY person->'triageMember'->>'accountId') AS payload
        FROM jsonb_array_elements(people) person WHERE person->>'triageOperationKey' IS NOT NULL GROUP BY 2,3
        UNION ALL
        SELECT 'featureAnalysis',person->>'featureOperationKey',(person->>'featureSourceAttempt')::smallint,
            (person->>'featureSourceRequestId')::uuid,person->'featurePayload'
        FROM jsonb_array_elements(people) person WHERE person->>'featureResultHash' IS NOT NULL
    LOOP
        SELECT * INTO STRICT prior FROM public.analysis_v2_scheduler_operations s
        WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=(operation.source_id,p_job,operation.key,operation.stage,'ready');
        IF operation.payload IS DISTINCT FROM (CASE WHEN operation.stage='genderTriage' THEN
            (SELECT jsonb_agg(member ORDER BY member->>'accountId') FROM jsonb_array_elements(prior.result_json->'results') member)
            ELSE prior.result_json END)
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_SCHEDULER_PAYLOAD_DRIFT'; END IF;
        INSERT INTO public.analysis_v2_scheduler_operations (
            request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,result_json,completed_at
        ) VALUES (p_request,p_job,operation.key,operation.stage,'ready',p_claim,job.lease_expires_at,prior.result_json,clock_timestamp())
        ON CONFLICT (request_id,operation_key) DO NOTHING;
        INSERT INTO public.paid_coupon_ai_result_reuses(request_id,operation_key,source_request_id,source_attempt)
        VALUES (p_request,operation.key,operation.source_id,operation.attempt) ON CONFLICT (request_id,operation_key) DO NOTHING;
        IF NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
            JOIN public.paid_coupon_ai_result_reuses reused USING(request_id,operation_key)
            WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status,s.result_json,reused.source_request_id,reused.source_attempt)
                =(p_request,p_job,operation.key,operation.stage,'ready',prior.result_json,operation.source_id,operation.attempt))
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_SCHEDULER_REUSE_CONFLICT'; END IF;
    END LOOP;

    SELECT coalesce(jsonb_agg(m),'[]'::jsonb) INTO media FROM jsonb_array_elements(scope.marker->'profileMedia') m
    WHERE EXISTS (SELECT FROM jsonb_array_elements(people) p WHERE p->>'candidateId'=m->>'candidateId');
    RETURN jsonb_build_object('sourceRequestId',scope.source_request_id,'revisions',media,
        'triage',(SELECT coalesce(jsonb_agg(jsonb_build_object('accountId',p->'triageMember'->>'accountId',
            'operationKey',p->>'triageOperationKey','artifactKeys',m->'artifactKeys')),'[]'::jsonb)
          FROM jsonb_array_elements(people) p JOIN jsonb_array_elements(media) m
            ON (p->>'candidateId','triage')=(m->>'candidateId',m->>'stage')),
        'freshProfileResolverCandidates','[]'::jsonb,
        'retainedUnavailableCandidates',(SELECT coalesce(jsonb_agg(p->>'candidateId'),'[]'::jsonb)
            FROM jsonb_array_elements(people) p WHERE p->>'triageOperationKey' IS NULL),
        'retainedFeatureOperations',(SELECT coalesce(jsonb_object_agg(p->>'candidateId',p->'featureOperationKey'),'{}'::jsonb)
            FROM jsonb_array_elements(people) p WHERE p->>'triageOperationKey' IS NOT NULL),
        'retainedSignedFemaleMedia',(SELECT coalesce(jsonb_agg(p->>'candidateId'),'[]'::jsonb)
            FROM jsonb_array_elements(people) p WHERE p->>'signedGender'='female'))
        || coalesce((SELECT jsonb_build_object('retainedFeatureCorrection',jsonb_build_object(
            'candidateId',p->>'candidateId','operationKey',p->>'featureOperationKey'))
            FROM jsonb_array_elements(people) p WHERE p->>'correction'='true'),'{}'::jsonb);
END;
$$;

CREATE TABLE public.paid_basic_204532_review_applications (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE,
    revision integer NOT NULL CHECK (revision=2),
    bundle_version integer NOT NULL,
    profile_digest text NOT NULL CHECK (profile_digest~'^[a-f0-9]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (source_request_id,revision)
        REFERENCES public.analysis_v2_paid_gender_reviews(request_id,revision) ON DELETE RESTRICT
);
ALTER TABLE public.paid_basic_204532_review_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_204532_review_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_204532_review_applications FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.apply_paid_basic_204532_successor_review_v1(p_request uuid)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    scope record;
    proof jsonb;
    matched integer;
    published_women integer;
BEGIN
    IF NOT public.paid_basic_204532_archive_was_registered_v1(p_request) THEN RETURN; END IF;
    SELECT * INTO STRICT scope FROM public.paid_basic_204532_archive_scope_v1(p_request);
    IF EXISTS (SELECT FROM public.paid_basic_204532_review_applications a WHERE a.request_id=p_request
        AND (a.source_request_id,a.revision,a.bundle_version,a.profile_digest)
          =(scope.source_request_id,scope.review_revision,scope.bundle_version,scope.marker->>'profileDigest')) THEN RETURN; END IF;
    proof:=public.paid_basic_204532_profile_source_v1(scope.order_id,scope.original_request_id,scope.source_request_id);
    IF proof IS NULL OR proof->>'digest' IS DISTINCT FROM scope.marker->>'profileDigest' THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_PROOF_DRIFT';
    END IF;

    WITH completed AS MATERIALIZED (
        SELECT j.job_key,c.batch_key,member.outcome
        FROM public.analysis_v2_ai_scoring_stage_checkpoints c
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status)
            =(c.request_id,'track:profile-ai:batch:'||c.batch_key,'completed')
        CROSS JOIN LATERAL jsonb_array_elements(c.payload->'outcomes') member(outcome)
        WHERE (c.request_id,c.stage_kind)=(p_request,'profile_ai_batch')
    ), checked AS MATERIALIZED (
        SELECT f.candidate_id,person->>'signedGender' AS gender,
            completed.outcome->'feature'->'features' AS features,
            EXISTS (SELECT FROM public.analysis_v2_media_artifacts a
                WHERE (a.request_id,a.registration_job_key,a.artifact_kind)=(p_request,completed.job_key,'media_bundle')
                  AND a.deleted_at IS NULL AND a.expires_at>statement_timestamp()
                  AND a.artifact_key=encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||
                    (f.media_context->>'bundleId'),'UTF8')),'hex')) AS has_media
        FROM jsonb_array_elements(proof->'people') person
        JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id,f.instagram_id)
            =(p_request,person->>'candidateId',person->>'username')
        JOIN completed ON (completed.job_key,completed.batch_key,completed.outcome->>'candidateId',completed.outcome->>'instagramId')
            =(person->>'jobKey',f.batch,f.candidate_id,f.instagram_id)
        WHERE (f.gender_operation_key,f.gender_result_hash,f.feature_operation_key)
            IS NOT DISTINCT FROM (person->>'triageOperationKey',person->>'triageResultHash',person->>'featureOperationKey')
          AND (completed.outcome->>'genderOperationKey',completed.outcome->>'genderResultHash',
            completed.outcome->>'featureOperationKey',completed.outcome->>'featureResultHash')
            IS NOT DISTINCT FROM (f.gender_operation_key::text,f.gender_result_hash::text,f.feature_operation_key::text,f.feature_result_hash::text)
          AND CASE WHEN person->>'correction'='true' THEN EXISTS (
            SELECT FROM public.analysis_v2_ai_result_checkpoints result
            JOIN public.analysis_v2_ai_attempts attempt
              ON (attempt.request_id,attempt.job_key,attempt.operation_key,attempt.stage,
                  attempt.attempt,attempt.reservation_token)
               =(result.request_id,result.job_key,result.operation_key,result.stage,
                  result.attempt,result.reservation_token)
            JOIN public.vertex_ai_budget_reservations ledger
              ON (ledger.order_id,ledger.run_id,ledger.operation_key,ledger.attempt,ledger.model_name,ledger.model_location)
               =(scope.order_id::text,result.request_id::text,result.operation_key,result.attempt,attempt.model_name,attempt.location)
            WHERE (result.request_id,result.job_key,result.operation_key,result.stage,result.result_hash,result.source,result.attempt)
                 =(p_request,completed.job_key,f.feature_operation_key,'featureAnalysis',f.feature_result_hash,'generated',1)
              AND result.result_json=completed.outcome->'feature'->'features'
              AND (attempt.status,attempt.finish_reason,attempt.usage_complete)=('success','STOP',true)
              AND (ledger.state,ledger.usage_unknown,ledger.actual_cost_usd)=('settled',false,attempt.metered_estimated_cost_usd)
          ) ELSE f.feature_result_hash IS NOT DISTINCT FROM person->>'featureResultHash'
            AND (f.feature_operation_key IS NULL OR (
                completed.outcome->'feature'=person->'featurePayload'->'result'
                AND public.analysis_v2_feature_reuse_matches(p_request,completed.job_key,f.feature_operation_key,
                    'featureAnalysis',f.feature_result_hash,ARRAY[]::uuid[])))
          END
    )
    SELECT count(*),count(*) FILTER (WHERE gender='female' AND has_media
        AND public.analysis_v2_result_valid_public_copy(features->>'oneLineOverview',180))
    INTO matched,published_women FROM checked;
    IF (matched,published_women)<>(151,43)
       OR (SELECT count(*) FROM public.analysis_v2_candidate_feature_rows WHERE request_id=p_request)<>151 THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_SIGNED_REVIEW_INCOMPLETE';
    END IF;

    UPDATE public.analysis_v2_candidate_feature_rows f
    SET terminal_classification=CASE p.person->>'signedGender'
           WHEN 'female' THEN 'verified_female'
           WHEN 'male' THEN 'verified_non_female'
           WHEN 'unknown' THEN CASE WHEN f.terminal_classification IN ('unavailable','media_unavailable')
               THEN f.terminal_classification ELSE 'unresolved' END END,
        classification_source='manual_review',
        appearance_grade=CASE WHEN p.person->>'signedGender'='female' THEN (p.features->>'appearanceGrade')::smallint END,
        exposure_score=CASE WHEN p.person->>'signedGender'='female' THEN (p.features->>'exposureScore')::smallint END,
        is_business_account=CASE WHEN p.person->>'signedGender'='female' THEN coalesce(f.is_business_account,
            coalesce(p.person->>'accountContext' IN ('individual_creator','official_group_or_brand'),false)) END,
        feature_partner_evidence_strong=CASE WHEN p.person->>'signedGender'='female' THEN coalesce(f.feature_partner_evidence_strong,
            coalesce(p.features->>'partnerExclusionContext'='none' AND
                (p.features->>'marriageEvidence'='strong' OR p.features->>'partnerEvidence'='strong'),false)) END,
        one_line_overview=CASE WHEN p.person->>'signedGender'='female' THEN p.features->>'oneLineOverview' END
    FROM (SELECT person.value AS person,outcome.value->'feature'->'features' AS features
        FROM jsonb_array_elements(proof->'people') person
        JOIN public.analysis_v2_ai_scoring_stage_checkpoints c ON (c.request_id,c.stage_kind,'track:profile-ai:batch:'||c.batch_key)
            =(p_request,'profile_ai_batch',person.value->>'jobKey')
        CROSS JOIN LATERAL jsonb_array_elements(c.payload->'outcomes') outcome
        WHERE outcome.value->>'candidateId'=person.value->>'candidateId') p
    WHERE (f.request_id,f.candidate_id)=(p_request,p.person->>'candidateId')
      AND NOT (p.person->>'signedGender'='male' AND f.terminal_classification IN ('unavailable','media_unavailable'));
    INSERT INTO public.paid_basic_204532_review_applications(request_id,source_request_id,revision,bundle_version,profile_digest)
    VALUES (p_request,scope.source_request_id,scope.review_revision,scope.bundle_version,proof->>'digest');
END;
$$;

CREATE FUNCTION public.paid_basic_204532_review_for_batch_v1(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_envelope || coalesce((SELECT jsonb_build_object('paidGenderReview',jsonb_build_object(
        'rosterSize',151,'minimumDetermined',84,'retainedMediaReady',true,'retainedFirstFollowups',true,
        'decisions',(SELECT jsonb_object_agg(candidate.candidate_id,
            coalesce(review.decisions->>candidate.candidate_id,candidate.final_gender_output,'unknown'))
            FROM public.analysis_order_audit_candidates candidate
            WHERE (candidate.request_id,candidate.version)=(a.source_request_id,a.bundle_version)
              AND EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') outcome
                WHERE outcome->>'candidateId'=candidate.candidate_id))))
        FROM public.paid_basic_204532_review_applications a
        JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)
          =(a.source_request_id,a.revision,a.bundle_version)
        WHERE a.request_id=p_request),'{}'::jsonb);
$$;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       '    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN',
       $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        RETURN public.load_paid_basic_204532_profile_worker_v1(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN$new$),
      ('public.analysis_v2_feature_reuse_matches(uuid,text,text,text,text,uuid[])',
       $old$OR (p_stage='featureAnalysis' AND EXISTS (SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request_id) proof
                   WHERE proof.source_request_id=reuse.source_request_id))$old$,
       $new$OR (p_stage='featureAnalysis' AND EXISTS (SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request_id) proof
                   WHERE proof.source_request_id=reuse.source_request_id))
              OR (p_stage IN ('genderTriage','featureAnalysis') AND EXISTS (
                SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request_id) proof
                WHERE reuse.source_request_id IN (proof.source_request_id,proof.original_request_id)))$new$),
      ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
       '        PERFORM public.apply_paid_basic_233538_successor_review_v1(p_request_id);',
       $new$        PERFORM public.apply_paid_basic_233538_successor_review_v1(p_request_id);
        PERFORM public.apply_paid_basic_204532_successor_review_v1(p_request_id);$new$),
      ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
       'public.paid_basic_233538_gender_review_for_batch_v1(p_request_id,public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint)))',
       'public.paid_basic_204532_review_for_batch_v1(p_request_id,public.paid_basic_233538_gender_review_for_batch_v1(p_request_id,public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))))'),
      ('public.analysis_v2_populate_result_gender_stats()',
       '        SELECT CASE',
       $new$        SELECT CASE
            WHEN raw.terminal_classification IN ('unavailable','media_unavailable')
                 AND EXISTS (
                     SELECT FROM public.paid_basic_204532_review_applications archive
                     JOIN public.analysis_v2_paid_gender_reviews original
                       ON (original.request_id,original.revision,original.bundle_version)
                        =(archive.source_request_id,archive.revision,archive.bundle_version)
                     WHERE archive.request_id=raw.request_id AND original.decisions->>raw.candidate_id='male'
                 ) THEN 'verified_non_female'$new$)
    ) AS patches(routine,previous,replacement) LOOP
        definition:=pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition,patch.previous))<>2 THEN
           RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_ROUTINE_DRIFT %',patch.routine;
        END IF;
        EXECUTE replace(definition,patch.previous,patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.enqueue_paid_basic_204532_media_successor_v1(uuid,uuid,text,text,text,text,jsonb),
    public.paid_basic_204532_feature_correction_allowed_v1(uuid,text,text),
    public.load_paid_basic_204532_profile_worker_v1(uuid,text,uuid),
    public.apply_paid_basic_204532_successor_review_v1(uuid),
    public.paid_basic_204532_review_for_batch_v1(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
