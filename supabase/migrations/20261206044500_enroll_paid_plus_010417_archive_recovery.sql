BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

CREATE FUNCTION public.paid_plus_010417_archive_receipts_v1(p_source uuid)
RETURNS SETOF public.analysis_v2_provider_runs
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT run.*
    FROM public.analysis_v2_provider_runs run
    WHERE run.request_id = p_source
      AND (run.logical_provider, run.credential_slot, run.status) = ('apify', 'secondary', 'succeeded')
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
      AND (
           (run.job_key, split_part(run.operation_key, ':', 1), run.actor_id) IN (
               ('track:relationships:collect', 'relationship-followers', 'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
               ('track:relationships:collect', 'relationship-following', 'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
               ('track:target-evidence:collect', 'target-profile', 'apify/instagram-profile-scraper'),
               ('track:target-evidence:collect', 'target-likers', 'datadoping/instagram-likes-scraper'),
               ('track:target-evidence:collect', 'target-comments', 'apify/instagram-comment-scraper'))
           OR (run.job_key ~ '^track:profiles:batch:[0-9]$'
               AND (split_part(run.operation_key, ':', 1), run.actor_id)
                   = ('profile-fallback', 'apify/instagram-profile-scraper'))
      );
$$;

-- The saved profile bodies can be verified, but the original checkpoint also
-- hashed its capture time and latency. Reuse the receipts on a new request for
-- the same payment and never overwrite the original DAG hashes.
CREATE FUNCTION public.paid_plus_010417_archive_source_v1(p_order uuid, p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' SET TimeZone = 'UTC' AS $$
    WITH sale AS MATERIALIZED (
        SELECT paid.id, audit.bundle_hash
        FROM public.earlybird_orders paid
        JOIN public.users buyer ON (buyer.id, buyer.lifecycle, buyer.account_class, buyer.traffic_class)
            = (paid.user_id, 'active', 'production', 'external')
        JOIN public.analysis_requests original ON (original.id, original.user_id, original.idempotency_key)
            = (p_source, paid.user_id, 'earlybird:' || paid.id::text)
        JOIN public.analysis_order_audit_bundles audit ON (audit.request_id, audit.order_id)
            = (original.id, paid.id)
        JOIN public.analysis_v2_dag_stage_manifests relations ON (relations.request_id, relations.stage_kind)
            = (original.id, 'relationships')
        JOIN public.analysis_v2_dag_stage_manifests target ON (target.request_id, target.stage_kind)
            = (original.id, 'target_evidence')
        WHERE paid.id = p_order
          AND paid.paid_at >= timestamptz '2026-12-03 01:04:17+09'
          AND paid.paid_at < timestamptz '2026-12-03 01:04:18+09'
          AND (paid.plan_id, paid.concierge_apify_credential_slot) = ('plus', 'secondary')
          AND (paid.actual_amount_krw, paid.expected_amount_krw) = (10900, 10900)
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND paid.seller_reference_confirmed_at IS NOT NULL AND NOT paid.operator_paid_checkout_pilot
          AND (original.status, original.error_message, original.pipeline_version, original.plan_access_mode_snapshot,
               original.selected_plan_id_snapshot, original.policy_versions_snapshot->>'aiStage',
               original.policy_versions_snapshot->>'scheduler')
              = ('failed', 'AI_GENERATION_REQUEST_ERROR', 'v2', 'production', 'plus',
                 'ai-stage-policy-v2.11', 'ai-scheduler-v1')
          AND NOT original.public_display_name_triage AND NOT original.public_display_name_advisory
          AND (audit.followers_declared, audit.followers_collected, audit.following_declared, audit.following_collected,
               audit.mutual_total, audit.public_total, audit.private_total) = (969, 966, 1009, 1007, 892, 290, 602)
          AND audit.version = (SELECT max(v.version) FROM public.analysis_order_audit_bundles v
                               WHERE v.request_id = original.id)
          AND relations.result_hash = '63e6f6c47030bbe7531de24f857dee185bc14de0d66350ce6a50444d90c4dc3f'
          AND target.result_hash = '058a55c9b6491516b34f233b8ec5f4ae179b8bbe0281b077c5e767d17719bec1'
          AND (SELECT array_agg(cardinality(b.usernames) ORDER BY b.batch)
               FROM public.earlybird_basic_profile_shortfall_batches(original.id) b)
               = ARRAY[30,30,30,30,30,30,30,30,30,20]
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j
               WHERE j.request_id = original.id AND j.job_key = 'track:profile-ai:batch:' || j.batch
                 AND j.batch BETWEEN 2 AND 9 AND j.status = 'cancelled' AND j.attempt_count = 0
                 AND j.first_started_at IS NULL AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
                 AND (j.dispatch_generation, j.dispatch_state, j.dispatch_workload_role, j.dispatch_contract_version)
                     = (1, 'enqueued', 'paid', 2)) = 8
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts old WHERE old.request_id = original.id
                          AND old.job_key ~ '^track:profile-ai:batch:[2-9]$')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints old WHERE old.request_id = original.id
                          AND old.job_key ~ '^track:profile-ai:batch:[2-9]$')
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e
                WHERE (e.order_id, e.payment_id, e.product_id, e.amount_krw, e.event_type, e.disposition)
                    = (paid.id, paid.payment_id, paid.expected_groble_product_id, paid.actual_amount_krw,
                       'payment.completed', 'accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = paid.payment_id
                AND (e.event_type IN ('payment.refunded', 'payment.cancel_requested')
                     OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw, 0) > 0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders o WHERE o.payment_id = paid.payment_id AND o.id <> paid.id)
    ), receipts AS (
        SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(p) ORDER BY p.job_key, p.operation_key)::text, 'UTF8')), 'hex') AS hash
        FROM sale CROSS JOIN LATERAL public.paid_plus_010417_archive_receipts_v1(p_source) p
        HAVING count(*) = 15 AND count(DISTINCT p.run_id) = 15
           AND count(DISTINCT (p.job_key, split_part(p.operation_key, ':', 1))) = 15
    ), protected AS (
        SELECT encode(sha256(convert_to(string_agg(
                   encode(sha256(convert_to(to_jsonb(b)::text, 'UTF8')), 'hex'), chr(10)
                   ORDER BY b.reservation_key) FILTER (WHERE b.state = 'reserved' OR (b.state = 'settled' AND b.usage_unknown)),
                   'UTF8')), 'hex') AS hash
        FROM sale JOIN public.vertex_ai_budget_reservations b ON (b.order_id, b.run_id) = (sale.id::text, p_source::text)
        HAVING count(*) FILTER (WHERE b.state = 'settled' AND b.usage_unknown) = 20
           AND count(*) FILTER (WHERE b.state = 'reserved') = 0
    )
    SELECT jsonb_build_object('bundleHash', sale.bundle_hash, 'receiptsHash', receipts.hash, 'protectedLedgerHash', protected.hash)
    FROM sale CROSS JOIN receipts CROSS JOIN protected;
