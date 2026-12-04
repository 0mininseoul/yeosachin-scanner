BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- The enrollment's manifest covers the bytes that were used. The original
-- pinned inputs also cover failed slots, which must not be filled on replay.
CREATE FUNCTION public.earlybird_standard_profile_0109_media_inputs(p_source uuid,p_job text)
RETURNS jsonb LANGUAGE SQL STABLE SET search_path = '' AS $$
    WITH scope AS MATERIALIZED (
        SELECT media_by_job->p_job AS revisions
        FROM public.earlybird_standard_narrative_replays replay
        WHERE replay.source_request_id=p_source AND replay.replay_kind='profile_schema_0109'
          AND p_job IN ('track:profile-ai:batch:2','track:profile-ai:batch:7')
    ), public_candidates AS (
        SELECT 'candidate:'||substr(encode(extensions.digest(convert_to(
            'analysis-v2-candidate-id-v1'||chr(10)||lower(btrim(c.username)), 'UTF8'),'sha256'),'hex'),1,40) AS candidate_id,
            row_number() OVER(ORDER BY c.mutual_ordinal)-1 AS ordinal
        FROM scope CROSS JOIN public.analysis_order_audit_candidates c
        WHERE c.request_id=p_source AND NOT c.is_private
          AND c.version=(SELECT max(version) FROM public.analysis_order_audit_bundles WHERE request_id=p_source)
    )
    SELECT jsonb_agg(jsonb_build_object('candidateId',c.candidate_id,'input',i.input) ORDER BY c.ordinal,i.stage)
    FROM scope CROSS JOIN public_candidates c
    JOIN public.analysis_v2_profile_media_inputs i ON i.request_id=p_source AND i.job_key=p_job
        AND i.job_key='track:profile-ai:batch:'||(c.ordinal/30)::text AND i.ordinal=c.ordinal%30
    WHERE i.input->'archiveSha256'='null'::jsonb OR EXISTS (
        SELECT FROM jsonb_array_elements(scope.revisions) revision
        WHERE revision->>'candidateId'=c.candidate_id AND revision->>'stage'=i.stage
          AND revision->>'contentSha256'=i.input->>'archiveSha256'
    );
$$;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_media_inputs(uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.earlybird_standard_profile_0109_destination_has_pins(p_request uuid)
RETURNS boolean LANGUAGE SQL STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_v2_profile_media_inputs i WHERE i.request_id=p_request
          AND i.job_key IN ('track:profile-ai:batch:2','track:profile-ai:batch:7')
    ) OR EXISTS (
        SELECT FROM public.analysis_v2_profile_gender_plans p WHERE p.request_id=p_request
          AND p.job_key IN ('track:profile-ai:batch:2','track:profile-ai:batch:7')
    );
