-- P2 order-specific cleanup, phase 1: REVOKE ONLY. Nothing is dropped or redefined.
--
-- The 12-04..12-08 one-off recovery migrations left 461 per-order functions in public: 396 whose names
-- carry the order's paid-at time (e.g. _2047_, _235008_) and 65 helpers without that token that those
-- migrations wrote for one or a few orders. Those orders are finished. This migration revokes EXECUTE from PUBLIC,
-- anon, authenticated and service_role on the 60 of them that nothing live reaches:
--   * no function body outside this list (any non-system schema) mentions the name,
--   * no trigger, constraint, default, view or policy depends on it,
--   * no non-test code on main (lib/, app/, scripts/, services/) calls it.
-- The other 401 stay as they are, because generic live functions (reserve_analysis_v2_provider_run,
-- load_analysis_v2_collection_context_with_policy_v2, freeze_analysis_v2_relationships, ...), two CHECK
-- constraints (analysis_v2_relationship_sides_count_check, analysis_v2_result_summary_coverage_check)
-- or app code still reach them, directly or through another per-order function.
--
-- 54 of the 60 already granted EXECUTE to the owner only, so for them only the COMMENT changes.
-- 6 lose service_role EXECUTE (nothing on main calls them except pglite tests that load their own migration files):
--   bind_paid_basic_1601_feature_replay,
--   bind_paid_basic_2047_feature_replays,
--   rearm_unsent_paid_basic_2047_feature_replays,
--   resume_paid_gender_partner_input,
--   start_paid_basic_1601_feature_replay,
--   start_paid_basic_2047_feature_replays.
-- The owner (postgres) keeps EXECUTE, so SECURITY DEFINER chains owned by postgres are unaffected.
-- Each function gets a COMMENT with the phase-2 drop date (after 2026-12-22, if no permission errors).
-- Details and the kept list: docs/operations/order-specific-function-revoke-2026-12-08.ko.md
--
-- The drift guard runs before any REVOKE and fails the whole migration if a listed function is missing,
-- overloaded or has different arguments, or if any function outside the list or any dependent object
-- now references one of them.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE
    expected constant jsonb := '{
        "bind_paid_basic_1601_feature_replay": "p_request_id uuid, p_proof jsonb",
        "bind_paid_basic_2047_feature_replays": "p_request_id uuid, p_proof jsonb",
        "earlybird_plus_1037_first_name_groups": "p_request uuid",
        "earlybird_standard_profile_0101_media_verified": "p_source uuid, p_media jsonb",
        "earlybird_standard_profile_0101_old_tasks": "p_source uuid",
        "earlybird_standard_profile_0101_source": "p_order uuid, p_source uuid",
        "earlybird_standard_profile_0109_media_verified": "p_source uuid, p_media jsonb",
        "earlybird_standard_profile_0109_resolver_keys": "p_order uuid, p_source uuid, p_missing jsonb",
        "earlybird_standard_profile_0109_source": "p_order uuid, p_source uuid",
        "earlybird_standard_profile_0109_task_fingerprint": "p_source uuid",
        "earlybird_standard_profile_0109_validate_resolver_results": "p_order uuid, p_source uuid, p_results jsonb",
        "earlybird_standard_profile_2345_media_verified": "p_source uuid, p_media jsonb",
        "earlybird_standard_profile_2345_resolver_keys": "p_order uuid, p_source uuid, p_results jsonb",
        "earlybird_standard_profile_2345_source": "p_order uuid, p_source uuid",
        "earlybird_standard_profile_2345_task_fingerprint": "p_source uuid",
        "earlybird_standard_profile_2345_validate_resolver_results": "p_order uuid, p_source uuid, p_results jsonb",
        "enqueue_earlybird_basic_private_name_recovery": "p_order uuid, p_source uuid",
        "enqueue_earlybird_basic_profile_shortfall": "p_order uuid, p_source uuid",
        "enqueue_earlybird_standard_0956_rearm": "p_order uuid, p_task_fingerprint text",
        "enqueue_earlybird_standard_235008_rearm": "p_order uuid, p_tasks text",
        "enqueue_earlybird_standard_235047_rearm": "p_order uuid, p_tasks text",
        "enqueue_earlybird_standard_profile_0101_replay": "p_order uuid, p_task_fingerprint text, p_media jsonb",
        "enqueue_earlybird_standard_profile_0109_replay": "p_order uuid, p_task_fingerprint text, p_media jsonb, p_resolver_results jsonb, p_missing_resolver jsonb",
        "enqueue_earlybird_standard_profile_2345_replay": "p_order uuid, p_task_fingerprint text, p_media jsonb, p_resolver_results jsonb",
        "enqueue_paid_basic_1939_archive_successor_v1": "p_order uuid, p_source uuid, p_source_digest text, p_provider_digest text, p_task_digest text, p_media jsonb, p_narrative_operations text[]",
        "enqueue_paid_basic_204532_archive_successor_v1": "p_order uuid, p_source uuid, p_provider_sha text, p_old_task_sha text, p_external_receipt_sha text, p_media_sha text",
        "enqueue_paid_basic_204532_media_successor_v1": "p_order uuid, p_source uuid, p_provider_sha text, p_old_task_sha text, p_receipt_sha text, p_profile_sha text, p_media jsonb",
        "enqueue_paid_basic_233538_archive_successor_v1": "p_order uuid, p_source uuid, p_source_digest text, p_provider_digest text, p_task_digest text, p_media jsonb, p_partner jsonb",
        "enqueue_paid_basic_narrative_alias": "p_order_id uuid, p_operation_key text, p_task_hash text",
        "enqueue_paid_plus_010417_archive_successor_v1": "p_order uuid, p_source uuid, p_expected_source jsonb, p_absent_task_hash text",
        "link_paid_basic_1952_saved_feature_media": "p_request uuid, p_proofs jsonb",
        "paid_basic_1939_archive_manifest_matches_v1": "p_source jsonb, p_media jsonb",
        "paid_basic_1952_saved_feature_media_sources": "p_request uuid",
        "paid_basic_233538_archive_manifest_matches_v1": "p_source jsonb, p_media jsonb",
        "paid_basic_233538_partner_manifest_matches_v1": "p_source jsonb, p_partner jsonb",
        "paid_basic_233538_partner_operations_v1": "p_order uuid, p_source uuid",
        "paid_standard_2040_g3_provider_inventory_sha": "p_request uuid",
        "rearm_unsent_paid_basic_2047_feature_replays": "p_request_id uuid",
        "resume_paid_basic_1843_following_shortfall_v1": "p_request uuid, p_absent_task_hash text",
        "resume_paid_basic_1939_partner_archive_v1": "p_request uuid, p_absent_task_hash text",
        "resume_paid_basic_1939_private_archive_v1": "p_request uuid, p_absent_tasks jsonb, p_media_digest text",
        "resume_paid_basic_1939_reverse_archive_v1": "p_request uuid, p_absent_tasks jsonb, p_media_digest text",
        "resume_paid_basic_204532_retained_profiles_v1": "p_request uuid, p_absent_tasks_sha text",
        "resume_paid_basic_2047_first_feature": "p_request uuid, p_proof jsonb, p_previous_task_sha text",
        "resume_paid_basic_2047_first_triage": "p_request uuid, p_proof jsonb, p_previous_task_sha text",
        "resume_paid_basic_2047_followup_features": "p_request uuid, p_proof jsonb, p_previous_task_sha text",
        "resume_paid_basic_2047_narrative_media": "p_request uuid, p_retired_task text, p_media jsonb",
        "resume_paid_basic_2047_one_feature": "p_request uuid, p_old_task_sha text, p_old_receipt_sha text",
        "resume_paid_basic_2047_saved_six": "p_request uuid, p_task_sha text, p_receipt_sha text",
        "resume_paid_basic_233538_saved_reverse_likes_v1": "p_request uuid, p_absent_task_sha text, p_provider_row_sha text, p_dataset_proof_sha text, p_dataset_id_sha text, p_liker_rows_sha text",
        "resume_paid_gender_partner_input": "p_request_id uuid, p_revision integer, p_task_fingerprint text",
        "resume_paid_standard_2040_relationships_v1": "p_request uuid, p_prior_task_sha text, p_target_evidence_sha text, p_aborted_ledger_sha text",
        "resume_paid_standard_2040_saved_coverage_v1": "p_request uuid, p_task_sha text, p_failure_sha text, p_cleanup_sha text, p_checkpoint_sha text",
        "resume_paid_standard_2040_single_post_from_details_v1": "p_request uuid, p_prior_task_sha text, p_failure_sha text, p_cleanup_sha text, p_prior_profile_receipt_sha text, p_provider_inventory_sha text, p_prior_marker_sha text",
        "resume_paid_standard_2040_single_post_v1": "p_request uuid, p_kind text, p_shortcode text, p_shortcode_sha text, p_url_sha text, p_retained_shortcode_sha text, p_prior_task_sha text, p_failure_sha text, p_cleanup_sha text, p_prior_profile_receipt_sha text",
        "resume_paid_standard_2040_target_v1": "p_request uuid, p_mode text, p_target_task_sha text, p_relationship_task_sha text, p_failure_sha text, p_cleanup_sha text",
        "start_paid_basic_010351_signed_recovery": "p_request uuid, p_primary_task_sha text",
        "start_paid_basic_1601_feature_replay": "p_request_id uuid",
        "start_paid_basic_1952_profile_only": "p_request uuid, p_primary_task_sha text, p_archive_sha text, p_rejected_feature_sha text",
        "start_paid_basic_2047_feature_replays": "p_request_id uuid"
    }'::jsonb;
    v_bad text;