$$;

CREATE FUNCTION public.paid_plus_010417_archive_registration_v1(p_order uuid, p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT seal.payload
    FROM public.earlybird_vertex_incident_checkpoint_recoveries enrolled
    JOIN public.maintenance_jobs seal
      ON (seal.kind, seal.target_key_hash, seal.state) = ('replay',
          encode(sha256(convert_to('paid-plus-010417-archive-v1' || chr(10) || enrolled.order_id::text, 'UTF8')), 'hex'),
          'succeeded')
    WHERE (enrolled.order_id, enrolled.source_request_id) = (p_order, p_source)
      AND enrolled.media_manifest = '[]'::jsonb
      AND seal.content_hash = encode(sha256(convert_to(seal.payload::text, 'UTF8')), 'hex')
      AND seal.payload->'sourceProof' = public.paid_plus_010417_archive_source_v1(p_order, p_source)
      AND seal.payload->>'mediaProof' = '80c0df48260cca04f7002b660cd9d63cc9bd65dc8fe1ccf2fc585a628336a220';
$$;

CREATE FUNCTION public.paid_plus_010417_archive_was_registered_v1(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_requests successor
        JOIN public.earlybird_orders paid ON successor.idempotency_key = 'earlybird:' || paid.id::text || '.r1'
           AND paid.user_id = successor.user_id
        JOIN public.earlybird_vertex_incident_checkpoint_recoveries enrolled ON enrolled.order_id = paid.id
        JOIN public.maintenance_jobs seal
          ON (seal.kind, seal.target_key_hash, seal.state) = ('replay',
              encode(sha256(convert_to('paid-plus-010417-archive-v1' || chr(10) || paid.id::text, 'UTF8')), 'hex'),
              'succeeded')
        WHERE successor.id = p_request);
$$;

CREATE FUNCTION public.paid_plus_010417_archive_scope_v1(p_request uuid)
RETURNS TABLE(order_id uuid, source_request_id uuid)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT paid.id, enrolled.source_request_id
    FROM public.earlybird_orders paid
    JOIN public.earlybird_vertex_incident_checkpoint_recoveries enrolled ON enrolled.order_id = paid.id
    JOIN public.maintenance_jobs seal ON (seal.kind, seal.target_key_hash, seal.state) = ('replay',
        encode(sha256(convert_to('paid-plus-010417-archive-v1' || chr(10) || paid.id::text, 'UTF8')), 'hex'), 'succeeded')
    JOIN public.earlybird_fulfillments fulfillment ON (fulfillment.order_id, fulfillment.request_id) = (paid.id, p_request)
    JOIN public.analysis_requests successor ON (successor.id, successor.user_id, successor.preflight_id)
        = (p_request, paid.user_id, paid.preflight_id)
    WHERE (paid.result_request_id, paid.status, paid.plan_id, fulfillment.status)
        = (p_request, 'analysis_in_progress', 'plus', 'analysis_in_progress')
      AND fulfillment.capacity_acquired_at IS NOT NULL
      AND successor.idempotency_key = 'earlybird:' || paid.id::text || '.r1'
      AND (successor.status, successor.pipeline_version, successor.plan_access_mode_snapshot,
           successor.selected_plan_id_snapshot, successor.policy_versions_snapshot->>'aiStage',
           successor.policy_versions_snapshot->>'scheduler')
          = ('processing', 'v2', 'production', 'plus', 'ai-stage-policy-v2.11', 'ai-scheduler-v1')
      AND NOT successor.public_display_name_triage AND NOT successor.public_display_name_advisory
      AND enrolled.media_manifest = '[]'::jsonb
      AND seal.content_hash = encode(sha256(convert_to(seal.payload::text, 'UTF8')), 'hex')
      AND seal.payload->>'mediaProof' = '80c0df48260cca04f7002b660cd9d63cc9bd65dc8fe1ccf2fc585a628336a220'
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = paid.payment_id
          AND (e.event_type IN ('payment.refunded', 'payment.cancel_requested')
               OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw, 0) > 0));
