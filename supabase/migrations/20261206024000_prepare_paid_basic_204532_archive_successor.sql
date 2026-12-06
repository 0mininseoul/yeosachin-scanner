BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

CREATE TABLE public.paid_basic_204532_archive_enrollments (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE RESTRICT,
    original_request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE RESTRICT,
    source_request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE RESTRICT,
    preflight_id uuid NOT NULL UNIQUE REFERENCES public.analysis_preflights(id) ON DELETE RESTRICT,
    review_revision integer NOT NULL CHECK (review_revision = 2),
    bundle_version integer NOT NULL,
    marker jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (original_request_id <> source_request_id),
    FOREIGN KEY (source_request_id, review_revision)
        REFERENCES public.analysis_v2_paid_gender_reviews(request_id, revision) ON DELETE RESTRICT
);
ALTER TABLE public.paid_basic_204532_archive_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_204532_archive_enrollments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_basic_204532_archive_enrollments FROM PUBLIC, anon, authenticated, service_role;

-- Only these nine settled receipts are eligible. In particular, the original
-- profile/target runs are outside this provider inheritance contract.
CREATE FUNCTION public.paid_basic_204532_provider_sources_v1(p_original uuid, p_source uuid)
RETURNS SETOF public.analysis_v2_provider_runs
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT p.*
    FROM public.analysis_v2_provider_runs p
    WHERE (p.logical_provider, p.credential_slot, p.status) = ('apify', 'secondary', 'succeeded')
      AND p.run_id IS NOT NULL AND p.run_started_at IS NOT NULL AND p.terminalized_at IS NOT NULL
      AND p.actual_usage_usd IS NOT NULL AND p.usage_reconciled_at IS NOT NULL
      AND (
          (p.request_id = p_original AND p.job_key = 'track:relationships:collect'
           AND p.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
           AND split_part(p.operation_key, ':', 1) IN ('relationship-followers', 'relationship-following'))
          OR
          (p.request_id = p_source AND p.actor_id = 'apify/instagram-profile-scraper' AND (
              (p.job_key = 'track:target-evidence:collect'
               AND split_part(p.operation_key, ':', 1) = 'target-profile')
              OR (p.job_key ~ '^track:profiles:batch:[0-5]$'
                  AND split_part(p.operation_key, ':', 1) = 'profile-fallback')
          ))
      );
$$;

CREATE FUNCTION public.paid_basic_204532_provider_digest_v1(p_original uuid, p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' SET TimeZone = 'UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(p) ORDER BY p.job_key, p.operation_key)::text, 'UTF8')), 'hex')
    FROM public.paid_basic_204532_provider_sources_v1(p_original, p_source) p
    HAVING count(*) = 9 AND count(DISTINCT p.run_id) = 9
       AND count(DISTINCT (p.job_key, split_part(p.operation_key, ':', 1))) = 9;
$$;

