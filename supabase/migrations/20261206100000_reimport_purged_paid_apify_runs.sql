-- Re-run five paid orders whose saved collection evidence was purged, reading the datasets of
-- the Apify runs they already paid for instead of starting new runs.
-- Each order keeps its request. reopen_paid_purged_apify_reimport_v1 clears the derived state
-- that a rerun would collide with (downstream jobs with their AI ledgers, DAG results, the
-- failure receipt), keeps the collection jobs that own the paid runs, and re-arms the two
-- collection roots. Their provider reservations replay the stored rows, so the adapters reread
-- the stored datasets. After the relationships job completes again, the operator calls
-- advance_paid_purged_apify_reimport_v1 to re-arm the profile batches, whose runs replay too.
-- Every downstream job is recreated by the ordinary fanout. While enrolled, the only new provider
-- run the database accepts is one candidate-likers run for the reverse-likes step.
-- The failure scrub replaced the target and exclusion on the preflight and the request; reopen
-- restores them from the order once both relationship receipts prove the target.
-- The operator checks every recorded Cloud Tasks delivery of the request is NOT_FOUND first:
-- pass SHA-256 of their names, sorted with C collation and LF joined.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_purged_apify_reimports (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    runs_sha256 text NOT NULL CHECK (runs_sha256 ~ '^[a-f0-9]{64}$'),
    enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reopened_at timestamptz,
    absent_tasks_sha256 text CHECK (absent_tasks_sha256 ~ '^[a-f0-9]{64}$'),
    reason text CHECK (char_length(reason) BETWEEN 1 AND 200),
    dropped_job_keys text[],
    renamed_budget_rows integer CHECK (renamed_budget_rows >= 0),
    advanced_at timestamptz,
    advanced_job_keys text[],
    CHECK ((reopened_at IS NULL) = (absent_tasks_sha256 IS NULL)),
    CHECK ((reopened_at IS NULL) = (reason IS NULL)),
    CHECK (advanced_at IS NULL OR reopened_at IS NOT NULL)
);

-- The exact paid runs each enrolled request may replay.
CREATE TABLE public.paid_purged_apify_reimport_runs (
    request_id uuid NOT NULL REFERENCES public.paid_purged_apify_reimports(request_id) ON DELETE CASCADE,
    job_key text NOT NULL,
    operation_key text NOT NULL,
    run_id text NOT NULL UNIQUE,
    PRIMARY KEY (request_id, job_key, operation_key)
);

-- Every row the reopen deletes or rekeys, kept as it was.
CREATE TABLE public.paid_purged_apify_reimport_archive (
    request_id uuid NOT NULL REFERENCES public.paid_purged_apify_reimports(request_id) ON DELETE CASCADE,
    source_table text NOT NULL,
    rows jsonb NOT NULL CHECK (jsonb_typeof(rows) = 'array'),
    archived_at timestamptz NOT NULL,
    PRIMARY KEY (request_id, source_table)
);

ALTER TABLE public.paid_purged_apify_reimports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_purged_apify_reimports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paid_purged_apify_reimport_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_purged_apify_reimport_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paid_purged_apify_reimport_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_purged_apify_reimport_archive FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_purged_apify_reimports, public.paid_purged_apify_reimport_runs,
    public.paid_purged_apify_reimport_archive FROM PUBLIC, anon, authenticated, service_role;