$$;

CREATE FUNCTION public.enqueue_paid_plus_010417_archive_successor_v1(
    p_order uuid, p_source uuid, p_expected_source jsonb, p_absent_task_hash text
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    queued_at timestamptz := clock_timestamp();
    task_hash text;
    source jsonb;
    marker jsonb;
BEGIN
    IF (p_absent_task_hash ~ '^[a-f0-9]{64}$') IS NOT TRUE OR p_expected_source IS NULL THEN RETURN false; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active = 2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_order::text, 0)) THEN RETURN false; END IF;
    SELECT * INTO paid FROM public.earlybird_orders o
    WHERE (o.id, o.result_request_id, o.status) = (p_order, p_source, 'analysis_in_progress') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id, f.status) = (paid.id, p_source, 'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND f.next_attempt_at < timestamptz '2099-01-01+00' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;

    source := public.paid_plus_010417_archive_source_v1(p_order, p_source);
    SELECT encode(sha256(convert_to(string_agg(j.dispatch_task_name, chr(10) ORDER BY j.dispatch_task_name COLLATE "C"),
        'UTF8')), 'hex') INTO task_hash
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = p_source AND j.job_key ~ '^track:profile-ai:batch:[0-9]$';
    IF source IS NULL OR source IS DISTINCT FROM p_expected_source OR task_hash IS DISTINCT FROM p_absent_task_hash
       OR public.paid_result_email_recipient(p_order, paid.user_id) IS NULL
       OR NOT coalesce(public.analysis_v2_recovery_retention_until(p_source) > statement_timestamp(), false)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id
                  AND (r.status IN ('pending', 'processing') OR r.idempotency_key LIKE 'earlybird:' || paid.id::text || '.r%'))
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments e
                  WHERE e.order_id = p_order OR e.source_request_id = p_source)
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id = p_source)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id = p_source)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id = p_order)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = p_source
                  AND (j.status NOT IN ('completed', 'cancelled', 'failed')
                       OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = p_source
                  AND l.state IN ('leased', 'quarantined') AND l.expires_at > statement_timestamp())
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = p_source
                  AND l.state <> 'released')
       OR NOT EXISTS (
           SELECT FROM public.analysis_v2_failure_receipts f
           JOIN public.analysis_v2_provider_cleanup_intents c
             ON (c.request_id, c.failed_job_key, c.failed_job_input_hash, c.failed_claim_token, c.error_code)
              = (f.request_id, f.failed_job_key, f.failed_job_input_hash, f.failed_claim_token, f.error_code)
           WHERE (f.request_id, f.failed_job_key, f.error_code)
               = (p_source, 'track:profile-ai:batch:1', 'AI_GENERATION_REQUEST_ERROR')
             AND c.completed_at IS NOT NULL)
    THEN RETURN false; END IF;

    marker := jsonb_build_object('version', 1, 'sourceProof', source, 'oldTaskHash', p_absent_task_hash,
        'mediaProof', '80c0df48260cca04f7002b660cd9d63cc9bd65dc8fe1ccf2fc585a628336a220');
    INSERT INTO public.earlybird_vertex_incident_checkpoint_recoveries(order_id, source_request_id, media_manifest)
    VALUES (p_order, p_source, '[]'::jsonb);
    INSERT INTO public.maintenance_jobs(kind, target_key_hash, state, terminal_at, payload, content_hash)
    VALUES ('replay', encode(sha256(convert_to('paid-plus-010417-archive-v1' || chr(10) || p_order::text, 'UTF8')), 'hex'),
        'succeeded', queued_at, marker, encode(sha256(convert_to(marker::text, 'UTF8')), 'hex'));
    IF NOT EXISTS (SELECT FROM public.recover_earlybird_schema_failed_fulfillment(p_order) admitted
                   WHERE (admitted.order_id, admitted.fulfillment_status) = (p_order, 'admission_pending'))
    THEN RAISE EXCEPTION 'PAID_PLUS_010417_ADMISSION_TRANSITION_DRIFT'; END IF;
    RETURN true;
