-- Read-only proof of retained AI outputs for the two signed female candidates
-- whose candidate audit rows do not contain an operation pointer.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
SET LOCAL TimeZone = 'UTC';

WITH eligible AS MATERIALIZED (
    SELECT o.id AS order_id, o.user_id, o.result_request_id AS request_id
    FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id) = (o.id, o.result_request_id)
    JOIN public.analysis_requests r ON (r.id, r.user_id) = (f.request_id, o.user_id)
    WHERE o.paid_at >= timestamptz '2026-12-02 20:45:32+09'
      AND o.paid_at < timestamptz '2026-12-02 20:45:33+09'
      AND (o.plan_id, o.expected_amount_krw, o.actual_amount_krw) = ('basic', 3900, 3900)
      AND (o.status, f.status, r.status) = ('analysis_in_progress', 'manual_review', 'failed')
      AND r.idempotency_key = 'earlybird:' || o.id::text || '.r1'
      AND NOT o.operator_paid_checkout_pilot
      AND o.actual_groble_product_id = o.expected_groble_product_id
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w
          WHERE (w.order_id, w.payment_id, w.product_id, w.amount_krw, w.event_type, w.disposition) =
                (o.id, o.payment_id, o.expected_groble_product_id, 3900, 'payment.completed', 'accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id = o.payment_id
          AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw, 0) > 0
               OR w.event_type IN ('payment.refunded', 'payment.cancel_requested')))
), target AS MATERIALIZED (
    SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible) = 1
), lineage AS MATERIALIZED (
    SELECT r.id AS request_id, (r.id = t.request_id) AS current
    FROM target t JOIN public.analysis_requests r ON r.user_id = t.user_id
      AND r.idempotency_key IN ('earlybird:' || t.order_id::text, 'earlybird:' || t.order_id::text || '.r1')
), subjects AS MATERIALIZED (
    SELECT c.candidate_id, 'profile:' || c.username AS profile_selection,
           row_number() OVER (ORDER BY c.mutual_ordinal) AS slot
    FROM target t JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id, g.revision) = (t.request_id, 2)
    JOIN public.analysis_order_audit_candidates c ON (c.request_id, c.version) = (g.request_id, g.bundle_version)
    WHERE NOT c.is_private AND g.decisions->>c.candidate_id = 'female'
      AND c.candidate_id = public.analysis_v2_result_candidate_id(c.username)
      AND g.revision = (SELECT max(q.revision) FROM public.analysis_v2_paid_gender_reviews q
                        WHERE q.request_id = t.request_id)
      AND g.bundle_version = (SELECT max(q.version) FROM public.analysis_order_audit_bundles q
                             WHERE q.request_id = t.request_id)
      AND NOT EXISTS (SELECT FROM lineage l JOIN public.analysis_order_audit_candidates history
          ON (history.request_id, history.candidate_id) = (l.request_id, c.candidate_id)
          WHERE history.gender_operation_key IS NOT NULL OR history.feature_operation_key IS NOT NULL
             OR history.gender_resolution_operation_key IS NOT NULL OR history.partner_safety_operation_key IS NOT NULL)
), saved AS MATERIALIZED (
    SELECT l.*, s.job_key, s.operation_key, s.stage, s.result_json, s.completed_at
    FROM lineage l JOIN public.analysis_v2_scheduler_operations s ON s.request_id = l.request_id
    WHERE s.status = 'ready' AND s.stage IN ('genderTriage', 'featureAnalysis')
      AND s.result_json->>'operationKey' = s.operation_key
), members AS MATERIALIZED (
    SELECT s.*, m.entry->>'source' AS source, m.entry->>'accountId' AS account_id,
           m.entry->>'resultHash' AS result_hash, m.entry->'result' AS body
    FROM saved s
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.result_json->'results') = 'array'
        THEN s.result_json->'results' ELSE '[]'::jsonb END) AS m(entry)
    WHERE s.stage = 'genderTriage'
    UNION ALL
    SELECT s.*, s.result_json->>'source', NULL, s.result_json->>'resultHash', s.result_json->'result'
    FROM saved s WHERE s.stage = 'featureAnalysis'
), exact AS MATERIALIZED (
    SELECT q.slot, m.*, a.attempt,
           public.analysis_v2_valid_ai_result_envelope(content.value,
             public.analysis_v2_ai_canonical_json_text(content.value),
             coalesce(m.result_hash, encode(sha256(
                 convert_to('analysis-v2-ai-result-content:v1', 'UTF8') || decode('00', 'hex') ||
                 convert_to(public.analysis_v2_ai_canonical_json_text(content.value), 'UTF8')), 'hex'))) AS canonical,
           m.stage <> 'featureAnalysis' OR public.analysis_v2_result_valid_public_copy(
                m.body->'features'->>'oneLineOverview', 180) AS usable_copy,
           m.stage <> 'genderTriage' OR m.account_id ~ '^account:[a-f0-9]{64}$' AS account_bound,
           recorded.input_hash, recorded.media_snapshot_hash
    FROM members m
    JOIN subjects q ON m.body->'analyzedSelectionIds' ? q.profile_selection
    JOIN target t ON true
    JOIN public.analysis_v2_ai_attempts a
      ON (a.request_id, a.job_key, a.operation_key, a.stage) = (m.request_id, m.job_key, m.operation_key, m.stage)
    JOIN public.vertex_ai_budget_reservations b
      ON (b.run_id, b.order_id, b.operation_key, b.attempt, b.model_name, b.model_location) =
         (a.request_id::text, t.order_id::text, a.operation_key, a.attempt, a.model_name, a.location)
    CROSS JOIN LATERAL (VALUES (
        CASE WHEN m.stage = 'genderTriage' THEN m.body->'assessment' ELSE m.body->'features' END
    )) AS content(value)
    LEFT JOIN public.analysis_v2_ai_result_checkpoints recorded
      ON (recorded.request_id, recorded.job_key, recorded.operation_key, recorded.stage, recorded.attempt) =
         (a.request_id, a.job_key, a.operation_key, a.stage, a.attempt)
    WHERE (SELECT count(*) FROM subjects) = 2
      AND m.source = 'checkpoint' AND a.status = 'success' AND a.finish_reason = 'STOP'
      AND a.usage_complete AND a.terminalized_at <= m.completed_at
      AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd = a.metered_estimated_cost_usd
), evidence AS MATERIALIZED (
    SELECT x.slot, x.current, x.stage, x.canonical, x.usable_copy, x.account_bound,
           jsonb_array_length(x.body->'analyzedSelectionIds') AS selected_images,
           x.input_hash IS NOT NULL AND x.media_snapshot_hash IS NOT NULL AS native_input_hashes_present,
           encode(sha256(convert_to(concat_ws(chr(10), 'paid-basic-204532-unlinked-ai:v1',
                x.request_id::text, x.job_key, x.operation_key, x.attempt::text, x.result_hash,
                x.account_id, x.input_hash, x.media_snapshot_hash,
                public.analysis_v2_ai_canonical_json_text(x.body)), 'UTF8')), 'hex') AS evidence_sha
    FROM exact x
), feature_attempts AS MATERIALIZED (
    SELECT l.current, a.request_id, a.job_key, a.operation_key, a.attempt, a.status, a.prompt_version
    FROM lineage l JOIN public.analysis_v2_ai_attempts a ON a.request_id = l.request_id
    WHERE a.stage = 'featureAnalysis' OR a.operation_key LIKE 'feature-analysis:%'
), feature_attribution AS MATERIALIZED (
    SELECT f.*,
           EXISTS (SELECT FROM saved s
               WHERE (s.request_id, s.job_key, s.operation_key, s.stage) =
                     (f.request_id, f.job_key, f.operation_key, 'featureAnalysis')
                 AND EXISTS (
                     SELECT FROM jsonb_array_elements_text(
                          CASE WHEN jsonb_typeof(s.result_json->'result'->'analyzedSelectionIds') = 'array'
                               THEN s.result_json->'result'->'analyzedSelectionIds' ELSE '[]'::jsonb END) selected
                     WHERE selected LIKE 'profile:%')) AS has_profile_selection,
           EXISTS (SELECT FROM public.analysis_order_audit_candidates c
               WHERE (c.request_id, c.feature_operation_key) = (f.request_id, f.operation_key)) AS has_audit_pointer,
           EXISTS (SELECT FROM exact e
               WHERE (e.request_id, e.job_key, e.operation_key, e.attempt, e.stage, e.slot) =
                     (f.request_id, f.job_key, f.operation_key, f.attempt, 'featureAnalysis', 2)) AS confirms_slot_two
    FROM feature_attempts f
), feature_groups AS (
    SELECT f.current, f.status, f.prompt_version, count(*) AS attempts,
           count(*) FILTER (WHERE NOT (f.has_profile_selection OR f.has_audit_pointer)) AS unattributed,
           count(*) FILTER (WHERE f.confirms_slot_two) AS linked_to_slot_two
    FROM feature_attribution f
    GROUP BY f.current, f.status, f.prompt_version
), reprojected_keys(slot, operation_sha) AS (
    -- GET-only YS_204532_EXACT_FEATURE_IDENTITY proof. Slot 1 matched the
    -- already known original feature operation as a positive control.
    VALUES (1, '86acf8a06596c26af5dab0c109d81b8fef4a93db5a0bfe6d5ba186729dd6697c'),
           (2, '6b108715850e13605d6d2ca1a73731ff64bc970c42e6cd77a7f91455790ceacf')
), reprojected_attempts AS (
    SELECT k.slot, f.current, f.attempt, f.status, a.finish_reason, a.usage_complete, a.media_count,
           b.state AS reservation_state, b.usage_unknown, b.actual_cost_usd,
           b.actual_cost_usd = a.metered_estimated_cost_usd AS cost_matches_receipt,
           s.result_json->>'source' AS scheduler_result_source,
           public.analysis_v2_valid_ai_result_envelope(s.result_json->'result'->'features',
                public.analysis_v2_ai_canonical_json_text(s.result_json->'result'->'features'),
                s.result_json->>'resultHash') AS canonical_result
    FROM reprojected_keys k
    JOIN feature_attempts f ON k.operation_sha = encode(sha256(convert_to(f.operation_key, 'UTF8')), 'hex')
    JOIN target t ON true
    JOIN public.analysis_v2_ai_attempts a
      ON (a.request_id, a.job_key, a.operation_key, a.attempt) = (f.request_id, f.job_key, f.operation_key, f.attempt)
    LEFT JOIN public.vertex_ai_budget_reservations b
      ON (b.run_id, b.order_id, b.operation_key, b.attempt, b.model_name, b.model_location) =
         (a.request_id::text, t.order_id::text, a.operation_key, a.attempt, a.model_name, a.location)
    LEFT JOIN saved s
      ON (s.request_id, s.job_key, s.operation_key, s.stage) = (a.request_id, a.job_key, a.operation_key, a.stage)
)
SELECT
    (SELECT count(*) FROM subjects) AS exact_subjects,
    (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.slot, e.stage, e.current), '[]'::jsonb) FROM evidence e)
        AS proven_profile_linked_results,
    (SELECT coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.current, f.status, f.prompt_version), '[]'::jsonb)
        FROM feature_groups f) AS feature_attempt_groups,
    (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.slot, a.current, a.attempt), '[]'::jsonb)
        FROM reprojected_attempts a) AS exact_feature_attempts,
    (SELECT count(*) FROM target t
        JOIN public.vertex_ai_budget_reservations b ON b.order_id = t.order_id::text
        WHERE b.operation_key LIKE 'feature-analysis:%'
          AND NOT EXISTS (SELECT FROM feature_attempts a
              WHERE (a.request_id::text, a.operation_key, a.attempt) = (b.run_id, b.operation_key, b.attempt)))
        AS feature_reservations_without_historical_attempt,
    (SELECT count(*) FROM lineage l JOIN public.vertex_ai_budget_reservations b ON b.run_id = l.request_id::text
        WHERE b.usage_unknown AND b.operation_key LIKE 'gender-resolution:%') AS preserved_unknown_resolver_usage;
ROLLBACK;