CREATE FUNCTION public.paid_basic_204532_source_proof_v1(p_order uuid, p_original uuid, p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' SET TimeZone = 'UTC' AS $$
    WITH exact AS MATERIALIZED (
        SELECT o.id, g.bundle_version, g.operator_hash, b.bundle_hash,
               public.paid_basic_204532_provider_digest_v1(p_original, p_source) AS provider_digest
        FROM public.earlybird_orders o
        JOIN public.users u ON u.id = o.user_id AND u.lifecycle = 'active'
        JOIN public.analysis_requests original ON (original.id, original.user_id, original.idempotency_key) =
            (p_original, o.user_id, 'earlybird:' || o.id::text)
        JOIN public.analysis_requests source ON (source.id, source.user_id, source.idempotency_key) =
            (p_source, o.user_id, 'earlybird:' || o.id::text || '.r1')
        JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id, g.revision) = (source.id, 2)
        JOIN public.analysis_order_audit_bundles b ON (b.request_id, b.version) = (source.id, g.bundle_version)
        WHERE o.id = p_order AND o.paid_at >= timestamptz '2026-12-02 20:45:32+09'
          AND o.paid_at < timestamptz '2026-12-02 20:45:33+09'
          AND (o.plan_id, o.expected_amount_krw, o.actual_amount_krw) = ('basic', 3900, 3900)
          AND o.status IN ('paid', 'analysis_in_progress') AND NOT o.operator_paid_checkout_pilot
          AND o.seller_reference_confirmed_at IS NOT NULL
          AND o.actual_groble_product_id = o.expected_groble_product_id
          AND (original.pipeline_version, original.status) = ('v2', 'failed')
          AND (source.pipeline_version, source.status, source.error_message, source.plan_access_mode_snapshot,
               source.selected_plan_id_snapshot) =
              ('v2', 'failed', 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE', 'production', 'basic')
          AND (source.policy_versions_snapshot->>'aiStage', source.policy_versions_snapshot->>'scheduler') =
              ('ai-stage-policy-v2.11', 'ai-scheduler-v1')
          AND NOT source.public_display_name_triage
          AND (b.public_total, b.followers_collected, b.following_collected) = (151, 322, 330)
          AND g.revision = (SELECT max(r.revision) FROM public.analysis_v2_paid_gender_reviews r
                            WHERE r.request_id = source.id)
          AND g.bundle_version = (SELECT max(a.version) FROM public.analysis_order_audit_bundles a
                                  WHERE a.request_id = source.id)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events w
              WHERE (w.order_id, w.payment_id, w.product_id, w.amount_krw, w.event_type, w.disposition) =
                    (o.id, o.payment_id, o.expected_groble_product_id, 3900, 'payment.completed', 'accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id = o.payment_id
              AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw, 0) > 0
                   OR w.event_type IN ('payment.refunded', 'payment.cancel_requested')))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate
                          WHERE duplicate.payment_id = o.payment_id AND duplicate.id <> o.id)
    ), ledgers AS (
        SELECT encode(sha256(convert_to(
                   coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.reservation_key)::text, '[]'), 'UTF8')), 'hex') AS digest
        FROM exact
        JOIN public.vertex_ai_budget_reservations b ON b.order_id = exact.id::text
        WHERE b.run_id IN (p_original::text, p_source::text)
        HAVING count(*) FILTER (WHERE b.usage_unknown) = 4
           AND count(*) FILTER (WHERE b.usage_unknown AND b.operation_key LIKE 'gender-resolution:%') = 4
           AND count(*) FILTER (WHERE b.usage_unknown AND b.run_id = p_original::text) = 3
    )
    SELECT jsonb_build_object('bundleVersion', e.bundle_version, 'reviewSignature', e.operator_hash,
        'bundleDigest', e.bundle_hash, 'providerDigest', e.provider_digest, 'priorLedgerDigest', l.digest)
    FROM exact e CROSS JOIN ledgers l WHERE e.provider_digest IS NOT NULL;
$$;

CREATE FUNCTION public.enqueue_paid_basic_204532_archive_successor_v1(
    p_order uuid, p_source uuid, p_provider_sha text, p_old_task_sha text, p_external_receipt_sha text,
    p_media_sha text
) RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    prior public.analysis_preflights%ROWTYPE;
    original_request uuid;
    prior_failure public.analysis_v2_failure_receipts%ROWTYPE;
    new_preflight uuid := gen_random_uuid();
    proof jsonb;
    now_at timestamptz := clock_timestamp();
