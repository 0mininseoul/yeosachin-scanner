-- Follow-up to 20261206100000. The worker skips a stage whose DAG manifest already exists
-- (v2-worker.ts, hasPersistedCheckpoint), so the kept relationships and target-evidence
-- manifests made the reopened roots complete without collecting anything. This migration:
--   * archives and clears the root DAG manifests and the batch topology, so the roots really
--     rerun: in reopen for the orders not reopened yet, and in rerun_paid_purged_apify_reimport_roots_v1
--     for the order already reopened, whose private-name batches stay held until advance;
--   * fences the rerun: a trigger rejects a root DAG manifest that differs from the archived one,
--     before any successor job or AI call, and advance compares the topology again before it
--     re-arms the profile batches and the held private-name batches.
-- The operator proves the root tasks are NOT_FOUND first: SHA-256 of the two root task names,
-- sorted with C collation and LF joined.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.paid_purged_apify_reimports
    ADD COLUMN roots_rerun_at timestamptz,
    ADD CONSTRAINT paid_purged_apify_reimports_roots_rerun_check
        CHECK (roots_rerun_at IS NULL OR reopened_at IS NOT NULL);

CREATE FUNCTION public.paid_purged_apify_reimport_archived_root_v1(p_request uuid, p_stage text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT e.value FROM public.paid_purged_apify_reimport_archive a
    CROSS JOIN LATERAL jsonb_array_elements(a.rows) AS e(value)
    WHERE (a.request_id, a.source_table) = (p_request, 'analysis_v2_dag_stage_manifests_roots')
      AND e.value->>'stage_kind' = p_stage;
$$;

CREATE FUNCTION public.paid_purged_apify_reimport_topology_v1(p_request uuid, p_archived boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_array(t.kind, t.batch, t.items, t.input_hash, t.producer, t.producer_input)
               ORDER BY t.kind, t.batch), '[]')
    FROM (
        SELECT d.topology_kind AS kind, d.batch, d.item_count AS items, d.input_hash,
               d.producer_job_key AS producer, d.producer_input_hash AS producer_input
        FROM public.analysis_v2_dag_batch_topology d
        WHERE d.request_id = p_request AND NOT p_archived
        UNION ALL
        SELECT e.value->>'topology_kind', (e.value->>'batch')::integer, (e.value->>'item_count')::integer,
               e.value->>'input_hash', e.value->>'producer_job_key', e.value->>'producer_input_hash'
        FROM public.paid_purged_apify_reimport_archive a
        CROSS JOIN LATERAL jsonb_array_elements(a.rows) AS e(value)
        WHERE (a.request_id, a.source_table) = (p_request, 'analysis_v2_dag_batch_topology') AND p_archived
    ) AS t;
$$;

-- A rerun root must reproduce the archived manifest exactly (revision, result hash, counts and
-- producer input). Anything else fails the checkpoint, so no successor is created.
CREATE FUNCTION public.paid_purged_apify_reimport_stage_fence_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    archived jsonb;
BEGIN
    IF NEW.stage_kind IN ('relationships', 'target_evidence') AND EXISTS (
        SELECT FROM public.paid_purged_apify_reimports x
        WHERE x.request_id = NEW.request_id AND x.roots_rerun_at IS NOT NULL
    ) THEN
        archived := public.paid_purged_apify_reimport_archived_root_v1(NEW.request_id, NEW.stage_kind);
        IF archived IS NULL OR (to_jsonb(NEW) - 'created_at') IS DISTINCT FROM (archived - 'created_at') THEN
            RAISE EXCEPTION USING MESSAGE = 'PAID_PURGED_REIMPORT_STAGE_HASH_MISMATCH', ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER paid_purged_apify_reimport_stage_fence
BEFORE INSERT ON public.analysis_v2_dag_stage_manifests
FOR EACH ROW EXECUTE FUNCTION public.paid_purged_apify_reimport_stage_fence_v1();

CREATE OR REPLACE FUNCTION public.reopen_paid_purged_apify_reimport_v1(
    p_order_id uuid, p_absent_tasks_sha text, p_reason text
) RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    enrollment public.paid_purged_apify_reimports%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    has_cleanup boolean;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    preflight_row public.analysis_preflights%ROWTYPE;
    proven_sides integer;
    rearm_jobs public.analysis_pipeline_jobs[];
    drop_keys text[];
    profile_jobs integer;
    capacity integer;
    stored_tasks_sha text;
    renamed integer;
    track text;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    budget_suffix constant text := ':purged-reimport-v1';