BEGIN
    IF (SELECT count(*) FROM pg_catalog.jsonb_object_keys(expected)) <> 60 THEN
        RAISE EXCEPTION 'ORDER_SPECIFIC_REVOKE_LIST_SIZE';
    END IF;

    SELECT pg_catalog.string_agg(t.name, ', ' ORDER BY t.name) INTO v_bad
    FROM pg_catalog.jsonb_each_text(expected) AS t(name, ident)
    WHERE (SELECT count(*) FROM pg_catalog.pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname = t.name) <> 1
       OR NOT EXISTS (SELECT FROM pg_catalog.pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname = t.name
             AND pg_catalog.pg_get_function_identity_arguments(p.oid) = t.ident);
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'ORDER_SPECIFIC_REVOKE_SIGNATURE_DRIFT: %', v_bad;
    END IF;

    WITH bodies AS MATERIALIZED (
        SELECT n.nspname, c.proname, pg_catalog.lower(c.prosrc) AS src
        FROM pg_catalog.pg_proc c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND NOT (n.nspname = 'public' AND expected ? c.proname)
    )
    SELECT pg_catalog.string_agg(DISTINCT t.name || ' <- ' || b.nspname || '.' || b.proname, ', ') INTO v_bad
    FROM pg_catalog.jsonb_each_text(expected) AS t(name, ident)
    JOIN bodies b ON pg_catalog.strpos(b.src, t.name) > 0;
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'ORDER_SPECIFIC_REVOKE_LIVE_CALLER: %', v_bad;
    END IF;

    SELECT pg_catalog.string_agg(DISTINCT p.proname || ' <- ' || d.classid::regclass::text, ', ') INTO v_bad
    FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_proc p ON p.oid = d.refobjid
    WHERE d.refclassid = 'pg_catalog.pg_proc'::regclass
      AND p.pronamespace = 'public'::regnamespace AND expected ? p.proname;
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'ORDER_SPECIFIC_REVOKE_DEPENDENT_OBJECT: %', v_bad;
    END IF;
