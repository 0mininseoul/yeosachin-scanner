BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.paid_plus_010417_saved_private_v1(p_request uuid, p_job text, p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT saved.result_json
    FROM public.paid_plus_010417_archive_scope_v1(p_request) scope
    JOIN public.analysis_pipeline_jobs original
      ON (original.request_id, original.job_key, original.status, original.dispatch_state, original.attempt_count)
       = (scope.source_request_id, p_job, 'completed', 'delivered', 1)
    JOIN public.analysis_v2_scheduler_operations saved
      ON (saved.request_id, saved.job_key, saved.operation_key, saved.stage, saved.status)
       = (original.request_id, original.job_key, p_operation, 'privateAccountName', 'ready')
    JOIN public.analysis_v2_ai_attempts attempt
      ON (attempt.request_id, attempt.job_key, attempt.operation_key, attempt.stage, attempt.attempt)
       = (saved.request_id, saved.job_key, saved.operation_key, saved.stage, 1)
    JOIN public.vertex_ai_budget_reservations charge
      ON (charge.order_id, charge.run_id, charge.operation_key, charge.attempt)
       = (scope.order_id::text, attempt.request_id::text, attempt.operation_key, attempt.attempt)
    JOIN public.analysis_v2_dag_batch_results evidence
      ON (evidence.request_id, evidence.result_kind, evidence.batch, evidence.producer_input_hash, evidence.revision)
       = (original.request_id, 'private_name', original.batch, original.input_hash, 1)
    JOIN public.analysis_v2_dag_batch_topology old_topology
      ON (old_topology.request_id, old_topology.topology_kind, old_topology.batch, old_topology.item_count)
       = (original.request_id, 'private_name', original.batch, evidence.item_count)
    JOIN public.analysis_v2_dag_batch_topology current_topology
      ON (current_topology.request_id, current_topology.topology_kind, current_topology.batch,
          current_topology.item_count, current_topology.input_hash)
       = (p_request, old_topology.topology_kind, old_topology.batch, old_topology.item_count, old_topology.input_hash)
    CROSS JOIN LATERAL (
        SELECT jsonb_agg(public.analysis_v2_result_candidate_id(m.username) ORDER BY
            public.analysis_v2_result_candidate_id(m.username)) AS ids
        FROM (
            SELECT rows.username, (row_number() OVER (ORDER BY rows.mutual_ordinal) - 1) / 100 AS batch
            FROM public.analysis_v2_mutual_rows rows
            WHERE (rows.request_id, rows.job_key, rows.is_private) = (p_request, 'track:relationships:collect', true)
        ) m WHERE m.batch = original.batch
        HAVING count(*) = evidence.item_count
    ) roster
    WHERE p_job ~ '^track:private-names:batch:[0-6]$' AND p_operation ~ '^private-account-name:[a-f0-9]{64}$'
      AND (saved.result_json->>'source', saved.result_json->>'operationKey') = ('safe_fallback', p_operation)
      AND saved.result_json->'resultHash' = 'null'::jsonb AND jsonb_typeof(saved.result_json->'results') = 'array'
      AND (attempt.status, attempt.finish_reason, attempt.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
      AND attempt.terminalized_at <= saved.completed_at
      AND (charge.state, charge.usage_unknown) = ('settled', true) AND charge.actual_cost_usd IS NULL
      AND roster.ids = (SELECT jsonb_agg(row->>'id' ORDER BY row->>'id')
                        FROM jsonb_array_elements(saved.result_json->'results') row)
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(saved.result_json->'results') row
                      WHERE (row->'femaleScore', row->'isName', row->'confidence')
                          IS DISTINCT FROM ('0.5'::jsonb, 'false'::jsonb, '0'::jsonb));
$$;

CREATE FUNCTION public.paid_plus_010417_private_matches_v1(
    p_request uuid, p_job text, p_batch integer, p_operation text, p_rows jsonb
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request) scope
        JOIN public.analysis_v2_dag_batch_results original
          ON (original.request_id, original.result_kind, original.batch, original.producer_job_key, original.revision)
           = (scope.source_request_id, 'private_name', p_batch, p_job, 1)
        CROSS JOIN LATERAL public.paid_plus_010417_saved_private_v1(p_request, p_job, p_operation) saved(body)
        WHERE jsonb_typeof(p_rows) = 'array'
          AND original.result_hash = public.analysis_v2_result_staging_hash('private_names', p_batch,
              (SELECT jsonb_agg(item ORDER BY item->>'candidateId') FROM jsonb_array_elements(p_rows) item))
          AND (SELECT jsonb_agg(item ORDER BY item->>'id') FROM jsonb_array_elements(saved.body->'results') item)
              = (SELECT jsonb_agg(jsonb_build_object('id', item->>'candidateId', 'femaleScore', item->'nameFemaleScore',
                    'isName', item->'nameIsName', 'confidence', item->'nameConfidence') ORDER BY item->>'candidateId')
                    FROM jsonb_array_elements(p_rows) item));
