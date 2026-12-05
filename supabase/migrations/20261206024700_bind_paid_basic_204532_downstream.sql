BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.paid_basic_204532_downstream_unstarted_v1(p_request uuid,p_track text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_track IN ('partner-safety','reverse-likes','narratives') AND EXISTS (
        SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request) scope
        WHERE NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j
            WHERE j.request_id IN (scope.original_request_id,scope.source_request_id)
              AND j.job_key LIKE 'track:'||p_track||':%')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
            WHERE a.request_id IN (scope.original_request_id,scope.source_request_id)
              AND a.job_key LIKE 'track:'||p_track||':%')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
            WHERE s.request_id IN (scope.original_request_id,scope.source_request_id)
              AND s.job_key LIKE 'track:'||p_track||':%')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
            WHERE c.request_id IN (scope.original_request_id,scope.source_request_id)
              AND c.job_key LIKE 'track:'||p_track||':%')
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
            WHERE b.order_id=scope.order_id::text
              AND b.run_id IN (scope.original_request_id::text,scope.source_request_id::text)
              AND ((p_track='partner-safety' AND b.operation_key LIKE 'partner-safety:%')
                   OR (p_track='narratives' AND b.operation_key LIKE 'high-risk-narrative:%')))
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs p
            WHERE p.request_id IN (scope.original_request_id,scope.source_request_id)
              AND p.job_key LIKE 'track:'||p_track||':%')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
            WHERE a.request_id IN (scope.original_request_id,scope.source_request_id)
              AND a.job_key LIKE 'track:'||p_track||':%')
    );
$$;

-- The old model body was pruned. Its persisted scheduler projection still
-- contains the canonical model envelope, linked to an exact successful charge.
CREATE FUNCTION public.paid_basic_204532_saved_private_v1(p_request uuid,p_job text,p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    WITH scope AS MATERIALIZED (
        SELECT * FROM public.paid_basic_204532_archive_scope_v1(p_request)
        WHERE p_job IN ('track:private-names:batch:0','track:private-names:batch:1')
          AND p_operation~'^private-account-name:[a-f0-9]{64}$'
    ), old AS MATERIALIZED (
        SELECT s.result_json,s.operation_key
        FROM scope
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status,j.dispatch_state)
              =(scope.source_request_id,p_job,'completed','delivered')
        JOIN public.analysis_v2_scheduler_operations s ON (s.request_id,s.job_key,s.operation_key,s.stage,s.status)
              =(j.request_id,j.job_key,p_operation,'privateAccountName','ready')
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage,a.attempt)
              =(s.request_id,s.job_key,s.operation_key,s.stage,1)
        JOIN public.vertex_ai_budget_reservations b
          ON (b.order_id,b.run_id,b.operation_key,b.attempt,b.model_name,b.model_location)
              =(scope.order_id::text,a.request_id::text,a.operation_key,a.attempt,a.model_name,a.location)
        WHERE j.attempt_count=1 AND j.first_started_at IS NOT NULL AND j.completion_token IS NOT NULL
          AND s.result_json->>'source'='checkpoint' AND s.result_json->>'operationKey'=s.operation_key
          AND jsonb_typeof(s.result_json->'results')='array'
          AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
          AND (b.reservation_key,b.actual_cost_usd)=(b.run_id||':'||b.operation_key||':1',a.metered_estimated_cost_usd)
          AND a.terminalized_at<=s.completed_at
          AND public.analysis_v2_valid_ai_result_envelope(jsonb_build_object('results',s.result_json->'results'),
              public.analysis_v2_ai_canonical_json_text(jsonb_build_object('results',s.result_json->'results')),
              s.result_json->>'resultHash')
    ), part AS MATERIALIZED (
        SELECT public.analysis_v2_result_candidate_id(m.username) id,
               (row_number() OVER (ORDER BY m.mutual_ordinal)-1)/100 AS batch
        FROM public.analysis_v2_mutual_rows m
        WHERE (m.request_id,m.job_key,m.is_private)=(p_request,'track:relationships:collect',true)
    ), current_batch AS MATERIALIZED (
        SELECT jsonb_agg(part.id ORDER BY part.id) ids,count(*) n
        FROM part WHERE part.batch=CASE p_job WHEN 'track:private-names:batch:0' THEN 0 ELSE 1 END
        HAVING count(*)=CASE p_job WHEN 'track:private-names:batch:0' THEN 100 ELSE 43 END
           AND count(DISTINCT part.id)=count(*)
    )
    SELECT (array_agg(old.result_json))[1]
    FROM old CROSS JOIN current_batch
    WHERE (SELECT count(*) FROM part)=143
      AND EXISTS (SELECT FROM public.analysis_v2_dag_batch_topology t
          JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(t.request_id,p_job,t.input_hash)
          WHERE (t.request_id,t.topology_kind,t.batch,t.item_count)=
              (p_request,'private_name',CASE p_job WHEN 'track:private-names:batch:0' THEN 0 ELSE 1 END,current_batch.n))
      AND current_batch.n=jsonb_array_length(old.result_json->'results')
      AND current_batch.ids=(SELECT jsonb_agg(item->>'id' ORDER BY item->>'id')
                             FROM jsonb_array_elements(old.result_json->'results') item)
    HAVING count(*)=1;