BEGIN
    IF p_order_id IS NULL OR (p_absent_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE
       OR (char_length(btrim(p_reason)) BETWEEN 1 AND 200) IS NOT TRUE THEN
        RETURN 'blocked';
    END IF;
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p WHERE p.singleton FOR UPDATE NOWAIT;
    IF coalesce(capacity, 0) <= 0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.id = p_order_id AND o.status = 'analysis_in_progress' AND o.result_request_id IS NOT NULL
      AND o.actual_amount_krw > 0 AND o.actual_amount_krw <= o.expected_amount_krw
      AND NOT o.operator_paid_checkout_pilot AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id = o.expected_groble_product_id
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT x.* INTO enrollment FROM public.paid_purged_apify_reimports x
    WHERE (x.order_id, x.request_id) = (paid.id, paid.result_request_id) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF enrollment.reopened_at IS NOT NULL THEN RETURN 'already_reopened'; END IF;
    IF EXISTS (SELECT FROM public.paid_analysis_resumes x WHERE x.request_id = paid.result_request_id OR x.order_id = paid.id) THEN
        RETURN 'blocked';
    END IF;
    SELECT f.* INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id, f.status) = (paid.id, paid.result_request_id, 'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND f.next_attempt_at < timestamptz '2099-01-01 00:00:00+00'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    -- An accepted unrefunded payment, an active buyer, a failed production v2 request, and no
    -- published result or result email.
    IF NOT public.admin_paid_gender_review_eligible_v1(paid.result_request_id)
       OR public.paid_result_email_recipient(paid.id, paid.user_id) IS NULL
       OR NOT coalesce(public.analysis_v2_recovery_retention_until(paid.result_request_id) > now_at, false)
    THEN RETURN 'blocked'; END IF;
    -- New paid orders keep priority: a failed original sorts behind every due order.
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id, coalesce(fulfillment.capacity_queued_at, paid.paid_at), capacity) THEN
        RETURN 'waiting';
    END IF;

    -- The failure path scrubbed the target and the exclusion off the preflight and the request
    -- (analysis_v2_scrub_terminal_request_pii). The order still holds both. The relationship
    -- receipts prove the target below; the kept relationship and target-evidence DAG manifests
    -- fence the exclusion, because the reruns must reproduce their result hashes.
    IF (paid.target_instagram_id ~ '^[a-z0-9._]{1,30}$') IS NOT TRUE
       OR NOT coalesce((paid.exclusion_decision = 'skip' AND paid.excluded_instagram_id IS NULL)
            OR (paid.exclusion_decision = 'exclude' AND paid.excluded_instagram_id ~ '^[a-z0-9._]{1,30}$'
                AND paid.excluded_instagram_id <> paid.target_instagram_id), false)
    THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO preflight_row FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id, p.admission_status, p.status, p.access_mode)
          = (paid.preflight_id, paid.user_id, paid.result_request_id, 'ready', 'consumed', 'production')
      AND p.pii_scrubbed_at IS NOT NULL
      AND p.target_instagram_id = 'retained.' || substr(replace(p.id::text, '-', ''), 1, 20)
      AND p.exclusion_decision = 'skip' AND p.excluded_instagram_id IS NULL
      AND p.target_followers_count > 0 AND p.target_following_count > 0
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.pipeline_version, r.plan_access_mode_snapshot)
          = (paid.result_request_id, paid.user_id, paid.preflight_id, 'failed', 'v2', 'production')
      AND r.error_message IN ('AI_GENERATION_REQUEST_ERROR', 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE',
                              'JOB_ATTEMPTS_EXHAUSTED')
      AND r.idempotency_key ~ ('^earlybird:' || paid.id::text || '(\.r[0-9]{1,2})?$')
      AND r.target_instagram_id = 'retained.' || substr(replace(r.id::text, '-', ''), 1, 20)
      AND r.exclusion_decision_snapshot = 'skip' AND r.excluded_instagram_id IS NULL
      AND r.selected_plan_id_snapshot = paid.plan_id
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    -- Both allowlisted relationship receipts must carry the operation key and input hash the
    -- collector derives from the order's target (canonicalApifyRelationshipIdentity), so the
    -- restored target is the one the original request ran with.
    SELECT count(*) INTO proven_sides
    FROM (VALUES ('followers', preflight_row.target_followers_count),
                 ('following', preflight_row.target_following_count)) AS side(side_name, declared)
    CROSS JOIN LATERAL (SELECT
        '15:relationship-v2' || chr(10)
        || char_length(side.side_name) || ':' || side.side_name || chr(10)
        || octet_length(paid.target_instagram_id) || ':' || paid.target_instagram_id || chr(10)
        || char_length(side.declared::text) || ':' || side.declared::text || chr(10)
        || char_length(request_row.selected_plan_id_snapshot) || ':' || request_row.selected_plan_id_snapshot || chr(10)
        || '15:apify-no-cookie' AS canonical) AS c
    JOIN public.paid_purged_apify_reimport_runs a
      ON (a.request_id, a.job_key) = (request_row.id, 'track:relationships:collect')
     AND a.operation_key = 'relationship-' || side.side_name || ':' || encode(sha256(convert_to(
            'analysis-v2-provider-operation-v1' || chr(10) || 'relationship-' || side.side_name || chr(10) || c.canonical,
            'UTF8')), 'hex')
    JOIN public.analysis_v2_provider_runs pr
      ON (pr.request_id, pr.job_key, pr.operation_key, pr.run_id) = (a.request_id, a.job_key, a.operation_key, a.run_id)
     AND pr.input_hash = encode(sha256(convert_to('analysis-v2-provider-input-v1' || chr(10) || c.canonical, 'UTF8')), 'hex');
    IF proven_sides IS DISTINCT FROM 2 THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.error_code) = (request_row.id, request_row.error_message) FOR UPDATE NOWAIT;
    IF NOT FOUND OR (SELECT count(*) FROM public.analysis_v2_failure_receipts f WHERE f.request_id = request_row.id) <> 1 THEN
        RETURN 'blocked';
    END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE c.request_id = request_row.id FOR UPDATE NOWAIT;
    has_cleanup := FOUND;
    IF has_cleanup AND (cleanup.completed_at IS NULL
       OR (cleanup.failed_job_key, cleanup.failed_job_input_hash, cleanup.failed_claim_token, cleanup.error_code)
          IS DISTINCT FROM (failure.failed_job_key, failure.failed_job_input_hash, failure.failed_claim_token, failure.error_code)
       OR (SELECT count(*) FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = request_row.id) <> 1)
    THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE p.request_id = request_row.id AND p.status = 'failed' FOR UPDATE NOWAIT;
    IF NOT FOUND OR jsonb_typeof(progress.tracks) IS DISTINCT FROM 'object'
       OR NOT (progress.tracks ?& ARRAY['relationshipAi', 'interactions', 'finalization'])
    THEN RETURN 'blocked'; END IF;

    -- Only purged requests: the collection evidence and every AI result are gone, while the
    -- relationship and target-evidence DAG manifests stay as the hashes the rerun must match.
    IF EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_sides m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_candidate_feature_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_private_name_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_preliminary_score_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_reverse_like_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_partner_safety_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_candidate_score_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_narrative_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_result_image_manifests m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_results m WHERE m.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions m WHERE m.request_id = request_row.id)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_dag_stage_manifests m
           WHERE (m.request_id, m.stage_kind) = (request_row.id, 'relationships'))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_dag_stage_manifests m
           WHERE (m.request_id, m.stage_kind) = (request_row.id, 'target_evidence'))
    THEN RETURN 'blocked'; END IF;

    -- The pinned paid runs are all still there and nothing else ran.
    IF public.paid_purged_apify_reimport_runs_sha_v1(request_row.id) IS DISTINCT FROM enrollment.runs_sha256
       OR (SELECT count(*) FROM public.analysis_v2_provider_runs p
           WHERE p.request_id = request_row.id AND p.job_key <> 'track:reverse-likes:collect')
          <> (SELECT count(*) FROM public.paid_purged_apify_reimport_runs a WHERE a.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.paid_purged_apify_reimport_runs a
           WHERE a.request_id = request_row.id AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs p
               WHERE (p.request_id, p.job_key, p.operation_key, p.run_id, p.status)
                   = (a.request_id, a.job_key, a.operation_key, a.run_id, 'succeeded')))
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE p.request_id = request_row.id
           AND (p.status <> 'succeeded' OR p.run_id IS NULL OR p.usage_reconciled_at IS NULL))
    THEN RETURN 'blocked'; END IF;

    IF EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id AND r.status IN ('pending', 'processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = request_row.id
           AND l.state IN ('leased', 'quarantined') AND l.expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = request_row.id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = request_row.id
           AND s.status = 'claimed' AND s.lease_expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id = request_row.id
           AND a.status IN ('reserved', 'ambiguous'))
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id = request_row.id::text
           AND (b.state = 'reserved' OR b.reservation_key LIKE '%' || budget_suffix
                OR char_length(b.reservation_key) > 256 - char_length(budget_suffix)))
       OR EXISTS (SELECT FROM public.paid_coupon_ai_result_reuses u WHERE u.request_id = request_row.id)
    THEN RETURN 'blocked'; END IF;

    -- Keep the root collection jobs and the profile batches: they own the paid runs.
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND (j.status IN ('pending', 'processing') OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
    THEN RETURN 'blocked'; END IF;
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}') INTO rearm_jobs
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = request_row.id AND j.job_key IN ('track:relationships:collect', 'track:target-evidence:collect');
    IF cardinality(rearm_jobs) <> 2 OR EXISTS (SELECT FROM unnest(rearm_jobs) j WHERE NOT (
            j.status = 'completed' AND j.attempt_count < 7
            AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
            AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
            AND j.dispatch_task_name IS NOT NULL AND j.dispatch_reservation_token IS NOT NULL))
    THEN RETURN 'blocked'; END IF;
    SELECT count(*) INTO profile_jobs FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = request_row.id AND j.job_key ~ '^track:profiles:batch:[0-9]+$';
    IF profile_jobs = 0
       OR profile_jobs <> (SELECT count(*) FROM public.analysis_v2_dag_batch_topology d
           WHERE (d.request_id, d.topology_kind) = (request_row.id, 'profile'))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND j.job_key ~ '^track:profiles:batch:[0-9]+$' AND j.status <> 'completed')
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id, j.job_key, j.status) = (request_row.id, 'coordinator:bootstrap', 'completed'))
    THEN RETURN 'blocked'; END IF;
    SELECT coalesce(array_agg(j.job_key::text ORDER BY j.job_key), '{}') INTO drop_keys
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = request_row.id
      AND j.job_key NOT IN ('coordinator:bootstrap', 'track:relationships:collect', 'track:target-evidence:collect')
      AND j.job_key !~ '^track:profiles:batch:[0-9]+$';
    IF cardinality(drop_keys) NOT BETWEEN 1 AND 64 OR NOT (failure.failed_job_key::text = ANY(drop_keys)) THEN
        RETURN 'blocked';
    END IF;

    -- Every pinned run must belong to a job that stays; the job delete below would take it along.
    IF EXISTS (SELECT FROM public.paid_purged_apify_reimport_runs a
               WHERE a.request_id = request_row.id AND a.job_key = ANY(drop_keys)) THEN
        RETURN 'blocked';
    END IF;

    SELECT encode(sha256(convert_to(coalesce(string_agg(j.dispatch_task_name, chr(10)
               ORDER BY j.dispatch_task_name COLLATE "C"), ''), 'UTF8')), 'hex')
      INTO stored_tasks_sha
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = request_row.id AND j.dispatch_task_name IS NOT NULL;
    IF stored_tasks_sha IS DISTINCT FROM p_absent_tasks_sha THEN RETURN 'blocked'; END IF;

    INSERT INTO public.paid_purged_apify_reimport_archive(request_id, source_table, rows, archived_at)
    SELECT request_row.id, saved.source_table, saved.rows, now_at FROM (
        SELECT 'analysis_pipeline_jobs' AS source_table, coalesce(jsonb_agg(to_jsonb(j) ORDER BY j.job_key), '[]') AS rows
        FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id AND j.job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_ai_attempts', coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.operation_key, a.attempt), '[]')
        FROM public.analysis_v2_ai_attempts a WHERE a.request_id = request_row.id AND a.job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_scheduler_operations', coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.job_key, s.operation_key), '[]')
        FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = request_row.id AND s.job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_provider_runs', coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.job_key, p.operation_key), '[]')
        FROM public.analysis_v2_provider_runs p WHERE p.request_id = request_row.id AND p.job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_media_artifacts', coalesce(jsonb_agg(to_jsonb(m)), '[]')
        FROM public.analysis_v2_media_artifacts m
        WHERE m.request_id = request_row.id AND m.registration_job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_profile_gender_plans', coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.job_key), '[]')
        FROM public.analysis_v2_profile_gender_plans g WHERE g.request_id = request_row.id AND g.job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_profile_media_inputs', coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.job_key, i.stage, i.ordinal), '[]')
        FROM public.analysis_v2_profile_media_inputs i WHERE i.request_id = request_row.id AND i.job_key::text = ANY(drop_keys)
        UNION ALL
        SELECT 'analysis_v2_dag_stage_manifests', coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.stage_kind), '[]')
        FROM public.analysis_v2_dag_stage_manifests d
        WHERE d.request_id = request_row.id AND d.stage_kind NOT IN ('relationships', 'target_evidence')
        UNION ALL
        SELECT 'analysis_v2_dag_batch_results', coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.result_kind, d.batch), '[]')
        FROM public.analysis_v2_dag_batch_results d WHERE d.request_id = request_row.id
        UNION ALL
        SELECT 'analysis_v2_gender_resolution_metrics', coalesce(jsonb_agg(to_jsonb(m)), '[]')
        FROM public.analysis_v2_gender_resolution_metrics m WHERE m.request_id = request_row.id
        UNION ALL
        SELECT 'analysis_v2_score_audit_intents', coalesce(jsonb_agg(to_jsonb(i)), '[]')
        FROM public.analysis_v2_score_audit_intents i WHERE i.request_id = request_row.id
        UNION ALL
        SELECT 'analysis_v2_failure_receipts', jsonb_build_array(to_jsonb(failure))
        UNION ALL
        SELECT 'analysis_v2_provider_cleanup_intents', CASE WHEN has_cleanup THEN jsonb_build_array(to_jsonb(cleanup)) ELSE '[]' END
        UNION ALL
        SELECT 'vertex_ai_budget_reservations', coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.reservation_key), '[]')
        FROM public.vertex_ai_budget_reservations b WHERE b.run_id = request_row.id::text
        UNION ALL
        SELECT 'analysis_v2_dag_stage_manifests_roots', coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.stage_kind), '[]')
        FROM public.analysis_v2_dag_stage_manifests d
        WHERE d.request_id = request_row.id AND d.stage_kind IN ('relationships', 'target_evidence')
        UNION ALL
        SELECT 'analysis_v2_dag_batch_topology', coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.topology_kind, t.batch), '[]')
        FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id = request_row.id
        UNION ALL
        SELECT 'analysis_preflights', jsonb_build_array(jsonb_build_object(
            'id', preflight_row.id, 'target_instagram_id', preflight_row.target_instagram_id,
            'exclusion_decision', preflight_row.exclusion_decision,
            'excluded_instagram_id', preflight_row.excluded_instagram_id,
            'pii_scrubbed_at', preflight_row.pii_scrubbed_at, 'updated_at', preflight_row.updated_at))
        UNION ALL
        SELECT 'analysis_requests', jsonb_build_array(jsonb_build_object(
            'id', request_row.id, 'target_instagram_id', request_row.target_instagram_id,
            'exclusion_decision_snapshot', request_row.exclusion_decision_snapshot,
            'excluded_instagram_id', request_row.excluded_instagram_id))
    ) AS saved;

    -- Children that point at the dropped jobs without a cascade go first. The job delete then
    -- cascades their AI attempts, scheduler slots, media rows, gender plans and the old
    -- reverse-likes run, so the rerun starts every AI operation and job from attempt 1.
    IF has_cleanup THEN DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = request_row.id; END IF;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f.request_id = request_row.id;
    DELETE FROM public.analysis_v2_dag_batch_results d WHERE d.request_id = request_row.id;
    -- The worker skips a stage whose DAG manifest exists, so the root manifests and the batch
    -- topology they wrote go too. paid_purged_apify_reimport_stage_fence_v1 holds the rerun to the
    -- archived root manifests, and advance compares the topology before any profile work.
    DELETE FROM public.analysis_v2_dag_stage_manifests d WHERE d.request_id = request_row.id;
    DELETE FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id = request_row.id;
    DELETE FROM public.analysis_v2_gender_resolution_metrics m WHERE m.request_id = request_row.id;
    DELETE FROM public.analysis_v2_score_audit_intents i WHERE i.request_id = request_row.id;
    DELETE FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id AND j.job_key::text = ANY(drop_keys);
    -- Budget totals keep the money already spent; only the keys move so attempt 1 is free again.
    UPDATE public.vertex_ai_budget_reservations b SET reservation_key = b.reservation_key || budget_suffix
    WHERE b.run_id = request_row.id::text;
    GET DIAGNOSTICS renamed = ROW_COUNT;

    -- Put back the identity the failure scrub removed while the request is still failed, so the
    -- active-request guard checks the restored target when the status flips below.
    UPDATE public.analysis_preflights p SET target_instagram_id = paid.target_instagram_id,
        exclusion_decision = paid.exclusion_decision, excluded_instagram_id = paid.excluded_instagram_id,
        updated_at = greatest(now_at, p.updated_at)
    WHERE p.id = preflight_row.id;
    UPDATE public.analysis_requests r SET target_instagram_id = paid.target_instagram_id,
        exclusion_decision_snapshot = paid.exclusion_decision, excluded_instagram_id = paid.excluded_instagram_id
    WHERE r.id = request_row.id;

    UPDATE public.earlybird_fulfillments SET status = 'analysis_in_progress',
        capacity_queued_at = coalesce(fulfillment.capacity_queued_at, paid.paid_at),
        capacity_acquired_at = now_at, capacity_waited = true, manual_review_at = NULL,
        last_error_code = NULL, last_error_at = NULL, next_attempt_at = now_at, updated_at = now_at
    WHERE order_id = paid.id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'relationshipAi', progress_step = 'V2 analysis processing'
    WHERE id = request_row.id;

    next_tracks := jsonb_set(progress.tracks, '{relationshipAi,state}', '"running"');
    FOREACH track IN ARRAY ARRAY['interactions', 'finalization'] LOOP
        next_tracks := jsonb_set(next_tracks, ARRAY[track, 'state'], to_jsonb(CASE
            WHEN (next_tracks->track->>'done')::integer > 0
                 AND (next_tracks->track->>'done')::integer = (next_tracks->track->>'total')::integer THEN 'completed'
            WHEN (next_tracks->track->>'done')::integer > 0 THEN 'running' ELSE 'pending' END::text));
    END LOOP;
    UPDATE public.analysis_progress_state SET status = 'processing', background_processing = true,
        revision = progress.revision + 1,
        progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks, 'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint('processing', true, next_tracks, NULL, NULL),
        updated_at = now_at
    WHERE request_id = request_row.id;

    FOREACH job IN ARRAY rearm_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL,
            recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (request_row.id, job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            request_row.id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_DISPATCH_DRIFT'; END IF;
    END LOOP;

    UPDATE public.paid_purged_apify_reimports SET reopened_at = now_at, roots_rerun_at = now_at,
        absent_tasks_sha256 = p_absent_tasks_sha,
        reason = btrim(p_reason), dropped_job_keys = drop_keys, renamed_budget_rows = renamed
    WHERE request_id = request_row.id;
    RETURN 'reopened';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

-- For an order reopened by the first version: its roots completed without collecting. Clear the
-- root manifests and topology and run both roots again. The private-name batches that the
-- skipped relationships job fanned out stay held; advance re-arms them after the fence passes.
CREATE FUNCTION public.rerun_paid_purged_apify_reimport_roots_v1(p_order_id uuid, p_absent_root_tasks_sha text)
RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    enrollment public.paid_purged_apify_reimports%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    roots public.analysis_pipeline_jobs[];
    stored_sha text;
    now_at timestamptz := clock_timestamp();
BEGIN
    IF p_order_id IS NULL OR (p_absent_root_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN 'blocked'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;
    SELECT x.* INTO enrollment FROM public.paid_purged_apify_reimports x WHERE x.order_id = p_order_id FOR UPDATE NOWAIT;
    IF NOT FOUND OR enrollment.reopened_at IS NULL OR enrollment.advanced_at IS NOT NULL THEN RETURN 'blocked'; END IF;
    IF enrollment.roots_rerun_at IS NOT NULL THEN RETURN 'already_rerun'; END IF;
    PERFORM FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id) = (o.id, o.result_request_id)
    WHERE (o.id, o.result_request_id, o.status, f.status)
        = (enrollment.order_id, enrollment.request_id, 'analysis_in_progress', 'analysis_in_progress')
    FOR UPDATE OF f NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r
    WHERE (r.id, r.status, r.pipeline_version) = (enrollment.request_id, 'processing', 'v2') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    -- Nothing was collected after reopen and nothing downstream ran.
    IF EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_sides m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_rows m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_mutual_rows m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_dag_batch_results m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts m WHERE m.request_id = enrollment.request_id)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id = enrollment.request_id::text
           AND b.reservation_key NOT LIKE '%:purged-reimport-v1')
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE p.request_id = enrollment.request_id
           AND p.reserved_at > enrollment.reopened_at)
       OR 2 <> (SELECT count(*) FROM public.analysis_v2_dag_stage_manifests d
           WHERE d.request_id = enrollment.request_id AND d.stage_kind IN ('relationships', 'target_evidence')
             AND d.created_at < enrollment.reopened_at)
       OR EXISTS (SELECT FROM public.analysis_v2_dag_stage_manifests d
           WHERE d.request_id = enrollment.request_id AND d.stage_kind NOT IN ('relationships', 'target_evidence'))
       OR EXISTS (SELECT FROM public.paid_purged_apify_reimport_archive a WHERE a.request_id = enrollment.request_id
           AND a.source_table IN ('analysis_v2_dag_stage_manifests_roots', 'analysis_v2_dag_batch_topology'))
    THEN RETURN 'blocked'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = enrollment.request_id ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = enrollment.request_id AND NOT coalesce(
            (j.job_key = 'coordinator:bootstrap' AND j.status = 'completed')
            OR (j.job_key ~ '^track:profiles:batch:[0-9]+$' AND j.status = 'completed'
                AND j.completed_at < enrollment.reopened_at)
            OR j.job_key IN ('track:relationships:collect', 'track:target-evidence:collect')
            OR (j.job_key ~ '^track:private-names:batch:[0-9]+$' AND j.status = 'pending'
                AND j.created_at > enrollment.reopened_at AND j.lease_token IS NULL
                AND j.scheduler_not_before_at > now_at), false))
    THEN RETURN 'blocked'; END IF;
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}') INTO roots FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = enrollment.request_id
      AND j.job_key IN ('track:relationships:collect', 'track:target-evidence:collect')
      AND j.status = 'completed' AND j.completed_at > enrollment.reopened_at
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count < 7
      AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
      AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
      AND j.dispatch_reservation_token IS NOT NULL AND j.dispatch_task_name IS NOT NULL;
    IF cardinality(roots) <> 2 THEN RETURN 'blocked'; END IF;
    SELECT encode(sha256(convert_to(string_agg(r.dispatch_task_name, chr(10) ORDER BY r.dispatch_task_name COLLATE "C"),
               'UTF8')), 'hex') INTO stored_sha FROM unnest(roots) r;
    IF stored_sha IS DISTINCT FROM p_absent_root_tasks_sha THEN RETURN 'blocked'; END IF;

    INSERT INTO public.paid_purged_apify_reimport_archive(request_id, source_table, rows, archived_at)
    SELECT enrollment.request_id, saved.source_table, saved.rows, now_at FROM (
        SELECT 'analysis_v2_dag_stage_manifests_roots' AS source_table,
               jsonb_agg(to_jsonb(d) ORDER BY d.stage_kind) AS rows
        FROM public.analysis_v2_dag_stage_manifests d
        WHERE d.request_id = enrollment.request_id AND d.stage_kind IN ('relationships', 'target_evidence')
        UNION ALL
        SELECT 'analysis_v2_dag_batch_topology', coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.topology_kind, t.batch), '[]')
        FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id = enrollment.request_id
    ) AS saved;
    DELETE FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id = enrollment.request_id;
    DELETE FROM public.analysis_v2_dag_stage_manifests d WHERE d.request_id = enrollment.request_id;
    UPDATE public.analysis_pipeline_jobs j SET scheduler_not_before_at = greatest(j.scheduler_not_before_at, now_at + interval '6 hours'),
        updated_at = now_at
    WHERE j.request_id = enrollment.request_id AND j.job_key ~ '^track:private-names:batch:[0-9]+$';

    FOREACH job IN ARRAY roots LOOP
        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL,
            recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (enrollment.request_id, job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            enrollment.request_id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_DISPATCH_DRIFT'; END IF;
    END LOOP;
    UPDATE public.paid_purged_apify_reimports SET roots_rerun_at = now_at WHERE order_id = enrollment.order_id;
    RETURN 'rerun';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

-- Profile batches reread the relationship staging, so they run again only once both rerun roots
-- have saved their evidence. Their DAG manifests and the batch topology must equal the archived
-- ones; only then are the profile batches and any held private-name batches re-armed.
CREATE OR REPLACE FUNCTION public.advance_paid_purged_apify_reimport_v1(p_order_id uuid)
RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    enrollment public.paid_purged_apify_reimports%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    profile_jobs public.analysis_pipeline_jobs[];
    held_jobs public.analysis_pipeline_jobs[];
    now_at timestamptz := clock_timestamp();
BEGIN
    IF p_order_id IS NULL THEN RETURN 'blocked'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;
    SELECT x.* INTO enrollment FROM public.paid_purged_apify_reimports x WHERE x.order_id = p_order_id FOR UPDATE NOWAIT;
    IF NOT FOUND OR enrollment.reopened_at IS NULL OR enrollment.roots_rerun_at IS NULL THEN RETURN 'blocked'; END IF;
    IF enrollment.advanced_at IS NOT NULL THEN RETURN 'already_advanced'; END IF;
    PERFORM FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id) = (o.id, o.result_request_id)
    WHERE (o.id, o.result_request_id, o.status, f.status)
        = (enrollment.order_id, enrollment.request_id, 'analysis_in_progress', 'analysis_in_progress');
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights p WHERE p.consumed_request_id = enrollment.request_id FOR UPDATE NOWAIT;
    PERFORM FROM public.analysis_requests r
    WHERE (r.id, r.status, r.pipeline_version) = (enrollment.request_id, 'processing', 'v2') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF 2 <> (SELECT count(*) FROM public.analysis_pipeline_jobs j
           WHERE j.request_id = enrollment.request_id
             AND j.job_key IN ('track:relationships:collect', 'track:target-evidence:collect')
             AND j.status = 'completed' AND j.completed_at > enrollment.roots_rerun_at)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (enrollment.request_id, 'track:relationships:collect'))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m
           WHERE (m.request_id, m.job_key) = (enrollment.request_id, 'track:target-evidence:collect'))
    THEN RETURN 'waiting'; END IF;

    -- The rerun must have rebuilt exactly what the original run froze.
    IF EXISTS (SELECT FROM unnest(ARRAY['relationships', 'target_evidence']) AS k(stage)
           WHERE public.paid_purged_apify_reimport_archived_root_v1(enrollment.request_id, k.stage) IS NULL
              OR (SELECT to_jsonb(d) - 'created_at' FROM public.analysis_v2_dag_stage_manifests d
                  WHERE (d.request_id, d.stage_kind) = (enrollment.request_id, k.stage))
                 IS DISTINCT FROM
                 (public.paid_purged_apify_reimport_archived_root_v1(enrollment.request_id, k.stage) - 'created_at'))
       OR public.paid_purged_apify_reimport_topology_v1(enrollment.request_id, false)
          IS DISTINCT FROM public.paid_purged_apify_reimport_topology_v1(enrollment.request_id, true)
       OR public.paid_purged_apify_reimport_topology_v1(enrollment.request_id, true) = '[]'::jsonb
    THEN RETURN 'hash_mismatch'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = enrollment.request_id ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}') INTO profile_jobs
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = enrollment.request_id AND j.job_key ~ '^track:profiles:batch:[0-9]+$';
    IF cardinality(profile_jobs) = 0
       OR cardinality(profile_jobs) <> (SELECT count(*) FROM public.analysis_v2_dag_batch_topology d
           WHERE (d.request_id, d.topology_kind) = (enrollment.request_id, 'profile'))
       OR EXISTS (SELECT FROM unnest(profile_jobs) j WHERE NOT (
            j.status = 'completed' AND j.completed_at < enrollment.reopened_at
            AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count < 7
            AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
            AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
            AND j.dispatch_reservation_token IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b WHERE b.request_id = enrollment.request_id)
    THEN RETURN 'blocked'; END IF;

    -- Private-name batches still held by rerun_paid_purged_apify_reimport_roots_v1.
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}') INTO held_jobs
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = enrollment.request_id AND j.job_key ~ '^track:private-names:batch:[0-9]+$'
      AND j.scheduler_not_before_at > now_at;
    IF EXISTS (SELECT FROM unnest(held_jobs) j WHERE NOT (
            j.status = 'pending' AND j.created_at > enrollment.reopened_at
            AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count < 7
            AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
            AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
            AND j.dispatch_reservation_token IS NOT NULL))
    THEN RETURN 'blocked'; END IF;

    FOREACH job IN ARRAY held_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET scheduler_not_before_at = NULL, last_error_code = NULL,
            last_error_at = NULL, recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (enrollment.request_id, job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            enrollment.request_id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_DISPATCH_DRIFT'; END IF;
    END LOOP;
    FOREACH job IN ARRAY profile_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL,
            recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (enrollment.request_id, job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            enrollment.request_id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_DISPATCH_DRIFT'; END IF;
    END LOOP;
    UPDATE public.paid_purged_apify_reimports SET advanced_at = now_at,
        advanced_job_keys = (SELECT array_agg(k ORDER BY k) FROM (
            SELECT j.job_key::text AS k FROM unnest(profile_jobs) j
            UNION ALL SELECT j.job_key::text FROM unnest(held_jobs) j) AS keys)
    WHERE order_id = enrollment.order_id;
    RETURN 'advanced';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.paid_purged_apify_reimport_archived_root_v1(uuid,text),
    public.paid_purged_apify_reimport_topology_v1(uuid,boolean),
    public.paid_purged_apify_reimport_stage_fence_v1(),
    public.rerun_paid_purged_apify_reimport_roots_v1(uuid,text),
    public.reopen_paid_purged_apify_reimport_v1(uuid,text,text),
    public.advance_paid_purged_apify_reimport_v1(uuid)
FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