$$;

-- A successor request has a different ID. Check old attempts and budgets by
-- the original paid order before the new ID can reserve an operation.
CREATE FUNCTION public.paid_plus_010417_new_model_allowed_v1(
    p_request uuid, p_job text, p_operation text, p_attempt integer
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT p_attempt = 1 AND EXISTS (
        SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request) scope
        JOIN public.analysis_pipeline_jobs job ON job.request_id = p_request
        WHERE (p_job IS NULL OR job.job_key = p_job)
          AND (job.status, job.claim_workload_role, job.claim_contract_version) = ('processing', 'paid', 2)
          AND job.lease_token IS NOT NULL AND job.lease_expires_at > statement_timestamp()
          AND CASE
            WHEN job.job_key ~ '^track:profile-ai:batch:[2-9]$' THEN
                CASE WHEN p_operation ~ '^gender-triage:[a-f0-9]{64}$' THEN EXISTS (
                    SELECT FROM public.analysis_v2_profile_gender_plans plan
                    CROSS JOIN LATERAL jsonb_array_elements(plan.groups) item
                    WHERE (plan.request_id, plan.job_key, item->>'operationKey') = (p_request, job.job_key, p_operation))
                ELSE p_operation ~ '^(feature-analysis|gender-resolution):[a-f0-9]{64}$' END
            WHEN job.job_key = 'track:partner-safety:batch:0' THEN p_operation ~ '^partner-safety:[a-f0-9]{64}$'
            WHEN job.job_key = 'track:narratives:batch:0' THEN p_operation ~ '^high-risk-narrative:[a-f0-9]{64}$'
            ELSE false
          END
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
                          WHERE (a.request_id, a.operation_key) = (scope.source_request_id, p_operation))
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
                          WHERE (s.request_id, s.operation_key) = (scope.source_request_id, p_operation))
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
                          WHERE (c.request_id, c.operation_key) = (scope.source_request_id, p_operation))
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
                          WHERE (b.order_id, b.operation_key) = (scope.order_id::text, p_operation)
                            AND (b.run_id <> p_request::text OR (b.usage_unknown AND b.state <> 'reserved')))
    );
