BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.paid_basic_233538_private_fallback_v1(p_request uuid,p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT s.result_json
    FROM public.paid_basic_233538_replay_scope_v1(p_request) scope
    JOIN public.analysis_v2_scheduler_operations s ON (s.request_id,s.job_key,s.operation_key,s.stage,s.status)
      =(scope.source_request_id,'track:private-names:batch:0',p_operation,'privateAccountName','ready')
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage,a.attempt,a.status)
      =(s.request_id,s.job_key,s.operation_key,s.stage,1,'response_rejected')
    JOIN public.vertex_ai_budget_reservations b ON (b.order_id,b.run_id,b.operation_key,b.attempt)
      =(scope.order_id::text,a.request_id::text,a.operation_key,a.attempt)
    WHERE a.terminalized_at<=s.completed_at AND b.state='settled'
      AND (s.result_json->>'source',s.result_json->>'operationKey')=('safe_fallback',p_operation)
      AND s.result_json->'resultHash'='null'::jsonb AND jsonb_array_length(s.result_json->'results')=26;
$$;

CREATE FUNCTION public.paid_basic_233538_model_allowed_v1(p_request uuid,p_operation text,p_attempt integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_attempt=1 AND EXISTS (
        SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request) scope
        WHERE (scope.marker->'partnerOperations' ? p_operation AND EXISTS (
                  SELECT FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key,j.status)
                    =(p_request,'track:partner-safety:batch:0','processing') AND j.lease_expires_at>statement_timestamp()
               ))
           OR (p_operation~'^high-risk-narrative:[0-9a-f]{64}$'
               AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key,j.status)
                 =(p_request,'track:narratives:batch:0','processing') AND j.lease_expires_at>statement_timestamp())
               AND (SELECT count(DISTINCT b.operation_key) FROM public.vertex_ai_budget_reservations b
                 WHERE b.run_id=p_request::text AND b.operation_key LIKE 'high-risk-narrative:%'
                   AND b.operation_key<>p_operation AND b.state<>'cancelled')<3)
    );
$$;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_paid_basic_1939_partner_archive_v1(uuid,text,uuid,text)',
         '    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;',
         $new$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN
        job:=public.analysis_v2_assert_result_job_fence(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
        IF (job.job_key,job.claim_workload_role,job.claim_contract_version) IS DISTINCT FROM
            ('track:partner-safety:batch:0','paid',2) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_PARTNER_CLAIM_INVALID';
        END IF;
        SELECT jsonb_build_object('sourceRequestId',scope.source_request_id,
          'approvedReplayOperations',scope.marker->'partnerOperations',
          'entries',(SELECT jsonb_agg(jsonb_build_object('candidateId',m->>'candidateId',
              'operationKey',NULL,'resultHash',NULL,
              'archiveSha',m->>'contentSha256','selectionArtifactKey',m->'artifactKeys'->>0))
              FROM jsonb_array_elements(scope.marker->'partnerMedia') m WHERE m->>'stage'='partner_contact_sheet'),
          'contactRemainders',(SELECT jsonb_agg(jsonb_build_object('candidateId',m->>'candidateId',
              'archiveSha',m->>'contentSha256','selectionArtifactKeys',m->'artifactKeys'))
              FROM jsonb_array_elements(scope.marker->'partnerMedia') m WHERE m->>'stage'='partner_contact_remainder'))
        INTO evidence FROM public.paid_basic_233538_replay_scope_v1(p_request_id) scope;
        IF evidence IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_233538_PARTNER_ARCHIVE_UNAVAILABLE'; END IF;
        RETURN evidence;
    END IF;
    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;$new$),
        ('public.load_paid_basic_1939_reverse_archive_v1(uuid,text,uuid,text)',
         '    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;',
         $new$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN
        job:=public.analysis_v2_assert_result_job_fence(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
        IF (job.job_key,job.claim_workload_role,job.claim_contract_version) IS DISTINCT FROM
           ('track:reverse-likes:collect','paid',2) OR NOT EXISTS (
            SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request_id) scope
            JOIN public.analysis_pipeline_jobs old ON (old.request_id,old.job_key,old.status,old.attempt_count)
                =(scope.source_request_id,p_job_key,'cancelled',0)
            WHERE NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs r
                              WHERE (r.request_id,r.job_key)=(scope.source_request_id,p_job_key))
        ) THEN RAISE EXCEPTION 'PAID_BASIC_233538_FIRST_COLLECTION_SCOPE_INVALID'; END IF;
        RETURN '{"firstCollection":true}'::jsonb;
    END IF;
    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$    SELECT operation.* INTO v_operation FROM public.analysis_v2_scheduler_operations AS operation
    WHERE operation.request_id = p_request_id AND operation.operation_key = p_operation_key FOR UPDATE;$old$,
         $new$    IF p_stage='privateAccountName' AND public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN
        IF (p_job_key,v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM
            ('track:private-names:batch:0','paid',2) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_PRIVATE_CLAIM_INVALID';
        END IF;
        v_operation.result_json:=public.paid_basic_233538_private_fallback_v1(p_request_id,p_operation_key);
        IF v_operation.result_json IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_233538_PRIVATE_ARCHIVE_UNAVAILABLE'; END IF;
        RETURN QUERY SELECT 'ready'::text,NULL::uuid,FALSE,v_operation.result_json,NULL::timestamptz;
        RETURN;
    END IF;

    SELECT operation.* INTO v_operation FROM public.analysis_v2_scheduler_operations AS operation
    WHERE operation.request_id = p_request_id AND operation.operation_key = p_operation_key FOR UPDATE;$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         '    SELECT topology.item_count INTO v_expected_count',
         $new$    IF NOT v_verified_recovery_fallback AND p_source='safe_fallback' AND p_ai_result_hash IS NULL
       AND (p_job_key,p_batch)=('track:private-names:batch:0',0)
       AND public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN
        SELECT EXISTS (SELECT FROM public.paid_basic_233538_private_fallback_v1(p_request_id,p_operation_key) saved(payload)
          WHERE (SELECT jsonb_agg(person ORDER BY person->>'id') FROM jsonb_array_elements(saved.payload->'results') person)
            =(SELECT jsonb_agg(jsonb_build_object('id',person->>'candidateId','femaleScore',person->'nameFemaleScore',
                 'isName',person->'nameIsName','confidence',person->'nameConfidence') ORDER BY person->>'candidateId')
               FROM jsonb_array_elements(p_rows) person)
        ) INTO v_verified_recovery_fallback;
    END IF;
    SELECT topology.item_count INTO v_expected_count$new$),
        ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
         E'BEGIN\n',
         $new$BEGIN
    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN
        IF NOT public.paid_basic_233538_model_allowed_v1(p_request_id,p_operation_key,1) THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_MODEL_REPLAY_BLOCKED';
        END IF;
        RETURN;
    END IF;