EXCEPTION WHEN lock_not_available THEN RETURN false;
END;
$$;

CREATE FUNCTION public.resolve_paid_plus_010417_archive_provider_v1(
    p_request uuid, p_job text, p_claim uuid, p_operation text, p_input_hash text,
    p_provider text, p_actor text, p_slot text, p_max_charge numeric
) RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    scope record;
    receipt public.analysis_v2_provider_runs%ROWTYPE;
    source_job_hash text;
    successor_job_hash text;
    source_operation text := p_operation;
    source_input text := p_input_hash;
    target text;
BEGIN
    SELECT * INTO STRICT scope FROM public.paid_plus_010417_archive_scope_v1(p_request);
    SELECT j.input_hash INTO STRICT successor_job_hash
    FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.lease_token, j.status, j.claim_workload_role, j.claim_contract_version)
        = (p_request, p_job, p_claim, 'processing', 'paid', 2) AND j.lease_expires_at > clock_timestamp();
    IF (p_job, split_part(p_operation, ':', 1)) = ('track:target-evidence:collect', 'target-profile') THEN
        SELECT o.target_instagram_id INTO STRICT target FROM public.earlybird_orders o WHERE o.id = scope.order_id;
        SELECT j.input_hash INTO STRICT source_job_hash FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id, j.job_key, j.status) = (scope.source_request_id, p_job, 'completed');
        IF NOT EXISTS (SELECT FROM public.paid_coupon_profile_replay_provider_key(
            'target-profile', ARRAY['target-profile-fresh-v1', successor_job_hash, target]) k
            WHERE (k.operation_key, k.input_hash) = (p_operation, p_input_hash))
        THEN RAISE EXCEPTION 'PAID_PLUS_010417_TARGET_SOURCE_DRIFT'; END IF;
        SELECT k.operation_key, k.input_hash INTO STRICT source_operation, source_input
        FROM public.paid_coupon_profile_replay_provider_key(
            'target-profile', ARRAY['target-profile-fresh-v1', source_job_hash, target]) k;
    END IF;

    SELECT r.* INTO STRICT receipt
    FROM public.paid_plus_010417_archive_receipts_v1(scope.source_request_id) r
    WHERE (r.job_key, r.operation_key, r.input_hash, r.logical_provider, r.actor_id, r.credential_slot, r.max_charge_usd)
        = (p_job, source_operation, source_input, p_provider, p_actor, p_slot, p_max_charge);
    INSERT INTO public.analysis_v2_recovery_provider_run_adoptions(
        request_id, job_key, operation_key, destination_input_hash, source_request_id, source_job_key,
        source_operation_key, source_run_id)
    VALUES (p_request, p_job, p_operation, p_input_hash, receipt.request_id, receipt.job_key, receipt.operation_key, receipt.run_id)
    ON CONFLICT (request_id, job_key, operation_key) DO NOTHING;
    IF NOT EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
        WHERE (a.request_id, a.job_key, a.operation_key, a.destination_input_hash, a.source_request_id,
               a.source_job_key, a.source_operation_key, a.source_run_id)
             = (p_request, p_job, p_operation, p_input_hash, receipt.request_id, receipt.job_key, receipt.operation_key, receipt.run_id))
    THEN RAISE EXCEPTION 'PAID_PLUS_010417_PROVIDER_ADOPTION_DRIFT'; END IF;
    RETURN jsonb_build_object('sourceRequestId', receipt.request_id, 'sourceJobKey', receipt.job_key,
        'operationKey', p_operation, 'inputHash', p_input_hash, 'logicalProvider', receipt.logical_provider,
        'actorId', receipt.actor_id, 'credentialSlot', receipt.credential_slot, 'maxChargeUsd', receipt.max_charge_usd,
        'runId', receipt.run_id, 'actualUsageUsd', receipt.actual_usage_usd, 'usageReconciledAt', receipt.usage_reconciled_at);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'PAID_PLUS_010417_PROVIDER_SOURCE_UNAVAILABLE';