BEGIN
    IF (p_provider_sha ~ '^[a-f0-9]{64}$' AND p_old_task_sha ~ '^[a-f0-9]{64}$'
        AND p_external_receipt_sha ~ '^[a-f0-9]{64}$' AND p_media_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active = 2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order::text, 0)) THEN RETURN 'retry'; END IF;

    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.id = p_order
      AND o.paid_at >= timestamptz '2026-12-02 20:45:32+09' AND o.paid_at < timestamptz '2026-12-02 20:45:33+09'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF EXISTS (SELECT FROM public.paid_basic_204532_archive_enrollments e
               WHERE (e.order_id, e.source_request_id) = (p_order, p_source)) THEN
        RETURN 'already_enrolled';
    END IF;
    IF (paid.result_request_id, paid.status) IS DISTINCT FROM (p_source, 'analysis_in_progress') THEN
        RETURN 'blocked';
    END IF;
    SELECT * INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id, f.status) = (p_order, p_source, 'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR fulfillment.next_attempt_at >= timestamptz '2099-01-01+00' THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO prior FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id, p.status, p.access_mode, p.admission_status) =
          (paid.preflight_id, paid.user_id, p_source, 'consumed', 'production', 'ready')
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR prior.capacity_required_plan_id IS NULL OR prior.required_plan_id IS NULL
       OR prior.plan_cards_snapshot IS NULL THEN RETURN 'blocked'; END IF;
    SELECT r.id INTO original_request FROM public.analysis_requests r
    WHERE (r.user_id, r.idempotency_key) = (paid.user_id, 'earlybird:' || p_order::text) FOR SHARE;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status) = (p_source, paid.user_id, paid.preflight_id, 'failed') FOR SHARE;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    proof := public.paid_basic_204532_source_proof_v1(p_order, original_request, p_source);
    IF proof IS NULL OR proof->>'providerDigest' IS DISTINCT FROM p_provider_sha
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id
                  AND (r.status IN ('pending', 'processing')
                       OR (r.idempotency_key LIKE 'earlybird:' || p_order::text || '.r%'
                           AND r.idempotency_key <> 'earlybird:' || p_order::text || '.r1')))
       OR EXISTS (SELECT FROM public.analysis_preflights p WHERE p.user_id = paid.user_id
                  AND p.status IN ('pending', 'processing', 'ready'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id IN (original_request, p_source))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id IN (original_request, p_source))
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id = p_order)
       OR public.paid_result_email_recipient(paid.id, paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id IN (original_request, p_source)
                  AND (j.status NOT IN ('failed', 'completed', 'cancelled') OR j.lease_token IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l
                  WHERE l.request_id IN (original_request, p_source) AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p
                  WHERE p.request_id IN (original_request, p_source) AND p.status IN ('starting', 'running'))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id IN (original_request, p_source)
                  AND l.state IN ('leased', 'quarantined') AND l.expires_at > now_at)
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments e WHERE e.order_id = p_order)
       OR EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries e WHERE e.order_id = p_order)
       OR NOT EXISTS (SELECT FROM public.maintenance_jobs h
           WHERE (h.kind, h.state, h.payload->>'legacy_source_table', h.payload->'legacy_primary_key'->>'order_id',
                  h.payload->'legacy_row'->>'failed_request_id') =
                 ('recovery', 'succeeded', 'earlybird_schema_failure_recoveries', p_order::text, original_request::text)
             AND h.content_hash = encode(sha256(convert_to(h.payload::text, 'UTF8')), 'hex'))
    THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO prior_failure FROM public.analysis_v2_failure_receipts f
    JOIN public.analysis_v2_provider_cleanup_intents c
      ON (c.request_id, c.failed_job_key, c.failed_job_input_hash, c.failed_claim_token, c.error_code) =
         (f.request_id, f.failed_job_key, f.failed_job_input_hash, f.failed_claim_token, f.error_code)
    JOIN public.analysis_pipeline_jobs j
      ON (j.request_id, j.job_key, j.input_hash) = (f.request_id, f.failed_job_key, f.failed_job_input_hash)
    WHERE (f.request_id, f.failed_job_key, f.error_code) =
          (p_source, 'coordinator:join:primary-evidence', 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
      AND c.completed_at IS NOT NULL
      AND (j.status, j.dispatch_state, j.dispatch_workload_role, j.dispatch_contract_version) = ('failed', 'delivered', 'paid', 2)
      AND encode(sha256(convert_to(j.dispatch_task_name, 'UTF8')), 'hex') = p_old_task_sha
    FOR SHARE OF f, c, j NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    -- Keep the existing failure and payment history. A fresh paid preflight
    -- lets the canonical fulfillment claim allocate the next request suffix.
    INSERT INTO public.analysis_preflights (
        id, user_id, idempotency_key, target_instagram_id, status,
        exclusion_decision, excluded_instagram_id, access_mode,
        launch_status_snapshot, plan_catalog_snapshot, plan_cards_snapshot,
        pricing_version, pricing_snapshot, policy_versions_snapshot,
        target_followers_count, target_following_count, target_is_private,
        capacity_required_plan_id, required_plan_id, order_scoped_apify_credential_slot,
        created_at, updated_at, expires_at, ready_at
    ) VALUES (
        new_preflight, paid.user_id, 'earlybird.fulfillment.' || replace(p_order::text, '-', '') || '.r2',
        paid.target_instagram_id, 'ready', paid.exclusion_decision, paid.excluded_instagram_id, 'production',
        prior.launch_status_snapshot, prior.plan_catalog_snapshot, prior.plan_cards_snapshot,
        prior.pricing_version, prior.pricing_snapshot, prior.policy_versions_snapshot,
        paid.target_followers_count, paid.target_following_count, false,
        prior.capacity_required_plan_id, prior.required_plan_id, paid.concierge_apify_credential_slot,
        now_at, now_at, now_at + interval '30 minutes', now_at
    );
    INSERT INTO public.paid_basic_204532_archive_enrollments (
        order_id, original_request_id, source_request_id, preflight_id, review_revision, bundle_version, marker
    ) VALUES (
        p_order, original_request, p_source, new_preflight, 2, (proof->>'bundleVersion')::integer,
        jsonb_build_object('sourceProof', proof, 'externalReceiptDigest', p_external_receipt_sha,
            'oldTaskDigest', p_old_task_sha, 'mediaDigest', p_media_sha)
    );
    UPDATE public.earlybird_orders SET preflight_id = new_preflight, status = 'paid', result_request_id = NULL,
        updated_at = now_at WHERE id = p_order;
    UPDATE public.earlybird_fulfillments SET status = 'admission_pending', request_id = NULL,
        attempt_count = 0, next_attempt_at = now_at, operator_admitted_at = now_at,
        capacity_queued_at = coalesce(capacity_queued_at, paid.paid_at), capacity_acquired_at = NULL,
        last_error_code = NULL, last_error_at = NULL, manual_review_at = NULL, completed_at = NULL,
        updated_at = now_at WHERE order_id = p_order;
    RETURN 'admission_pending';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

CREATE FUNCTION public.paid_basic_204532_archive_was_registered_v1(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_204532_archive_enrollments e
        JOIN public.analysis_requests r ON r.preflight_id = e.preflight_id
        WHERE r.id = p_request
    );
$$;

-- The profile wrapper seals the validated manifest in the same transaction
-- as enrollment. An owner calling the inner helper alone cannot admit work.
CREATE FUNCTION public.paid_basic_204532_media_seal_matches_v1(p_marker jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
    SELECT (p_marker->>'profileDigest' ~ '^[a-f0-9]{64}$'
        AND jsonb_typeof(p_marker->'profileMedia') = 'array'
        AND p_marker->>'mediaDigest' = encode(sha256(convert_to((p_marker->'profileMedia')::text, 'UTF8')), 'hex')) IS TRUE;
$$;

CREATE FUNCTION public.paid_basic_204532_archive_scope_v1(p_request uuid)
RETURNS TABLE(order_id uuid, original_request_id uuid, source_request_id uuid,
              review_revision integer, bundle_version integer, marker jsonb)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT e.order_id, e.original_request_id, e.source_request_id, e.review_revision, e.bundle_version, e.marker
    FROM public.paid_basic_204532_archive_enrollments e
    JOIN public.earlybird_orders o ON (o.id, o.preflight_id, o.result_request_id, o.status) =
        (e.order_id, e.preflight_id, p_request, 'analysis_in_progress')
    JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id, f.status) =
        (e.order_id, p_request, 'analysis_in_progress')
    JOIN public.analysis_requests r ON (r.id, r.user_id, r.preflight_id, r.idempotency_key) =
        (p_request, o.user_id, e.preflight_id, 'earlybird:' || e.order_id::text || '.r2')
    JOIN public.analysis_requests source ON source.id = e.source_request_id
    WHERE f.capacity_acquired_at IS NOT NULL
      AND (r.status, r.pipeline_version, r.plan_access_mode_snapshot, r.selected_plan_id_snapshot) =
          ('processing', 'v2', 'production', 'basic')
      AND r.policy_versions_snapshot = source.policy_versions_snapshot AND NOT r.public_display_name_triage
      AND (r.target_instagram_id, r.exclusion_decision_snapshot, r.excluded_instagram_id) IS NOT DISTINCT FROM
          (o.target_instagram_id, o.exclusion_decision, o.excluded_instagram_id)
      AND public.paid_basic_204532_media_seal_matches_v1(e.marker)
      AND e.marker->'sourceProof' = public.paid_basic_204532_source_proof_v1(
          e.order_id, e.original_request_id, e.source_request_id);
$$;

CREATE FUNCTION public.paid_basic_204532_archive_adoption_ready_v1(p_order uuid, p_original uuid, p_preflight uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_204532_archive_enrollments e
        JOIN public.earlybird_orders o ON (o.id, o.preflight_id, o.status) = (p_order, p_preflight, 'paid')
        JOIN public.analysis_preflights p ON (p.id, p.user_id, p.status, p.access_mode) =
            (p_preflight, o.user_id, 'ready', 'production')
        WHERE (e.order_id, e.original_request_id, e.preflight_id) = (p_order, p_original, p_preflight)
          AND o.result_request_id IS NULL AND p.consumed_request_id IS NULL
          AND public.paid_basic_204532_media_seal_matches_v1(e.marker)
          AND e.marker->'sourceProof' = public.paid_basic_204532_source_proof_v1(p_order, p_original, e.source_request_id)
    );
$$;

CREATE FUNCTION public.finish_paid_basic_204532_archive_preflight_v1(
    p_preflight uuid, p_generation integer, p_claim uuid
) RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    archived record;
    outcome text;
BEGIN
    IF NOT EXISTS (SELECT FROM public.paid_basic_204532_archive_enrollments e WHERE e.preflight_id = p_preflight) THEN
        RETURN NULL;
    END IF;
    SELECT p.target_instagram_id AS target, prior.admission_target_followers_count AS followers,
           prior.admission_target_following_count AS following
      INTO STRICT archived
    FROM public.paid_basic_204532_archive_enrollments e
    JOIN public.earlybird_orders o ON (o.id, o.preflight_id, o.status) = (e.order_id, e.preflight_id, 'paid')
    JOIN public.earlybird_fulfillments f ON f.order_id = o.id
    JOIN public.analysis_preflights p ON (p.id, p.user_id, p.access_mode, p.admission_selected_plan_id) =
        (e.preflight_id, o.user_id, 'production', o.plan_id)
    JOIN public.analysis_requests source ON source.id = e.source_request_id
    JOIN public.analysis_preflights prior ON
        (prior.id, prior.user_id, prior.consumed_request_id, prior.status, prior.access_mode,
         prior.admission_status, prior.admission_selected_plan_id) =
        (source.preflight_id, o.user_id, source.id, 'consumed', 'production', 'ready', o.plan_id)
    WHERE e.preflight_id = p_preflight AND p.target_instagram_id = o.target_instagram_id
      AND prior.admission_refreshed_at IS NOT NULL AND p.policy_versions_snapshot = source.policy_versions_snapshot
      AND f.status IN ('admission_pending', 'retryable_failure') AND f.capacity_acquired_at IS NOT NULL
      AND f.request_id IS NULL AND o.result_request_id IS NULL
      AND public.paid_basic_204532_media_seal_matches_v1(e.marker)
      AND e.marker->'sourceProof' = public.paid_basic_204532_source_proof_v1(
          e.order_id, e.original_request_id, e.source_request_id);
    IF archived.followers IS NULL OR archived.following IS NULL THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_PREFLIGHT_SOURCE_UNAVAILABLE';
    END IF;
    SELECT result.admission_status INTO STRICT outcome
    FROM public.complete_analysis_v2_preflight_admission(
        p_preflight, p_generation, p_claim, archived.target, archived.followers, archived.following, false
    ) result;
    RETURN outcome;
EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'PAID_BASIC_204532_PREFLIGHT_SOURCE_UNAVAILABLE';
END;
$$;

CREATE FUNCTION public.resolve_paid_basic_204532_archive_provider_v1(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_operation_key text, p_input_hash text,
    p_logical_provider text, p_actor_id text, p_credential_slot text, p_max_charge_usd numeric
) RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    scope record;
    receipt public.analysis_v2_provider_runs%ROWTYPE;
    current_job_hash text;
    source_job_hash text;
    source_operation text := p_operation_key;
    source_input text := p_input_hash;
    target_username text;
BEGIN
    SELECT * INTO STRICT scope FROM public.paid_basic_204532_archive_scope_v1(p_request_id);
    SELECT j.input_hash INTO current_job_hash FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.status, j.lease_token, j.claim_workload_role, j.claim_contract_version) =
          (p_request_id, p_job_key, 'processing', p_claim_token, 'paid', 2)
      AND j.lease_expires_at > clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_204532_PROVIDER_FENCE_MISMATCH'; END IF;
    IF p_job_key = 'track:target-evidence:collect' AND p_operation_key LIKE 'target-profile:%' THEN
        SELECT o.target_instagram_id INTO STRICT target_username FROM public.earlybird_orders o WHERE o.id = scope.order_id;
        SELECT j.input_hash INTO STRICT source_job_hash
        FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id, j.job_key, j.status) = (scope.source_request_id, p_job_key, 'completed');
        IF NOT EXISTS (SELECT FROM public.paid_coupon_profile_replay_provider_key(
            'target-profile', ARRAY['target-profile-fresh-v1', current_job_hash, target_username]) k
            WHERE (k.operation_key, k.input_hash) = (p_operation_key, p_input_hash)) THEN
            RAISE EXCEPTION 'PAID_BASIC_204532_PROVIDER_SOURCE_UNAVAILABLE';
        END IF;
        SELECT k.operation_key, k.input_hash INTO STRICT source_operation, source_input
        FROM public.paid_coupon_profile_replay_provider_key(
            'target-profile', ARRAY['target-profile-fresh-v1', source_job_hash, target_username]) k;
    END IF;

    SELECT p.* INTO STRICT receipt
    FROM public.paid_basic_204532_provider_sources_v1(scope.original_request_id, scope.source_request_id) p
    WHERE (p.job_key, p.operation_key, p.input_hash, p.logical_provider, p.actor_id, p.credential_slot, p.max_charge_usd) =
          (p_job_key, source_operation, source_input, p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd);
    INSERT INTO public.analysis_v2_recovery_provider_run_adoptions (
        request_id, job_key, operation_key, destination_input_hash, source_request_id, source_job_key,
        source_operation_key, source_run_id
    ) VALUES (
        p_request_id, p_job_key, p_operation_key, p_input_hash, receipt.request_id, receipt.job_key,
        receipt.operation_key, receipt.run_id
    ) ON CONFLICT (request_id, job_key, operation_key) DO NOTHING;
    IF NOT EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
        WHERE (a.request_id, a.job_key, a.operation_key, a.destination_input_hash, a.source_request_id,
               a.source_job_key, a.source_operation_key, a.source_run_id) =
              (p_request_id, p_job_key, p_operation_key, p_input_hash, receipt.request_id,
               receipt.job_key, receipt.operation_key, receipt.run_id)) THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_PROVIDER_ADOPTION_CONFLICT';
    END IF;
    RETURN jsonb_build_object('sourceRequestId', receipt.request_id, 'sourceJobKey', receipt.job_key,
        'operationKey', p_operation_key, 'inputHash', p_input_hash, 'logicalProvider', receipt.logical_provider,
        'actorId', receipt.actor_id, 'credentialSlot', receipt.credential_slot, 'maxChargeUsd', receipt.max_charge_usd,
        'runId', receipt.run_id, 'actualUsageUsd', receipt.actual_usage_usd, 'usageReconciledAt', receipt.usage_reconciled_at);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'PAID_BASIC_204532_PROVIDER_SOURCE_UNAVAILABLE';
