-- Follow-up to 20261206130000. The target-evidence root checkpoints the target's own profile in
-- analysis_v2_profile_fetch_batches under job_key 'track:target-evidence:collect'. Advance refused
-- every such row, so a faithful root rerun always returned 'blocked'. It now refuses only rows of the
-- profile batches it is about to re-arm (track:profiles:batch:N), which is what the check meant.
-- Nothing else in advance changes.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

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
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
           WHERE b.request_id = enrollment.request_id AND b.job_key ~ '^track:profiles:batch:[0-9]+$')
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

REVOKE ALL ON FUNCTION public.advance_paid_purged_apify_reimport_v1(uuid)
FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