$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         '    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);',
         $new$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) AND (
       NOT public.paid_basic_233538_model_allowed_v1(p_request_id,p_operation_key,p_attempt)
       OR NOT ((p_operation_key LIKE 'partner-safety:%' AND (p_job_key,p_metadata->>'stage')=('track:partner-safety:batch:0','partnerSafety'))
           OR (p_operation_key LIKE 'high-risk-narrative:%' AND (p_job_key,p_metadata->>'stage')=('track:narratives:batch:0','highRiskNarrative')))
    ) THEN RAISE EXCEPTION 'PAID_BASIC_233538_MODEL_REPLAY_BLOCKED'; END IF;
    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    SELECT reservation.*
      INTO v_existing$old$,
         $new$    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
        IF public.paid_basic_233538_replay_was_registered_v1(v_run_id::uuid)
           AND NOT public.paid_basic_233538_model_allowed_v1(v_run_id::uuid,v_operation_key,p_attempt)
        THEN RAISE EXCEPTION 'PAID_BASIC_233538_MODEL_REPLAY_BLOCKED'; END IF;
    END IF;
    SELECT reservation.*
      INTO v_existing$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         '    RETURN public.analysis_v2_reserve_provider_run_internal(',
         $new$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) AND NOT (
        p_job_key='track:reverse-likes:collect' AND p_operation_key~'^candidate-likers:[a-f0-9]{64}$'
        AND p_logical_provider='apify' AND EXISTS (
            SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request_id) scope
            JOIN public.analysis_pipeline_jobs prior ON (prior.request_id,prior.job_key,prior.status,prior.attempt_count)
              =(scope.source_request_id,p_job_key,'cancelled',0)
            WHERE NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs b
                WHERE b.job_key=p_job_key AND (b.request_id=scope.source_request_id
                  OR (b.request_id=p_request_id AND b.operation_key<>p_operation_key)))
        )
    ) THEN RAISE EXCEPTION 'PAID_BASIC_233538_PROVIDER_REPLAY_BLOCKED'; END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal($new$)
    ) AS changes(routine,old_text,new_text) LOOP
        definition:=pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition,patch.old_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_STAGE_ROUTINE_DRIFT %',patch.routine;
        END IF;
        EXECUTE replace(definition,patch.old_text,patch.new_text);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_233538_private_fallback_v1(uuid,text),
    public.paid_basic_233538_model_allowed_v1(uuid,text,integer) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