$$;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         '        ELSE ''{}''::jsonb END || CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL',
         $new$        ELSE '{}'::jsonb END || CASE WHEN public.paid_plus_010417_archive_was_registered_v1(p_request_id)
        THEN '{"paidPlus010417ArchiveRecovery":true}'::jsonb
        WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL$new$),
        ('public.lock_analysis_v2_profile_plan_job(uuid,text,uuid,text)',
         '             AND v_plan IN (''basic'',''plus'')))',
         $new$             AND v_plan IN ('basic','plus'))
        AND NOT (v_plan='plus' AND p_job_key~'^track:profile-ai:batch:[2-9]$'
            AND EXISTS (SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request_id))))$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         '    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
        IF (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid',2) THEN
            RAISE EXCEPTION 'PAID_PLUS_010417_SCHEDULER_SCOPE_INVALID';
        END IF;
        IF p_stage='privateAccountName' THEN
            v_operation.result_json:=public.paid_plus_010417_saved_private_v1(p_request_id,p_job_key,p_operation_key);
            IF v_operation.result_json IS NULL THEN RAISE EXCEPTION 'PAID_PLUS_010417_PRIVATE_ARCHIVE_UNAVAILABLE'; END IF;
            RETURN QUERY SELECT 'ready'::text,NULL::uuid,FALSE,v_operation.result_json,NULL::timestamptz;
            RETURN;
        END IF;
        IF NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
                WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)
                    =(p_request_id,p_job_key,p_operation_key,p_stage,'ready'))
           AND public.paid_plus_010417_new_model_allowed_v1(p_request_id,p_job_key,p_operation_key,1) IS NOT TRUE
        THEN RAISE EXCEPTION 'PAID_PLUS_010417_PRIOR_OPERATION_BLOCKED'; END IF;
    END IF;
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$        v_coupon_source := COALESCE(public.paid_coupon_profile_replay_source(p_request_id),
            public.earlybird_vertex_incident_checkpoint_source(p_request_id));$old$,
         $new$        IF NOT public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
            v_coupon_source := COALESCE(public.paid_coupon_profile_replay_source(p_request_id),
                public.earlybird_vertex_incident_checkpoint_source(p_request_id));
        END IF;$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         '    SELECT topology.item_count INTO v_expected_count',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
        IF p_source IS DISTINCT FROM 'safe_fallback' OR p_ai_result_hash IS NOT NULL
           OR public.paid_plus_010417_private_matches_v1(p_request_id,p_job_key,p_batch,p_operation_key,p_rows) IS NOT TRUE
        THEN RAISE EXCEPTION 'PAID_PLUS_010417_PRIVATE_CHECKPOINT_DRIFT'; END IF;
        v_verified_recovery_fallback:=true;
    END IF;
    SELECT topology.item_count INTO v_expected_count$new$),
        ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
         '    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
        IF public.paid_plus_010417_new_model_allowed_v1(p_request_id,NULL,p_operation_key,1) IS NOT TRUE THEN
            RAISE EXCEPTION 'PAID_PLUS_010417_PRIOR_OPERATION_BLOCKED';
        END IF;
        RETURN;
    END IF;
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         '    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id)
       AND public.paid_plus_010417_new_model_allowed_v1(p_request_id,p_job_key,p_operation_key,p_attempt) IS NOT TRUE
    THEN RAISE EXCEPTION 'PAID_PLUS_010417_PRIOR_OPERATION_BLOCKED'; END IF;
    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         '    SELECT reservation.*',
         $new$    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       AND public.paid_plus_010417_archive_was_registered_v1(v_run_id::uuid) AND (
           NOT EXISTS (SELECT FROM public.paid_plus_010417_archive_scope_v1(v_run_id::uuid) scope
                       WHERE scope.order_id::text=v_order_id)
           OR public.paid_plus_010417_new_model_allowed_v1(v_run_id::uuid,NULL,v_operation_key,p_attempt) IS NOT TRUE)
    THEN RAISE EXCEPTION 'PAID_PLUS_010417_PRIOR_OPERATION_BLOCKED'; END IF;
    SELECT reservation.*$new$)
    ) AS patches(routine, previous, replacement) LOOP
        definition := pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition, patch.previous)) <> 2 THEN
            RAISE EXCEPTION 'PAID_PLUS_010417_RETAINED_AI_ROUTINE_DRIFT %', patch.routine;
        END IF;
        EXECUTE replace(definition, patch.previous, patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_plus_010417_saved_private_v1(uuid,text,text),
    public.paid_plus_010417_private_matches_v1(uuid,text,integer,text,jsonb),
    public.paid_plus_010417_new_model_allowed_v1(uuid,text,text,integer)
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