$$;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_destination_has_pins(uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
    patch record;
    body text;
    definitions jsonb := '{}'::jsonb;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$    ),'{}'::jsonb);$old$,
       $new$    ),'{}'::jsonb) || CASE
        WHEN p_job_key IN ('track:profile-ai:batch:2','track:profile-ai:batch:7')
          AND public.earlybird_standard_profile_0109_destination_source(p_request_id)=source_id
        THEN jsonb_build_object(
            'originalMediaInputs',public.earlybird_standard_profile_0109_media_inputs(source_id,p_job_key)
        ) ELSE '{}'::jsonb END;$new$),
      ('public.earlybird_standard_profile_task_fingerprint(uuid)',
       $old$    SELECT CASE WHEN count(*) = 9 AND count(j.dispatch_task_name) = 9 THEN$old$,
       $new$    WITH scope AS (
        SELECT EXISTS (
            SELECT FROM public.earlybird_standard_narrative_replays replay
            JOIN public.earlybird_orders paid ON paid.id=replay.order_id
            WHERE paid.result_request_id=p_request_id AND replay.replay_kind='profile_schema_0109'
        ) AS is_0109
    )
    SELECT CASE WHEN count(*) = (CASE WHEN is_0109 THEN 2 ELSE 9 END)
        AND count(j.dispatch_task_name) = count(*)
        AND (NOT is_0109 OR (count(*) FILTER(WHERE j.job_key='track:profile-ai:batch:2' AND j.status='cancelled')=1
            AND count(*) FILTER(WHERE j.job_key='track:profile-ai:batch:7' AND j.status='failed')=1))
    THEN$new$),
      ('public.earlybird_standard_profile_task_fingerprint(uuid)',
       $old$    FROM public.analysis_pipeline_jobs j WHERE j.request_id = p_request_id AND j.job_key ~ '^track:profile-ai:batch:[0-8]$'
      AND j.status IN ('failed','cancelled') AND j.dispatch_state IN ('delivered','enqueued')
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2;$old$,
       $new$    FROM scope CROSS JOIN public.analysis_pipeline_jobs j
    WHERE j.request_id = p_request_id AND j.job_key ~ '^track:profile-ai:batch:[0-8]$'
      AND j.status IN ('failed','cancelled') AND j.dispatch_state IN ('delivered','enqueued')
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2
    GROUP BY is_0109;$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$    expected_triage jsonb;$old$,
       $new$    expected_triage jsonb;
    is_0109 boolean;$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$    expected_triage := public.prepare_earlybird_standard_replay_triage(replay.source_request_id);$old$,
       $new$    is_0109 := replay.replay_kind='profile_schema_0109';
    expected_triage := public.prepare_earlybird_standard_replay_triage(replay.source_request_id);$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$           AND r.idempotency_key = 'earlybird:' || paid.id::text || '.r2' AND r.status = 'failed'$old$,
       $new$           AND r.idempotency_key = 'earlybird:' || paid.id::text || (CASE WHEN is_0109 THEN '.r1' ELSE '.r2' END)
           AND r.status = 'failed'$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$    IF prior_resumed_at IS NULL AND EXISTS ($old$,
       $new$    IF is_0109 AND prior_resumed_at IS NOT NULL THEN RETURN false; END IF;
    IF prior_resumed_at IS NULL AND EXISTS ($new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$       OR failure.failed_job_key <> (CASE WHEN prior_resumed_at IS NULL
            THEN 'track:profile-ai:batch:3' ELSE 'track:profile-ai:batch:6' END)$old$,
       $new$       OR failure.failed_job_key <> (CASE WHEN is_0109 THEN 'track:profile-ai:batch:7'
            WHEN prior_resumed_at IS NULL THEN 'track:profile-ai:batch:3' ELSE 'track:profile-ai:batch:6' END)$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id = paid.result_request_id AND j.status = 'completed') <> 16$old$,
       $new$       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id = paid.result_request_id AND j.status = 'completed')
           <> (CASE WHEN is_0109 THEN 18 ELSE 16 END)
       OR (is_0109 AND (
           (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=paid.result_request_id
               AND j.status='completed' AND j.job_key ~ '^track:profile-ai:batch:[0-7]$') <> 6
           OR (SELECT count(*) FROM public.analysis_v2_scheduler_operations s WHERE s.request_id=paid.result_request_id
               AND s.status='ready' AND s.result_json IS NOT NULL) <> 206
           OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=paid.result_request_id)
           OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=paid.result_request_id::text)
           OR public.earlybird_standard_profile_0109_destination_has_pins(paid.result_request_id)
           OR public.earlybird_standard_profile_0109_media_inputs(replay.source_request_id,'track:profile-ai:batch:2') IS NULL
           OR public.earlybird_standard_profile_0109_media_inputs(replay.source_request_id,'track:profile-ai:batch:7') IS NULL
       ))$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$           AND CASE WHEN j.job_key = failure.failed_job_key THEN j.last_error_code IS DISTINCT FROM failure.error_code$old$,
       $new$           AND (NOT is_0109 OR j.status IN ('failed','cancelled'))
           AND CASE WHEN j.job_key = failure.failed_job_key THEN j.last_error_code IS DISTINCT FROM failure.error_code$new$),
      ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
       $old$    WHERE order_id = paid.id AND (capacity_acquired_at IS NULL OR capacity_acquired_at = prior_resumed_at);$old$,
       $new$    WHERE order_id = paid.id AND (capacity_acquired_at IS NULL OR capacity_acquired_at = prior_resumed_at OR is_0109);$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$       OR NOT EXISTS (SELECT FROM public.analysis_v2_failure_receipts f WHERE f = scope.failure)$old$,
       $new$       OR EXISTS (
           SELECT FROM public.earlybird_standard_narrative_replays replay
           WHERE replay.order_id=p_order_id AND replay.replay_kind='profile_schema_0109'
             AND public.earlybird_standard_profile_0109_destination_has_pins(scope.request_id)
       )
       OR NOT EXISTS (SELECT FROM public.analysis_v2_failure_receipts f WHERE f = scope.failure)$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$            ELSE j.job_key ~ '^track:profile-ai:batch:[0-8]$' END)
        ORDER BY j.job_key FOR UPDATE NOWAIT LOOP$old$,
       $new$            ELSE j.job_key ~ '^track:profile-ai:batch:[0-8]$' END)
        AND (j.status IN ('failed','cancelled') OR NOT EXISTS (
            SELECT FROM public.earlybird_standard_narrative_replays replay
            WHERE replay.order_id=p_order_id AND replay.replay_kind='profile_schema_0109'
        ))
        ORDER BY j.job_key FOR UPDATE NOWAIT LOOP$new$)
    ) AS changes(signature,original,replacement) LOOP
        body := coalesce(definitions->>patch.signature,pg_get_functiondef(patch.signature::regprocedure));
        IF cardinality(string_to_array(body,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_0109_EXACT_RESTORE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        definitions := jsonb_set(definitions,ARRAY[patch.signature],to_jsonb(replace(body,patch.original,patch.replacement)));
    END LOOP;
    FOR body IN SELECT value FROM jsonb_each_text(definitions) LOOP
        EXECUTE body;
    END LOOP;
END;
$patch$;

COMMIT;