$$;

CREATE FUNCTION public.paid_basic_204532_private_result_matches_v1(
    p_request uuid,p_job text,p_operation text,p_result_hash text,p_rows jsonb
) RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_204532_saved_private_v1(p_request,p_job,p_operation) saved(payload)
        WHERE saved.payload->>'resultHash'=p_result_hash
          AND (SELECT jsonb_agg(item ORDER BY item->>'id') FROM jsonb_array_elements(saved.payload->'results') item)
           = (SELECT jsonb_agg(jsonb_build_object('id',item->>'candidateId','femaleScore',item->'nameFemaleScore',
                'isName',item->'nameIsName','confidence',item->'nameConfidence') ORDER BY item->>'candidateId')
              FROM jsonb_array_elements(p_rows) item)
    );
$$;

-- Leave job-level dispatch and the current job/reservation locks in place.
-- Distinct operation ceilings mirror the native scoring shortlist (10) and
-- final narrative fanout (3), including cancelled or ambiguous writes.
CREATE FUNCTION public.paid_basic_204532_model_allowed_v1(
    p_request uuid,p_job text,p_operation text,p_attempt integer
) RETURNS boolean LANGUAGE sql SET search_path='' AS $$
    SELECT p_attempt=1 AND EXISTS (
        SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request) scope
        JOIN public.analysis_pipeline_jobs j ON j.request_id=p_request
        WHERE (p_job IS NULL OR j.job_key=p_job)
          AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
          AND j.lease_token IS NOT NULL AND j.lease_expires_at>clock_timestamp()
          AND CASE
            WHEN p_operation~'^feature-analysis:[a-f0-9]{64}$' THEN
                public.paid_basic_204532_feature_correction_allowed_v1(p_request,j.job_key,p_operation)
            WHEN p_operation~'^partner-safety:[a-f0-9]{64}$' AND j.job_key='track:partner-safety:batch:0' THEN
                public.paid_basic_204532_downstream_unstarted_v1(p_request,'partner-safety')
                AND (SELECT count(DISTINCT b.operation_key) FROM public.vertex_ai_budget_reservations b
                     WHERE b.run_id=p_request::text AND b.order_id=scope.order_id::text
                       AND b.operation_key LIKE 'partner-safety:%' AND b.operation_key<>p_operation)<10
            WHEN p_operation~'^high-risk-narrative:[a-f0-9]{64}$' AND j.job_key='track:narratives:batch:0' THEN
                public.paid_basic_204532_downstream_unstarted_v1(p_request,'narratives')
                AND (SELECT count(DISTINCT b.operation_key) FROM public.vertex_ai_budget_reservations b
                     WHERE b.run_id=p_request::text AND b.order_id=scope.order_id::text
                       AND b.operation_key LIKE 'high-risk-narrative:%' AND b.operation_key<>p_operation)<3
            ELSE false END
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
             WHERE (b.run_id,b.order_id,b.operation_key,b.attempt)=(p_request::text,scope.order_id::text,p_operation,1)
               AND b.usage_unknown)
    );