END;
$$;

CREATE FUNCTION public.read_paid_plus_010417_archive_adoption_v1(
    p_request uuid, p_job text, p_claim uuid, p_operation text, p_input_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.analysis_v2_load_provider_evidence_source(
        p_request, p_job, p_claim, p_operation, p_input_hash, 'apify', receipt.run_id, 'secondary')
    FROM public.paid_plus_010417_archive_scope_v1(p_request) scope
    JOIN public.analysis_v2_recovery_provider_run_adoptions a ON
        (a.request_id, a.job_key, a.operation_key, a.destination_input_hash, a.source_request_id, a.source_job_key)
      = (p_request, p_job, p_operation, p_input_hash, scope.source_request_id, p_job)
    JOIN public.analysis_pipeline_jobs job
      ON (job.request_id, job.job_key, job.lease_token, job.status, job.claim_workload_role, job.claim_contract_version)
       = (p_request, p_job, p_claim, 'processing', 'paid', 2)
    JOIN LATERAL public.paid_plus_010417_archive_receipts_v1(scope.source_request_id) receipt
      ON (receipt.job_key, receipt.operation_key, receipt.run_id) = (a.source_job_key, a.source_operation_key, a.source_run_id)
    WHERE job.lease_expires_at > statement_timestamp()
      AND (p_job = 'track:target-evidence:collect' OR p_job ~ '^track:profiles:batch:[0-9]$');
$$;

-- Only a first reverse-like operation required by the generated shortlist can
-- start. A continuation may read the same receipt, never reserve a second run.
CREATE FUNCTION public.paid_plus_010417_first_reverse_allowed_v1(
    p_request uuid, p_job text, p_claim uuid, p_operation text, p_provider text, p_actor text, p_slot text, p_max_charge numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT (p_job, p_provider, p_actor, p_slot)
        = ('track:reverse-likes:collect', 'apify', 'datadoping/instagram-likes-scraper', 'secondary')
      AND p_operation ~ '^candidate-likers:[a-f0-9]{64}$' AND p_max_charge BETWEEN 0.00000001 AND 2.325
      AND EXISTS (
          SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request) scope
          JOIN public.analysis_pipeline_jobs job
            ON (job.request_id,job.job_key,job.lease_token,job.status,job.claim_workload_role,job.claim_contract_version)
             = (p_request,p_job,p_claim,'processing','paid',2)
          JOIN public.analysis_v2_dag_stage_manifests screening ON (screening.request_id, screening.stage_kind)
            = (p_request, 'screening')
          WHERE job.lease_expires_at > statement_timestamp() AND screening.shortlist_count > 0
            AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs prior
                            WHERE (prior.request_id, prior.job_key) = (scope.source_request_id, p_job))
            AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs current_run
                            WHERE (current_run.request_id, current_run.job_key) = (p_request, p_job)
                              AND (current_run.operation_key <> p_operation
                                   OR current_run.status IN ('failed','aborted','timed_out','rejected'))));
