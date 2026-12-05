BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

-- Expand and validate retained responses once before joining them to the signed roster.
-- The sealed witness format and source-attempt constraints are unchanged.
CREATE OR REPLACE FUNCTION public.paid_basic_204532_profile_source_v1(p_order uuid,p_original uuid,p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    WITH source AS MATERIALIZED (
        SELECT g.revision,g.bundle_version,g.decisions
        FROM public.analysis_v2_paid_gender_reviews g
        WHERE (g.request_id,g.revision)=(p_source,2)
          AND public.paid_basic_204532_source_proof_v1(p_order,p_original,p_source) IS NOT NULL
    ), roster AS MATERIALIZED (
        SELECT c.*,source.decisions->>c.candidate_id AS decision,
            coalesce(source.decisions->>c.candidate_id,c.final_gender_output,'unknown') AS signed_gender,
            'track:profile-ai:batch:'||((row_number() OVER (ORDER BY c.mutual_ordinal)-1)/30) AS expected_job
        FROM source JOIN public.analysis_order_audit_candidates c
          ON (c.request_id,c.version)=(p_source,source.bundle_version)
        WHERE NOT c.is_private AND c.mutual_ordinal IS NOT NULL
          AND c.candidate_id=public.analysis_v2_result_candidate_id(c.username)
    ), missing AS MATERIALIZED (
        SELECT r.candidate_id,row_number() OVER (ORDER BY r.mutual_ordinal) AS slot
        FROM roster r
        WHERE r.decision='female' AND r.gender_operation_key IS NULL AND r.feature_operation_key IS NULL
          AND NOT EXISTS (SELECT FROM public.analysis_order_audit_candidates prior
              WHERE prior.candidate_id=r.candidate_id AND prior.request_id IN (p_original,p_source)
                AND (prior.gender_operation_key IS NOT NULL OR prior.feature_operation_key IS NOT NULL
                  OR prior.gender_resolution_operation_key IS NOT NULL OR prior.partner_safety_operation_key IS NOT NULL))
    ), exact AS MATERIALIZED (
        SELECT a.request_id,a.job_key,a.operation_key,a.stage,a.attempt,a.status,a.media_count,s.result_json
        FROM public.analysis_v2_ai_attempts a
        JOIN public.vertex_ai_budget_reservations b
          ON (b.order_id,b.run_id,b.operation_key,b.attempt,b.model_name,b.model_location)
           =(p_order::text,a.request_id::text,a.operation_key,a.attempt,a.model_name,a.location)
        LEFT JOIN public.analysis_v2_scheduler_operations s
          ON (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=(a.request_id,a.job_key,a.operation_key,a.stage,'ready')
         AND s.result_json->>'operationKey'=s.operation_key AND a.terminalized_at<=s.completed_at
        WHERE a.request_id IN (p_original,p_source) AND a.job_key~'^track:profile-ai:batch:[0-5]$'
          AND a.stage IN ('genderTriage','featureAnalysis')
          AND a.finish_reason='STOP' AND a.usage_complete AND a.terminalized_at IS NOT NULL
          AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd=a.metered_estimated_cost_usd
          AND (a.status='success' OR (a.status='response_rejected' AND a.stage='featureAnalysis'))
    ), triage_members AS MATERIALIZED (
        SELECT x.job_key,x.operation_key,x.attempt,part.member,
            public.analysis_v2_ai_canonical_json_text(part.member->'result'->'assessment') AS canonical
        FROM exact x CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.result_json->'results')='array'
            THEN x.result_json->'results' ELSE '[]'::jsonb END) part(member)
        WHERE (x.request_id,x.stage,x.status)=(p_source,'genderTriage','success')
          AND part.member->>'source'='checkpoint' AND part.member->>'accountId'~'^account:[a-f0-9]{64}$'
    ), features AS MATERIALIZED (
        SELECT x.*,CASE WHEN x.result_json->>'source'='checkpoint' THEN
            public.analysis_v2_valid_ai_result_envelope(x.result_json->'result'->'features',
                public.analysis_v2_ai_canonical_json_text(x.result_json->'result'->'features'),x.result_json->>'resultHash')
            AND (x.status='success' OR public.analysis_v2_has_repaired_feature_lineage_v1(
                x.request_id,x.job_key,x.operation_key,x.result_json->>'resultHash'))
            ELSE false END AS reusable
        FROM exact x WHERE x.stage='featureAnalysis'
    ), bound AS MATERIALIZED (
        SELECT r.candidate_id,r.username,r.expected_job,r.decision,r.signed_gender,r.account_context,
            t.operation_key AS triage_key,t.attempt AS triage_attempt,t.member,
            coalesce(t.member->>'resultHash',r.gender_result_hash,
                encode(sha256(convert_to('analysis-v2-ai-result-content:v1','UTF8')||decode('00','hex')||
                  convert_to(public.analysis_v2_ai_canonical_json_text(t.member->'result'->'assessment'),'UTF8')),'hex'))
                AS triage_hash,
            f.request_id AS feature_request,f.operation_key AS feature_key,f.attempt AS feature_attempt,
            f.result_json AS feature_payload,f.result_json->>'resultHash' AS feature_hash,
            coalesce(f.status='response_rejected' AND m.slot=2,false) AS correction
        FROM roster r LEFT JOIN missing m USING(candidate_id)
        LEFT JOIN LATERAL (
            SELECT part.operation_key,part.attempt,part.member
            FROM triage_members part WHERE part.job_key=r.expected_job
              AND ((m.slot IS NULL AND part.operation_key=r.gender_operation_key
                AND public.analysis_v2_valid_ai_result_envelope(part.member->'result'->'assessment',
                    part.canonical,r.gender_result_hash))
                OR (m.slot IS NOT NULL AND part.member->'result'->'analyzedSelectionIds' ? ('profile:'||r.username)
                  AND jsonb_array_length(part.member->'result'->'analyzedSelectionIds')=CASE WHEN m.slot=1 THEN 1 ELSE 5 END))
        ) t ON true
        LEFT JOIN LATERAL (
            SELECT x.* FROM features x WHERE x.job_key=r.expected_job
             AND CASE
               WHEN m.slot IS NULL THEN (x.request_id,x.operation_key,x.result_json->>'resultHash')
                    =(p_source,r.feature_operation_key,r.feature_result_hash)
               WHEN m.slot=1 THEN x.request_id=p_original AND x.status='success' AND x.attempt=1 AND x.media_count=1
                    AND encode(sha256(convert_to(x.operation_key,'UTF8')),'hex')
                      ='86acf8a06596c26af5dab0c109d81b8fef4a93db5a0bfe6d5ba186729dd6697c'
                    AND x.result_json->'result'->'analyzedSelectionIds' ? ('profile:'||r.username)
               WHEN m.slot=2 THEN x.request_id=p_source AND x.status='response_rejected'
                    AND x.attempt=1 AND x.media_count=11 AND x.result_json IS NULL
                    AND encode(sha256(convert_to(x.operation_key,'UTF8')),'hex')
                      ='6b108715850e13605d6d2ca1a73731ff64bc970c42e6cd77a7f91455790ceacf'
               ELSE false END
             AND ((m.slot=2 AND x.result_json IS NULL) OR x.reusable)
        ) f ON true
        WHERE (r.gender_operation_key IS NULL OR t.operation_key IS NOT NULL)
          AND (r.feature_operation_key IS NULL OR f.operation_key IS NOT NULL)
          AND (m.slot IS NULL OR (t.operation_key IS NOT NULL AND f.operation_key IS NOT NULL))
          AND (r.signed_gender<>'female' OR f.operation_key IS NOT NULL)
    ), accepted AS (
        SELECT jsonb_agg(jsonb_build_object(
            'candidateId',q.candidate_id,'username',q.username,'jobKey',q.expected_job,'decision',q.decision,
            'signedGender',q.signed_gender,'accountContext',q.account_context,
            'triageOperationKey',q.triage_key,'triageResultHash',CASE WHEN q.member IS NOT NULL THEN q.triage_hash END,
            'triageSourceAttempt',q.triage_attempt,'triageMember',q.member,
            'featureOperationKey',q.feature_key,'featureResultHash',q.feature_hash,
            'featureSourceRequestId',q.feature_request,'featureSourceAttempt',q.feature_attempt,
            'featurePayload',q.feature_payload,'correction',q.correction
        ) ORDER BY q.candidate_id) AS people
        FROM bound q
        HAVING (SELECT count(*) FROM roster)=151 AND (SELECT count(DISTINCT mutual_ordinal) FROM roster)=151
          AND (SELECT count(*) FROM missing)=2
          AND count(*)=151 AND count(DISTINCT q.candidate_id)=151 AND count(q.member)=146
          AND count(q.feature_payload)=127 AND count(*) FILTER (WHERE q.correction)=1
          AND count(*) FILTER (WHERE q.signed_gender='female')=43
          AND count(*) FILTER (WHERE q.signed_gender='male')=99
          AND count(*) FILTER (WHERE q.signed_gender='unknown')=9
          AND count(*) FILTER (WHERE q.signed_gender='female' AND (q.correction
              OR public.analysis_v2_result_valid_public_copy(q.feature_payload->'result'->'features'->>'oneLineOverview',180)))=43
    )
    SELECT jsonb_build_object('people',accepted.people,'revision',source.revision,'bundleVersion',source.bundle_version,
        'digest',encode(sha256(convert_to(accepted.people::text,'UTF8')),'hex'))
    FROM source CROSS JOIN accepted
    WHERE NOT EXISTS (SELECT FROM jsonb_each_text(source.decisions) d
        WHERE d.value NOT IN ('female','male','unknown') OR NOT EXISTS (SELECT FROM roster r WHERE r.candidate_id=d.key));
$$;

COMMIT;