END;
$guard$;

REVOKE ALL ON FUNCTION public.bind_paid_basic_1601_feature_replay(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bind_paid_basic_2047_feature_replays(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_plus_1037_first_name_groups(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0101_media_verified(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0101_old_tasks(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0101_source(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_media_verified(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_resolver_keys(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_source(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_task_fingerprint(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_validate_resolver_results(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_media_verified(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_resolver_keys(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_source(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_task_fingerprint(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_validate_resolver_results(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_basic_profile_shortfall(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_0956_rearm(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_235008_rearm(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_235047_rearm(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_profile_0101_replay(uuid,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_profile_0109_replay(uuid,text,jsonb,jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_earlybird_standard_profile_2345_replay(uuid,text,jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_paid_basic_1939_archive_successor_v1(uuid,uuid,text,text,text,jsonb,text[]) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_paid_basic_204532_archive_successor_v1(uuid,uuid,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_paid_basic_204532_media_successor_v1(uuid,uuid,text,text,text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_paid_basic_233538_archive_successor_v1(uuid,uuid,text,text,text,jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_paid_basic_narrative_alias(uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enqueue_paid_plus_010417_archive_successor_v1(uuid,uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.link_paid_basic_1952_saved_feature_media(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.paid_basic_1939_archive_manifest_matches_v1(jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.paid_basic_1952_saved_feature_media_sources(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.paid_basic_233538_archive_manifest_matches_v1(jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.paid_basic_233538_partner_manifest_matches_v1(jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.paid_basic_233538_partner_operations_v1(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.paid_standard_2040_g3_provider_inventory_sha(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.rearm_unsent_paid_basic_2047_feature_replays(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_1843_following_shortfall_v1(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_1939_partner_archive_v1(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_1939_private_archive_v1(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_1939_reverse_archive_v1(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_204532_retained_profiles_v1(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_first_feature(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_first_triage(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_followup_features(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_narrative_media(uuid,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_one_feature(uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_saved_six(uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_basic_233538_saved_reverse_likes_v1(uuid,text,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_gender_partner_input(uuid,integer,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_standard_2040_relationships_v1(uuid,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_standard_2040_saved_coverage_v1(uuid,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_standard_2040_single_post_from_details_v1(uuid,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_standard_2040_single_post_v1(uuid,text,text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resume_paid_standard_2040_target_v1(uuid,text,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.start_paid_basic_010351_signed_recovery(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.start_paid_basic_1601_feature_replay(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.start_paid_basic_1952_profile_only(uuid,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.start_paid_basic_2047_feature_replays(uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.bind_paid_basic_1601_feature_replay(uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.bind_paid_basic_2047_feature_replays(uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_plus_1037_first_name_groups(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0101_media_verified(uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0101_old_tasks(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0101_source(uuid,uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0109_media_verified(uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0109_resolver_keys(uuid,uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0109_source(uuid,uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0109_task_fingerprint(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_0109_validate_resolver_results(uuid,uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_2345_media_verified(uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_2345_resolver_keys(uuid,uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_2345_source(uuid,uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_2345_task_fingerprint(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.earlybird_standard_profile_2345_validate_resolver_results(uuid,uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_basic_profile_shortfall(uuid,uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_standard_0956_rearm(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_standard_235008_rearm(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_standard_235047_rearm(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_standard_profile_0101_replay(uuid,text,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_standard_profile_0109_replay(uuid,text,jsonb,jsonb,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_earlybird_standard_profile_2345_replay(uuid,text,jsonb,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_paid_basic_1939_archive_successor_v1(uuid,uuid,text,text,text,jsonb,text[]) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_paid_basic_204532_archive_successor_v1(uuid,uuid,text,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_paid_basic_204532_media_successor_v1(uuid,uuid,text,text,text,text,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_paid_basic_233538_archive_successor_v1(uuid,uuid,text,text,text,jsonb,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_paid_basic_narrative_alias(uuid,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.enqueue_paid_plus_010417_archive_successor_v1(uuid,uuid,jsonb,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.link_paid_basic_1952_saved_feature_media(uuid,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.paid_basic_1939_archive_manifest_matches_v1(jsonb,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.paid_basic_1952_saved_feature_media_sources(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.paid_basic_233538_archive_manifest_matches_v1(jsonb,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.paid_basic_233538_partner_manifest_matches_v1(jsonb,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.paid_basic_233538_partner_operations_v1(uuid,uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.paid_standard_2040_g3_provider_inventory_sha(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.rearm_unsent_paid_basic_2047_feature_replays(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_1843_following_shortfall_v1(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_1939_partner_archive_v1(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_1939_private_archive_v1(uuid,jsonb,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_1939_reverse_archive_v1(uuid,jsonb,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_204532_retained_profiles_v1(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_2047_first_feature(uuid,jsonb,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_2047_first_triage(uuid,jsonb,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_2047_followup_features(uuid,jsonb,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_2047_narrative_media(uuid,text,jsonb) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_2047_one_feature(uuid,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_2047_saved_six(uuid,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_basic_233538_saved_reverse_likes_v1(uuid,text,text,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_gender_partner_input(uuid,integer,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_standard_2040_relationships_v1(uuid,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_standard_2040_saved_coverage_v1(uuid,text,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_standard_2040_single_post_from_details_v1(uuid,text,text,text,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_standard_2040_single_post_v1(uuid,text,text,text,text,text,text,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.resume_paid_standard_2040_target_v1(uuid,text,text,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.start_paid_basic_010351_signed_recovery(uuid,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.start_paid_basic_1601_feature_replay(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.start_paid_basic_1952_profile_only(uuid,text,text,text) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
COMMENT ON FUNCTION public.start_paid_basic_2047_feature_replays(uuid) IS
    'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';

-- Every marked function now grants EXECUTE to its owner only.
DO $verify$
DECLARE
    v_marked integer;
    v_bad text;
BEGIN
    SELECT count(*), pg_catalog.string_agg(p.oid::regprocedure::text, ', ')
                     FILTER (WHERE p.proacl IS NULL OR EXISTS (
                         SELECT FROM pg_catalog.aclexplode(p.proacl) a WHERE a.grantee <> p.proowner))
    INTO v_marked, v_bad
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND pg_catalog.obj_description(p.oid, 'pg_proc') = 'revoked 2026-12-08: finished order-specific recovery; drop after 2026-12-22 if no errors';
    IF v_marked <> 60 THEN
        RAISE EXCEPTION 'ORDER_SPECIFIC_REVOKE_MARK_COUNT: %', v_marked;
    END IF;
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'ORDER_SPECIFIC_REVOKE_GRANT_LEFT: %', v_bad;
    END IF;
END;
$verify$;

COMMIT;