END;
$$;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.finish_earlybird_vertex_incident_preflight(uuid,integer,uuid)',
         '    SELECT paid.id AS order_id, enrolled.source_request_id,',
         $new$    outcome := public.finish_paid_basic_204532_archive_preflight_v1(p_preflight_id,p_generation,p_claim_token);
    IF outcome IS NOT NULL THEN RETURN outcome; END IF;
    SELECT paid.id AS order_id, enrolled.source_request_id,$new$),
        ('public.earlybird_provider_run_adoption_ready(uuid,uuid,uuid)',
         $old$    SELECT public.earlybird_provider_run_adoption_ready_pre_pfe3(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    )
    OR public.earlybird_vertex_daily_incident_adoption_v1(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    )
    OR public.earlybird_pfe3_media_artifact_adoption_ready(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    );$old$,
         $new$    SELECT CASE WHEN EXISTS (
        SELECT FROM public.paid_basic_204532_archive_enrollments e
        WHERE e.preflight_id = p_recovery_preflight_id
    ) THEN public.paid_basic_204532_archive_adoption_ready_v1(p_order_id,p_failed_request_id,p_recovery_preflight_id)
    ELSE public.earlybird_provider_run_adoption_ready_pre_pfe3(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    )
    OR public.earlybird_vertex_daily_incident_adoption_v1(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    )
    OR public.earlybird_pfe3_media_artifact_adoption_ready(
        p_order_id, p_failed_request_id, p_recovery_preflight_id
    ) END;$new$),
        ('public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)',
         '    RETURN public.resolve_analysis_v2_recovery_provider_run_pre_pfe3(',
         $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        RETURN public.resolve_paid_basic_204532_archive_provider_v1(p_request_id,p_job_key,p_claim_token,
            p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd);
    END IF;
    RETURN public.resolve_analysis_v2_recovery_provider_run_pre_pfe3($new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         '    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) AND NOT (',
         $new$    IF public.paid_basic_204532_archive_was_registered_v1(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_NEW_PROVIDER_RESERVATION_BLOCKED';
    END IF;
    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) AND NOT ($new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         'CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL',
         $new$CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL
           OR public.paid_basic_204532_archive_was_registered_v1(p_request_id)$new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         'CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL',
         $new$CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL
           OR public.paid_basic_204532_archive_was_registered_v1(p_request_id)$new$)
    ) AS patches(routine, previous, replacement) LOOP
        definition := pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition, patch.previous)) <> 2 THEN
            RAISE EXCEPTION 'PAID_BASIC_204532_PROVIDER_ROUTINE_DRIFT %', patch.routine;
        END IF;
        EXECUTE replace(definition, patch.previous, patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_204532_provider_sources_v1(uuid,uuid),
    public.paid_basic_204532_provider_digest_v1(uuid,uuid),
    public.paid_basic_204532_source_proof_v1(uuid,uuid,uuid),
    public.enqueue_paid_basic_204532_archive_successor_v1(uuid,uuid,text,text,text,text),
    public.paid_basic_204532_archive_was_registered_v1(uuid), public.paid_basic_204532_archive_scope_v1(uuid),
    public.paid_basic_204532_media_seal_matches_v1(jsonb),
    public.paid_basic_204532_archive_adoption_ready_v1(uuid,uuid,uuid),
    public.finish_paid_basic_204532_archive_preflight_v1(uuid,integer,uuid),
    public.resolve_paid_basic_204532_archive_provider_v1(uuid,text,uuid,text,text,text,text,text,numeric)
FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