$$;

CREATE FUNCTION public.paid_basic_204532_first_reverse_allowed_v1(
    p_request uuid,p_job text,p_claim uuid,p_operation text,p_provider text,p_actor text,p_max_charge numeric
) RETURNS boolean LANGUAGE sql SET search_path='' AS $$
    SELECT (p_job,p_provider,p_actor)=('track:reverse-likes:collect','apify','datadoping/instagram-likes-scraper')
      -- The existing reverse-like worker's configured cap is the default USD 2.325.
      AND p_operation~'^candidate-likers:[a-f0-9]{64}$'
      AND p_max_charge BETWEEN 0.00000001 AND 2.325
      AND public.paid_basic_204532_downstream_unstarted_v1(p_request,'reverse-likes')
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j
          WHERE (j.request_id,j.job_key,j.lease_token,j.status,j.claim_workload_role,j.claim_contract_version)=
             (p_request,p_job,p_claim,'processing','paid',2)
            AND j.dispatch_generation=1 AND j.lease_expires_at>clock_timestamp())
      AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE (r.request_id,r.job_key)=(p_request,p_job)
          AND (r.operation_key<>p_operation OR r.status IN ('failed','aborted','timed_out','rejected')))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
          WHERE (a.request_id,a.job_key)=(p_request,p_job));
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
       $old$    SELECT operation.* INTO v_operation FROM public.analysis_v2_scheduler_operations AS operation
    WHERE operation.request_id = p_request_id AND operation.operation_key = p_operation_key FOR UPDATE;$old$,
       $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        IF (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid',2)
           OR NOT EXISTS (SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request_id))
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_SCHEDULER_SCOPE_INVALID'; END IF;
        IF p_stage='privateAccountName' THEN
            v_operation.result_json:=public.paid_basic_204532_saved_private_v1(p_request_id,p_job_key,p_operation_key);
            IF v_operation.result_json IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_204532_PRIVATE_ARCHIVE_UNAVAILABLE'; END IF;
            RETURN QUERY SELECT 'ready'::text,NULL::uuid,FALSE,v_operation.result_json,NULL::timestamptz;
            RETURN;
        END IF;
        IF NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
                WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)
                 =(p_request_id,p_job_key,p_operation_key,p_stage,'ready'))
           AND public.paid_basic_204532_model_allowed_v1(p_request_id,p_job_key,p_operation_key,1) IS NOT TRUE
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_MODEL_REPLAY_BLOCKED'; END IF;
    END IF;

    SELECT operation.* INTO v_operation FROM public.analysis_v2_scheduler_operations AS operation
    WHERE operation.request_id = p_request_id AND operation.operation_key = p_operation_key FOR UPDATE;$new$),
      ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
       $old$            AND NOT public.paid_coupon_ai_reuse_matches(
                p_request_id, p_job_key, p_operation_key, 'privateAccountName', p_ai_result_hash
            )$old$,
       $new$            AND NOT public.paid_coupon_ai_reuse_matches(
                p_request_id, p_job_key, p_operation_key, 'privateAccountName', p_ai_result_hash
            )
            AND NOT public.paid_basic_204532_private_result_matches_v1(
                p_request_id,p_job_key,p_operation_key,p_ai_result_hash,p_rows
            )$new$),
      ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
       E'BEGIN\n',
       $new$BEGIN
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        IF public.paid_basic_204532_model_allowed_v1(p_request_id,NULL,p_operation_key,1) IS NOT TRUE THEN
            RAISE EXCEPTION 'PAID_BASIC_204532_MODEL_REPLAY_BLOCKED';
        END IF;
        RETURN;
    END IF;