-- Orders are named by SHA-256 of a label and the order id. The run set of each request, other
-- than its reverse-likes step, is pinned by SHA-256 of "job operation run" lines.
CREATE FUNCTION public.paid_purged_apify_reimport_runs_sha_v1(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT encode(sha256(convert_to(string_agg(p.job_key || ' ' || p.operation_key || ' ' || p.run_id, chr(10)
        ORDER BY p.job_key COLLATE "C", p.operation_key COLLATE "C"), 'UTF8')), 'hex')
    FROM public.analysis_v2_provider_runs p
    WHERE p.request_id = p_request AND p.job_key <> 'track:reverse-likes:collect';
$$;

DO $enroll$
DECLARE
    enrolled integer;
BEGIN
    INSERT INTO public.paid_purged_apify_reimports(order_id, request_id, runs_sha256)
    SELECT o.id, o.result_request_id, allow.runs_sha256
    FROM public.earlybird_orders o
    JOIN (VALUES
        ('519ed45eea55bb9671cf1670791d53fc0d0818901e4d1cfcf19f15e3a5ea49ff', '97623c260767057c2975940f8f5de82d98ac415096f4fbb9d81c2158f3d693c1', 7),
        ('5463efa53c3058004941d4a8f54a602e1099e3f1156d8d530531fb6d5fe6d781', '648502a31dee04c43ee5464439e4066e2cc12cc5a83512e2f1192263e7d99988', 8),
        ('4e8db9116a689974ed5739bff725d5ecefbdec3278ba0786a8ff8c6bdfaa951c', '33bd1426623bfe35a5c6f62ca59ac32945308180a260ba879b1989c284bf30c9', 11),
        ('7496c1c9623a6ad7c77302c2b0581b742113e29eceff006dc63448c70f9f9625', 'a43d0d81c828513900a630cbaf74d43d929a56702641377d168e44a198101eaa', 11),
        ('c450af2e5fd413fd1d882b77ab119adfea2d8f444513cc7928aed0011d2620cd', '6863323f81b81ac25306f6b233fa878b05890605f2ef6f4b5fe98ae0703074d9', 12)
    ) AS allow(order_hash, runs_sha256, run_count)
      ON encode(sha256(convert_to('paid-purged-apify-reimport-v1' || chr(10) || o.id::text, 'UTF8')), 'hex')
         = allow.order_hash
    WHERE o.status = 'analysis_in_progress' AND o.result_request_id IS NOT NULL
      AND public.paid_purged_apify_reimport_runs_sha_v1(o.result_request_id) = allow.runs_sha256
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs p
           WHERE p.request_id = o.result_request_id AND p.job_key <> 'track:reverse-likes:collect') = allow.run_count;
    GET DIAGNOSTICS enrolled = ROW_COUNT;
    IF enrolled <> 5 THEN
        RAISE EXCEPTION 'PAID_PURGED_REIMPORT_ENROLLMENT_DRIFT %', enrolled;
    END IF;

    INSERT INTO public.paid_purged_apify_reimport_runs(request_id, job_key, operation_key, run_id)
    SELECT p.request_id, p.job_key, p.operation_key, p.run_id
    FROM public.analysis_v2_provider_runs p
    JOIN public.paid_purged_apify_reimports x ON x.request_id = p.request_id
    WHERE p.job_key <> 'track:reverse-likes:collect';
    IF EXISTS (SELECT FROM public.paid_purged_apify_reimport_runs a
               JOIN public.analysis_v2_provider_runs p
                 ON (p.request_id, p.job_key, p.operation_key, p.run_id) = (a.request_id, a.job_key, a.operation_key, a.run_id)
               WHERE (p.logical_provider, p.credential_slot, p.status) IS DISTINCT FROM ('apify', 'secondary', 'succeeded')
                  OR p.usage_reconciled_at IS NULL)
       OR (SELECT count(*) FROM public.paid_purged_apify_reimport_runs) <> 49
    THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_RUN_SET_DRIFT'; END IF;
END;
$enroll$;

CREATE FUNCTION public.paid_purged_apify_reimport_reopened_v1(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (SELECT FROM public.paid_purged_apify_reimports x
                   WHERE x.request_id = p_request AND x.reopened_at IS NOT NULL);
$$;

-- A reopened request may replay its pinned runs exactly, and start at most one candidate-likers
-- run for the reverse-likes step it reaches again. Nothing else reaches the provider.
CREATE FUNCTION public.paid_purged_apify_reimport_provider_allowed_v1(
    p_request uuid, p_job text, p_operation text, p_input_hash text,
    p_provider text, p_actor text, p_slot text, p_max_charge numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_purged_apify_reimport_runs a
        JOIN public.analysis_v2_provider_runs p
          ON (p.request_id, p.job_key, p.operation_key, p.run_id) = (a.request_id, a.job_key, a.operation_key, a.run_id)
        WHERE (a.request_id, a.job_key, a.operation_key) = (p_request, p_job, p_operation)
          AND (p.input_hash, p.logical_provider, p.actor_id, p.credential_slot, p.max_charge_usd, p.status)
              = (p_input_hash, p_provider, p_actor, p_slot, p_max_charge, 'succeeded')
    ) OR (
        p_job = 'track:reverse-likes:collect'
        AND p_operation ~ '^candidate-likers:[a-f0-9]{64}$' AND p_input_hash ~ '^[a-f0-9]{64}$'
        AND (p_provider, p_actor, p_slot) = ('apify', 'datadoping/instagram-likes-scraper', 'secondary')
        AND p_max_charge > 0 AND p_max_charge <= 1.55
        AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs p
                        WHERE (p.request_id, p.job_key) = (p_request, p_job) AND p.operation_key <> p_operation)
    );
