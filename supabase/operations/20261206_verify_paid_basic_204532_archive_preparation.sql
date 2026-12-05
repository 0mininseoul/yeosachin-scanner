-- Read-only readiness evidence for the December 2 Basic order at 20:45:32 KST.
-- Output contains aggregate counts and booleans only.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';

WITH eligible AS MATERIALIZED (
    SELECT o.id AS order_id, o.user_id, o.result_request_id AS request_id,
           o.preflight_id
    FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f
      ON (f.order_id, f.request_id) = (o.id, o.result_request_id)
    JOIN public.analysis_requests r
      ON (r.id, r.user_id, r.preflight_id) = (f.request_id, o.user_id, o.preflight_id)
    JOIN public.users u ON u.id = o.user_id AND u.lifecycle = 'active'
    WHERE o.paid_at >= timestamptz '2026-12-02 20:45:32+09'
      AND o.paid_at < timestamptz '2026-12-02 20:45:33+09'
      AND (o.plan_id, o.expected_amount_krw, o.actual_amount_krw) = ('basic', 3900, 3900)
      AND (o.status, f.status, r.status) = ('analysis_in_progress', 'manual_review', 'failed')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND o.seller_reference_confirmed_at IS NOT NULL
      AND NOT o.operator_paid_checkout_pilot
      AND o.actual_groble_product_id = o.expected_groble_product_id
      AND r.idempotency_key = 'earlybird:' || o.id::text || '.r1'
      AND (r.pipeline_version, r.plan_access_mode_snapshot, r.selected_plan_id_snapshot) =
          ('v2', 'production', 'basic')
      AND (r.policy_versions_snapshot->>'aiStage', r.policy_versions_snapshot->>'scheduler') =
          ('ai-stage-policy-v2.11', 'ai-scheduler-v1')
      AND EXISTS (
          SELECT FROM public.earlybird_webhook_events e
          WHERE (e.order_id, e.payment_id, e.product_id, e.amount_krw,
                 e.event_type, e.disposition) =
                (o.id, o.payment_id, o.expected_groble_product_id, 3900,
                 'payment.completed', 'accepted')
      )
      AND NOT EXISTS (
          SELECT FROM public.earlybird_webhook_events e
          WHERE e.payment_id = o.payment_id
            AND (e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw, 0) > 0
                 OR e.event_type IN ('payment.refunded', 'payment.cancel_requested'))
      )
      AND NOT EXISTS (
          SELECT FROM public.earlybird_orders e
          WHERE e.payment_id = o.payment_id AND e.id <> o.id
      )
), target AS MATERIALIZED (
    SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible) = 1
), lineage AS MATERIALIZED (
    SELECT r.id AS request_id, r.status,
           CASE WHEN r.id = t.request_id THEN 'current' ELSE 'original' END AS generation
    FROM target t
    JOIN public.analysis_requests r ON r.user_id = t.user_id
     AND r.idempotency_key IN ('earlybird:' || t.order_id::text,
                              'earlybird:' || t.order_id::text || '.r1')
), review AS MATERIALIZED (
    SELECT t.*, g.revision, g.bundle_version, g.decisions
    FROM target t
    JOIN public.analysis_v2_paid_gender_reviews g ON g.request_id = t.request_id
    WHERE g.revision = 2
      AND g.revision = (SELECT max(q.revision) FROM public.analysis_v2_paid_gender_reviews q
                        WHERE q.request_id = t.request_id)
      AND g.bundle_version = (SELECT max(q.version) FROM public.analysis_order_audit_bundles q
                             WHERE q.request_id = t.request_id)
), roster AS MATERIALIZED (
    SELECT g.request_id, c.candidate_id, c.username,
           c.gender_operation_key, c.gender_result_hash,
           c.feature_operation_key, c.feature_result_hash,
           g.decisions->>c.candidate_id AS decision,
           coalesce(g.decisions->>c.candidate_id, c.final_gender_output, 'unknown') AS signed_gender
    FROM review g
    JOIN public.analysis_order_audit_candidates c
      ON (c.request_id, c.version) = (g.request_id, g.bundle_version)
    WHERE NOT c.is_private AND c.mutual_ordinal IS NOT NULL
      AND c.candidate_id = public.analysis_v2_result_candidate_id(c.username)
), payloads AS MATERIALIZED (
    SELECT s.operation_key, s.job_key, s.stage, s.result_json, s.completed_at
    FROM review g
    JOIN public.analysis_v2_scheduler_operations s ON s.request_id = g.request_id
    WHERE s.status = 'ready' AND s.job_key LIKE 'track:profile-ai:batch:%'
      AND s.stage IN ('genderTriage', 'featureAnalysis')
      AND s.result_json->>'operationKey' = s.operation_key
), settled AS MATERIALIZED (
    SELECT p.*, a.status AS attempt_status
    FROM payloads p
    JOIN review g ON true
    JOIN public.analysis_v2_ai_attempts a
      ON (a.request_id, a.job_key, a.operation_key, a.stage) =
         (g.request_id, p.job_key, p.operation_key, p.stage)
    JOIN public.vertex_ai_budget_reservations b
      ON (b.run_id, b.order_id, b.operation_key, b.attempt, b.model_name, b.model_location) =
         (a.request_id::text, g.order_id::text, a.operation_key, a.attempt, a.model_name, a.location)
    WHERE a.finish_reason = 'STOP' AND a.usage_complete AND a.terminalized_at <= p.completed_at
      AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL
      AND b.actual_cost_usd = a.metered_estimated_cost_usd
      AND (a.status = 'success' OR
           (a.status = 'response_rejected' AND p.stage = 'featureAnalysis'
            AND public.analysis_v2_has_repaired_feature_lineage_v1(
                a.request_id, p.job_key, p.operation_key, p.result_json->>'resultHash')))
), bindings AS MATERIALIZED (
    SELECT r.*,
           (SELECT count(*) FROM settled s
            CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(s.result_json->'results') = 'array'
                     THEN s.result_json->'results' ELSE '[]'::jsonb END) m
            WHERE (s.operation_key, s.stage, s.attempt_status) =
                  (r.gender_operation_key, 'genderTriage', 'success')
              AND m->>'source' = 'checkpoint'
              AND m->>'accountId' ~ '^account:[a-f0-9]{64}$'
              AND public.analysis_v2_valid_ai_result_envelope(
                  m->'result'->'assessment',
                  public.analysis_v2_ai_canonical_json_text(m->'result'->'assessment'),
                  r.gender_result_hash)) AS settled_triage,
           (SELECT count(*) FROM settled s
            WHERE (s.operation_key, s.stage, s.result_json->>'source', s.result_json->>'resultHash') =
                  (r.feature_operation_key, 'featureAnalysis', 'checkpoint', r.feature_result_hash)
              AND public.analysis_v2_valid_ai_result_envelope(
                  s.result_json->'result'->'features',
                  public.analysis_v2_ai_canonical_json_text(s.result_json->'result'->'features'),
                  r.feature_result_hash)
              AND public.analysis_v2_result_valid_public_copy(
                  s.result_json->'result'->'features'->>'oneLineOverview', 180)) AS settled_feature,
           EXISTS (SELECT FROM lineage l
                   JOIN public.analysis_order_audit_candidates c
                     ON (c.request_id, c.candidate_id) = (l.request_id, r.candidate_id)
                   WHERE c.gender_operation_key IS NOT NULL OR c.feature_operation_key IS NOT NULL
                      OR c.gender_resolution_operation_key IS NOT NULL
                      OR c.partner_safety_operation_key IS NOT NULL) AS known_operation
    FROM roster r
), provider_counts AS (
    SELECT l.generation,
           CASE WHEN p.job_key LIKE 'track:profiles:batch:%' THEN 'profiles'
                WHEN p.job_key = 'track:relationships:collect' THEN 'relationships'
                WHEN p.job_key = 'track:target-evidence:collect' THEN 'target'
                ELSE 'other' END AS phase,
           count(*) AS rows,
           count(*) FILTER (WHERE p.status = 'succeeded' AND p.run_id IS NOT NULL
                              AND p.usage_reconciled_at IS NOT NULL
                              AND p.actual_usage_usd IS NOT NULL) AS settled_success
    FROM lineage l
    JOIN public.analysis_v2_provider_runs p ON p.request_id = l.request_id
    GROUP BY l.generation, phase
), stage_counts AS (
    SELECT substr(j.job_key, 1, strpos(j.job_key || ':', ':') - 1) AS category,
           split_part(j.job_key, ':', 2) AS phase, j.status, count(*) AS rows,
           sum(j.attempt_count) AS attempts
    FROM target t
    JOIN public.analysis_pipeline_jobs j ON j.request_id = t.request_id
    GROUP BY category, phase, j.status
), unsettled AS (
    SELECT l.generation,
           CASE split_part(b.operation_key, ':', 1)
               WHEN 'gender-triage' THEN 'gender-triage'
               WHEN 'feature-analysis' THEN 'feature-analysis'
               WHEN 'gender-resolution' THEN 'gender-resolution'
               WHEN 'private-names' THEN 'private-names'
               WHEN 'partner-safety' THEN 'partner-safety'
               WHEN 'high-risk-narrative' THEN 'high-risk-narrative'
               ELSE 'other'
           END AS stage,
           count(*) AS rows,
           count(*) FILTER (WHERE b.usage_unknown) AS usage_unknown
    FROM lineage l
    JOIN public.vertex_ai_budget_reservations b ON b.run_id = l.request_id::text
    WHERE b.usage_unknown OR b.state NOT IN ('settled', 'cancelled')
    GROUP BY l.generation, stage
), triage_gaps AS (
    SELECT signed_gender, count(*) AS rows,
           count(*) FILTER (WHERE NOT known_operation) AS no_known_operation,
           count(*) FILTER (WHERE settled_feature = 1) AS with_settled_feature
    FROM bindings WHERE settled_triage <> 1
    GROUP BY signed_gender
)
SELECT jsonb_build_object(
    'eligible', (SELECT count(*) FROM eligible),
    'lineage', (SELECT jsonb_object_agg(generation, status) FROM lineage),
    'newer_successor', (SELECT EXISTS (
        SELECT FROM target t JOIN public.analysis_requests r ON r.user_id = t.user_id
        WHERE r.idempotency_key LIKE 'earlybird:' || t.order_id::text || '.r%'
          AND r.idempotency_key <> 'earlybird:' || t.order_id::text || '.r1')),
    'review', (SELECT revision FROM review),
    'public_roster', (SELECT count(*) FROM roster),
    'determined', (SELECT count(*) FROM roster WHERE signed_gender IN ('female', 'male')),
    'final_female', (SELECT count(*) FROM roster WHERE signed_gender = 'female'),
    'new_signed_female', (SELECT count(*) FROM roster WHERE decision = 'female'),
    'settled_triage_candidates', (SELECT count(*) FROM bindings WHERE settled_triage = 1),
    'any_ambiguous_ai', (SELECT count(*) FROM bindings WHERE settled_triage > 1 OR settled_feature > 1),
    'settled_feature_candidates', (SELECT count(*) FROM bindings WHERE settled_feature = 1),
    'female_settled_feature', (SELECT count(*) FROM bindings WHERE signed_gender = 'female' AND settled_feature = 1),
    'female_no_known_operation', (SELECT count(*) FROM bindings WHERE signed_gender = 'female' AND NOT known_operation),
    'female_known_operation_without_settled_feature', (SELECT count(*) FROM bindings
        WHERE signed_gender = 'female' AND known_operation AND settled_feature <> 1),
    'signed_male_no_known_operation', (SELECT count(*) FROM bindings WHERE decision = 'male' AND NOT known_operation),
    'undetermined_no_known_operation', (SELECT count(*) FROM bindings
        WHERE signed_gender = 'unknown' AND NOT known_operation),
    'native_profile_checkpoints', (SELECT count(*) FROM lineage l
        JOIN public.analysis_v2_ai_scoring_stage_checkpoints c ON c.request_id = l.request_id
        WHERE c.stage_kind = 'profile_ai_batch'),
    'native_profile_topology', (SELECT coalesce(jsonb_agg(d.item_count ORDER BY d.batch), '[]'::jsonb)
        FROM target t JOIN public.analysis_v2_dag_batch_topology d ON d.request_id = t.request_id
        WHERE d.topology_kind = 'profile'),
    'adoption_enrollments', (SELECT count(*) FROM target t
        JOIN public.earlybird_paid_checkpoint_recovery_enrollments e ON e.order_id = t.order_id),
    'incident_archive_registered', (SELECT EXISTS (SELECT FROM target t
        JOIN public.earlybird_vertex_incident_checkpoint_recoveries e ON e.order_id = t.order_id)),
    'unresolved_reservations', (SELECT coalesce(sum(rows), 0) FROM unsettled),
    'unresolved_reservation_groups', (SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY generation, stage), '[]'::jsonb)
        FROM unsettled u),
    'triage_gaps', (SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY signed_gender), '[]'::jsonb) FROM triage_gaps g),
    'result_rows', (SELECT count(*) FROM lineage l JOIN public.analysis_results r ON r.request_id = l.request_id),
    'result_email_rows', (SELECT count(*) FROM target t JOIN public.paid_result_email_outbox e ON e.order_id = t.order_id),
    'max_active_paid', (SELECT max_active FROM public.paid_analysis_capacity_policy WHERE singleton),
    'provider_receipts', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY generation, phase), '[]'::jsonb)
        FROM provider_counts p),
    'current_jobs', (SELECT coalesce(jsonb_agg(to_jsonb(j) ORDER BY category, phase, status), '[]'::jsonb)
        FROM stage_counts j)
) AS readiness;
ROLLBACK;