$new$),
      ('public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)',
       E'BEGIN\n',
       $new$BEGIN
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) AND (
       NOT EXISTS (SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request_id))
       OR NOT (p_job_key~'^track:profile-ai:batch:[0-5]$'
           OR (p_job_key='track:partner-safety:batch:0'
               AND public.paid_basic_204532_downstream_unstarted_v1(p_request_id,'partner-safety'))
           OR (p_job_key='track:narratives:batch:0'
               AND public.paid_basic_204532_downstream_unstarted_v1(p_request_id,'narratives')))) THEN
        RETURN FALSE;
    END IF;
$new$),
      ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
       '    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);',
       $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) AND (
       public.paid_basic_204532_model_allowed_v1(p_request_id,p_job_key,p_operation_key,p_attempt) IS NOT TRUE
       OR NOT ((split_part(p_operation_key,':',1),p_metadata->>'stage') IN
           (('feature-analysis','featureAnalysis'),('partner-safety','partnerSafety'),('high-risk-narrative','highRiskNarrative'))))
    THEN RAISE EXCEPTION 'PAID_BASIC_204532_MODEL_REPLAY_BLOCKED'; END IF;
    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$new$),
      ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
       $old$    SELECT reservation.*
      INTO v_existing$old$,
       $new$    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       AND public.paid_basic_204532_archive_was_registered_v1(v_run_id::uuid) AND (
           NOT EXISTS (SELECT FROM public.paid_basic_204532_archive_scope_v1(v_run_id::uuid) scope
                       WHERE scope.order_id::text=v_order_id)
           OR public.paid_basic_204532_model_allowed_v1(v_run_id::uuid,NULL,v_operation_key,p_attempt) IS NOT TRUE)
    THEN RAISE EXCEPTION 'PAID_BASIC_204532_MODEL_REPLAY_BLOCKED'; END IF;
    SELECT reservation.*
      INTO v_existing$new$),
      ('public.load_paid_basic_1939_reverse_archive_v1(uuid,text,uuid,text)',
       '    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;',
       $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        job:=public.analysis_v2_assert_result_job_fence(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
        IF (job.job_key,job.claim_workload_role,job.claim_contract_version,job.dispatch_generation)
             IS DISTINCT FROM ('track:reverse-likes:collect','paid',2,1)
           OR NOT public.paid_basic_204532_downstream_unstarted_v1(p_request_id,'reverse-likes')
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_FIRST_COLLECTION_SCOPE_INVALID'; END IF;
        RETURN '{"firstCollection":true}'::jsonb;
    END IF;
    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;$new$),
      ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
       $old$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_NEW_PROVIDER_RESERVATION_BLOCKED';
    END IF;$old$,
       $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id)
       AND public.paid_basic_204532_first_reverse_allowed_v1(p_request_id,p_job_key,p_claim_token,p_operation_key,
             p_logical_provider,p_actor_id,p_max_charge_usd) IS NOT TRUE THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_NEW_PROVIDER_RESERVATION_BLOCKED';
    END IF;$new$)
    ) AS changes(routine,old_text,new_text) LOOP
        definition:=pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition,patch.old_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_204532_DOWNSTREAM_ROUTINE_DRIFT %',patch.routine;
        END IF;
        EXECUTE replace(definition,patch.old_text,patch.new_text);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_204532_downstream_unstarted_v1(uuid,text),
    public.paid_basic_204532_saved_private_v1(uuid,text,text),
    public.paid_basic_204532_private_result_matches_v1(uuid,text,text,text,jsonb),
    public.paid_basic_204532_model_allowed_v1(uuid,text,text,integer),
    public.paid_basic_204532_first_reverse_allowed_v1(uuid,text,uuid,text,text,text,numeric)
FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