$$;

CREATE FUNCTION public.reopen_paid_purged_apify_reimport_v1(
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
    DELETE FROM public.analysis_v2_dag_stage_manifests d
    WHERE d.request_id = request_row.id AND d.stage_kind NOT IN ('relationships', 'target_evidence');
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

    UPDATE public.paid_purged_apify_reimports SET reopened_at = now_at, absent_tasks_sha256 = p_absent_tasks_sha,
        reason = btrim(p_reason), dropped_job_keys = drop_keys, renamed_budget_rows = renamed
    WHERE request_id = request_row.id;
    RETURN 'reopened';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

-- Profile batches reread the relationship staging, so they run again only once the replayed
-- relationships job has saved it. The operator calls this until it stops returning 'waiting'.
CREATE FUNCTION public.advance_paid_purged_apify_reimport_v1(p_order_id uuid)
RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    enrollment public.paid_purged_apify_reimports%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    profile_jobs public.analysis_pipeline_jobs[];
    now_at timestamptz := clock_timestamp();
BEGIN
    IF p_order_id IS NULL THEN RETURN 'blocked'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;
    SELECT x.* INTO enrollment FROM public.paid_purged_apify_reimports x WHERE x.order_id = p_order_id FOR UPDATE NOWAIT;
    IF NOT FOUND OR enrollment.reopened_at IS NULL THEN RETURN 'blocked'; END IF;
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
    IF NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id, j.job_key, j.status) = (enrollment.request_id, 'track:relationships:collect', 'completed')
             AND j.completed_at > enrollment.reopened_at)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (enrollment.request_id, 'track:relationships:collect'))
    THEN RETURN 'waiting'; END IF;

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
        advanced_job_keys = (SELECT array_agg(j.job_key::text ORDER BY j.job_key) FROM unnest(profile_jobs) j)
    WHERE order_id = enrollment.order_id;
    RETURN 'advanced';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

DO $migration$
DECLARE
    definition text;
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        -- Reopened requests read gender rule v2 like newly pinned ones.
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$CASE WHEN (r.paid_gender_rule_v2 OR EXISTS (SELECT FROM public.paid_analysis_resumes resumed$old$,
         $new$CASE WHEN (r.paid_gender_rule_v2 OR public.paid_purged_apify_reimport_reopened_v1(r.id)
                OR EXISTS (SELECT FROM public.paid_analysis_resumes resumed$new$),
        -- A reopened request replays its pinned runs; the guard runs before any other branch.
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    IF p_job_key='track:reverse-likes:collect'
       AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))$old$,
         $new$    IF public.paid_purged_apify_reimport_reopened_v1(p_request_id)
       AND public.paid_purged_apify_reimport_provider_allowed_v1(p_request_id,p_job_key,p_operation_key,p_input_hash,
           p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) IS NOT TRUE THEN
        RAISE EXCEPTION 'PAID_PURGED_REIMPORT_NEW_PROVIDER_RUN_FORBIDDEN';
    END IF;
    IF p_job_key='track:reverse-likes:collect'
       AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_PURGED_REIMPORT_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_purged_apify_reimport_runs_sha_v1(uuid),
    public.paid_purged_apify_reimport_reopened_v1(uuid),
    public.paid_purged_apify_reimport_provider_allowed_v1(uuid,text,text,text,text,text,text,numeric),
    public.reopen_paid_purged_apify_reimport_v1(uuid,text,text),
    public.advance_paid_purged_apify_reimport_v1(uuid)
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