$$;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_checkpoint_recovery_proven(uuid,uuid)',
         '    SELECT public.paid_basic_233538_replay_marker_v1($1,$2)',
         '    SELECT public.paid_plus_010417_archive_registration_v1($1,$2) IS NOT NULL'
             || ' OR public.paid_basic_233538_replay_marker_v1($1,$2)'),
        ('public.complete_analysis_v2_preflight_admission(uuid,integer,uuid,text,integer,integer,boolean)',
         '    SELECT preflight.* INTO v_preflight',
         $new$    IF EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_vertex_incident_checkpoint_recoveries enrolled ON enrolled.order_id=paid.id
        JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id=paid.id
        JOIN public.analysis_preflights rebound ON (rebound.id,rebound.user_id)=(paid.preflight_id,paid.user_id)
        JOIN public.analysis_requests source ON (source.id,source.user_id)=(enrolled.source_request_id,paid.user_id)
        JOIN public.analysis_preflights original ON original.id=source.preflight_id
        WHERE (rebound.id,rebound.target_instagram_id,rebound.admission_generation,rebound.admission_claim_token,
               rebound.status,rebound.admission_status,rebound.admission_selected_plan_id)
              =(p_preflight_id,p_target_instagram_id,p_admission_generation,p_claim_token,'ready','processing','plus')
          AND (original.admission_target_followers_count,original.admission_target_following_count)
              =(p_target_followers_count,p_target_following_count)
          AND (paid.status,fulfillment.status)=('paid','admission_pending')
          AND paid.result_request_id IS NULL AND fulfillment.request_id IS NULL
          AND fulfillment.capacity_acquired_at IS NOT NULL
          AND public.paid_plus_010417_archive_registration_v1(paid.id,enrolled.source_request_id) IS NOT NULL
    ) THEN
        RETURN QUERY SELECT * FROM public.complete_analysis_v2_preflight_admission_core_20260730140000(
            p_preflight_id,p_admission_generation,p_claim_token,p_target_instagram_id,p_target_followers_count,
            p_target_following_count,p_target_is_private);
        RETURN;
    END IF;
    SELECT preflight.* INTO v_preflight$new$),
        ('public.earlybird_provider_run_adoption_ready(uuid,uuid,uuid)',
         '    ELSE public.earlybird_provider_run_adoption_ready_pre_pfe3(',
         $new$    WHEN public.paid_plus_010417_archive_registration_v1(p_order_id,p_failed_request_id) IS NOT NULL THEN
        public.earlybird_vertex_incident_rebound_admission_ready(p_order_id,p_failed_request_id,p_recovery_preflight_id)
    ELSE public.earlybird_provider_run_adoption_ready_pre_pfe3($new$),
        ('public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)',
         '    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
        RETURN public.resolve_paid_plus_010417_archive_provider_v1(p_request_id,p_job_key,p_claim_token,p_operation_key,
            p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd);
    END IF;
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN$new$),
        ('public.paid_coupon_profile_replay_load_adoption(uuid,text,uuid,text,text)',
         '    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
        RETURN public.read_paid_plus_010417_archive_adoption_v1(p_request_id,p_job_key,p_claim_token,p_operation_key,p_provider_input_hash);
    END IF;
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN$new$),
        ('public.checkpoint_analysis_v2_dag_manifest(uuid,text,text,uuid,text,jsonb)',
         '    IF p_manifest IS NULL',
         $new$    IF p_manifest_kind IN ('relationships','target_evidence')
       AND public.paid_plus_010417_archive_was_registered_v1(p_request_id) THEN
        IF NOT EXISTS (
            SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request_id) scope
            JOIN public.analysis_v2_dag_stage_manifests original
              ON (original.request_id,original.stage_kind,original.revision,original.result_hash)
               = (scope.source_request_id,p_manifest_kind,(p_manifest->>'revision')::integer,p_manifest->>'resultHash')
            WHERE p_manifest_kind <> 'relationships' OR (
                SELECT count(*) FROM (
                    SELECT 'profile' kind,x item FROM jsonb_array_elements(p_manifest->'profileBatches') x
                    UNION ALL
                    SELECT 'private_name',x FROM jsonb_array_elements(p_manifest->'privateNameBatches') x
                ) topology
                JOIN public.analysis_v2_dag_batch_topology prior
                  ON (prior.request_id,prior.topology_kind,prior.batch,prior.item_count,prior.input_hash)
                   = (scope.source_request_id,topology.kind,(topology.item->>'batch')::integer,
                       (topology.item->>'itemCount')::integer,topology.item->>'inputHash')
            ) = 17
        ) THEN RAISE EXCEPTION 'PAID_PLUS_010417_ARCHIVE_MANIFEST_DRIFT'; END IF;
    END IF;

    IF p_manifest IS NULL$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         '    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id)' || chr(10) ||
             '       AND public.paid_basic_204532_first_reverse_allowed_v1(',
         $new$    IF public.paid_plus_010417_archive_was_registered_v1(p_request_id)
       AND public.paid_plus_010417_first_reverse_allowed_v1(p_request_id,p_job_key,p_claim_token,p_operation_key,
           p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) IS NOT TRUE THEN
        RAISE EXCEPTION 'PAID_PLUS_010417_NEW_PROVIDER_RESERVATION_BLOCKED';
    END IF;
    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id)
       AND public.paid_basic_204532_first_reverse_allowed_v1($new$)
    ) AS patches(routine, previous, replacement) LOOP
        definition := pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition, patch.previous)) <> 2 THEN
            RAISE EXCEPTION 'PAID_PLUS_010417_ARCHIVE_ROUTINE_DRIFT %', patch.routine;
        END IF;
        EXECUTE replace(definition, patch.previous, patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_plus_010417_archive_receipts_v1(uuid),
    public.paid_plus_010417_archive_source_v1(uuid,uuid),
    public.paid_plus_010417_archive_registration_v1(uuid,uuid),
    public.paid_plus_010417_archive_was_registered_v1(uuid),
    public.paid_plus_010417_archive_scope_v1(uuid),
    public.enqueue_paid_plus_010417_archive_successor_v1(uuid,uuid,jsonb,text),
    public.resolve_paid_plus_010417_archive_provider_v1(uuid,text,uuid,text,text,text,text,text,numeric),
    public.read_paid_plus_010417_archive_adoption_v1(uuid,text,uuid,text,text),
    public.paid_plus_010417_first_reverse_allowed_v1(uuid,text,uuid,text,text,text,text,numeric)
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
