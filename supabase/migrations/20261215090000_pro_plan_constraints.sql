BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- Pro plan: widen the existing CHECK constraints so the database accepts the new paid plan
-- ('pro'), relationship sides up to 1,500, detailed counts up to 1,200 and the coverage policy
-- 'allow_missing_10_or_5pct_v1'. Each constraint is patched from its live definition by exact
-- text: the md5 of pg_get_constraintdef is pinned, every replacement has an expected match
-- count, and any difference raises PRO_PLAN_CONSTRAINT_DRIFT. A constraint that was NOT VALID
-- stays NOT VALID; every other constraint is re-validated in the same ALTER statement.
-- Four of them (mutual rows ordinal, relationship manifests count, result summary count and
-- coverage telemetry counts) start with a "BETWEEN" pair. Written as plain ANDs, Postgres would
-- flatten that first pair into the outer AND, so the first pair is written as BETWEEN again.
-- No constraint is added and no function changes here.
DO $pro_constraints$
DECLARE
    spec record;
    pair record;
    v_definition text;
    v_new_definition text;
    v_matches integer;
BEGIN
    IF EXISTS (
        SELECT 1
          FROM pg_attribute attribute
         WHERE attribute.attrelid = to_regclass('public.paid_analysis_capacity_policy')
           AND attribute.attname = 'expected_pro_max_minutes'
           AND NOT attribute.attisdropped
    ) THEN
        RAISE EXCEPTION 'PRO_PLAN_ALREADY_PATCHED';
    END IF;

    FOR spec IN
        SELECT patch.name, patch.tbl, patch.md5, patch.pairs
          FROM ROWS FROM (jsonb_to_recordset($pro_spec$[
    {"name":"analysis_lifecycle_plan_check","tbl":"analysis_lifecycle_events","md5":"1a09797184b7fd0882a34c2192db3c76","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":1}]},
    {"name":"analysis_order_audit_bundle_plan_check","tbl":"analysis_order_audit_bundles","md5":"5310536513b8a84135c0cd2370a33234","pairs":[{"old_text":"ARRAY['basic'::character varying, 'standard'::character varying, 'plus'::character varying]","new_text":"ARRAY['basic'::character varying, 'standard'::character varying, 'plus'::character varying, 'pro'::character varying]","expected":1}]},
    {"name":"analysis_order_audit_candidate_score_check","tbl":"analysis_order_audit_candidates","md5":"2592f6f788ec64f250395fc07cc00c33","pairs":[{"old_text":"(final_rank <= 1200)","new_text":"(final_rank <= 1500)","expected":1}]},
    {"name":"analysis_preflights_admission_cards_check","tbl":"analysis_preflights","md5":"8f819dbf890c8677fe38a09931d4320c","pairs":[{"old_text":"(admission_plan_cards_snapshot - ARRAY['basic'::text, 'standard'::text, 'plus'::text])","new_text":"(admission_plan_cards_snapshot - ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text])","expected":1}]},
    {"name":"analysis_preflights_admission_plan_check","tbl":"analysis_preflights","md5":"ae8f4435dccf67c579d23689e360ab26","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":1}]},
    {"name":"analysis_preflights_admission_required_plan_check","tbl":"analysis_preflights","md5":"f3088cf23e2b021facf9b2fdbd2bf2c2","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":2},{"old_text":"WHEN 'standard'::text THEN 2\n    ELSE 3\nEND","new_text":"WHEN 'standard'::text THEN 2\n    WHEN 'plus'::text THEN 3\n    ELSE 4\nEND","expected":2}]},
    {"name":"analysis_preflights_plan_ids_check","tbl":"analysis_preflights","md5":"f3ae76000b153387363a1e52d4d44f12","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":2},{"old_text":"WHEN 'standard'::text THEN 2\n    ELSE 3\nEND","new_text":"WHEN 'standard'::text THEN 2\n    WHEN 'plus'::text THEN 3\n    ELSE 4\nEND","expected":2}]},
    {"name":"analysis_requests_plan_type_check","tbl":"analysis_requests","md5":"a94bb9fde8601a10231e54ecbfea2cdf","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":1}]},
    {"name":"analysis_requests_relationship_coverage_policy_check","tbl":"analysis_requests","md5":"ee0c278a61b8069144b8eec01a5d34c3","pairs":[{"old_text":"(relationship_coverage_policy = 'allow_missing_10_v1'::text)","new_text":"(relationship_coverage_policy = ANY (ARRAY['allow_missing_10_v1'::text, 'allow_missing_10_or_5pct_v1'::text]))","expected":1}]},
    {"name":"analysis_requests_v2_plan_ids_check","tbl":"analysis_requests","md5":"dbe505218d99c6ffe2eea6b95487275e","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":3},{"old_text":"WHEN 'standard'::text THEN 2\n    ELSE 3\nEND","new_text":"WHEN 'standard'::text THEN 2\n    WHEN 'plus'::text THEN 3\n    ELSE 4\nEND","expected":4}]},
    {"name":"analysis_v2_ai_scoring_stage_checkpoints_item_count_check","tbl":"analysis_v2_ai_scoring_stage_checkpoints","md5":"e5b90171ab3aa0e900f2572fda816862","pairs":[{"old_text":"(item_count <= 1200)","new_text":"(item_count <= 1500)","expected":1}]},
    {"name":"analysis_v2_candidate_score_manifests_item_count_check","tbl":"analysis_v2_candidate_score_manifests","md5":"e2e5884b5657f8ed12e3696a16e9f264","pairs":[{"old_text":"(item_count <= 900)","new_text":"(item_count <= 1200)","expected":1}]},
    {"name":"analysis_v2_cost_snapshot_plan_check","tbl":"analysis_v2_cost_rollup_snapshots","md5":"db98453aec1d84bb05fa5c3d089b4d7f","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":1}]},
    {"name":"analysis_v2_dag_scopes_plan_id_check","tbl":"analysis_v2_dag_scopes","md5":"db98453aec1d84bb05fa5c3d089b4d7f","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":1}]},
    {"name":"analysis_v2_dag_stage_shape_check","tbl":"analysis_v2_dag_stage_manifests","md5":"63aab430b72cf8560d8cba731000230b","pairs":[{"old_text":"(detected_mutual_count <= 1200)","new_text":"(detected_mutual_count <= 1500)","expected":1},{"old_text":"(detailed_selected_public_count <= 900)","new_text":"(detailed_selected_public_count <= 1200)","expected":1},{"old_text":"(verified_female_count <= 900)","new_text":"(verified_female_count <= 1200)","expected":2}]},
    {"name":"analysis_v2_female_results_sort_ordinal_check","tbl":"analysis_v2_female_results","md5":"43d954538bb3e349ea220e4dfcbdbb7d","pairs":[{"old_text":"(sort_ordinal <= 900)","new_text":"(sort_ordinal <= 1200)","expected":1}]},
    {"name":"analysis_v2_mutual_rows_ordinal_check","tbl":"analysis_v2_mutual_rows","md5":"39c461ecfc09ad0e51541b1b168f607a","pairs":[{"old_text":"((mutual_ordinal >= 1) AND (mutual_ordinal <= 1200))","new_text":"(mutual_ordinal BETWEEN 1 AND 1500)","expected":1},{"old_text":"(following_ordinal <= 1200)","new_text":"(following_ordinal <= 1500)","expected":1},{"old_text":"(detailed_ordinal <= 900)","new_text":"(detailed_ordinal <= 1200)","expected":1}]},
    {"name":"analysis_v2_paid_gender_applications_roster_size_check","tbl":"analysis_v2_paid_gender_applications","md5":"37723f97b8127aa90fd15e0c0b01310c","pairs":[{"old_text":"(roster_size <= 900)","new_text":"(roster_size <= 1200)","expected":1}]},
    {"name":"analysis_v2_partner_safety_manifests_item_count_check","tbl":"analysis_v2_partner_safety_manifests","md5":"e2e5884b5657f8ed12e3696a16e9f264","pairs":[{"old_text":"(item_count <= 900)","new_text":"(item_count <= 1200)","expected":1}]},
    {"name":"analysis_v2_preliminary_score_manifests_item_count_check","tbl":"analysis_v2_preliminary_score_manifests","md5":"e2e5884b5657f8ed12e3696a16e9f264","pairs":[{"old_text":"(item_count <= 900)","new_text":"(item_count <= 1200)","expected":1}]},
    {"name":"analysis_v2_private_results_sort_ordinal_check","tbl":"analysis_v2_private_results","md5":"6eab7b0d3bd0d36496637d342e955765","pairs":[{"old_text":"(sort_ordinal <= 1200)","new_text":"(sort_ordinal <= 1500)","expected":1}]},
    {"name":"analysis_v2_relationship_manifests_count_check","tbl":"analysis_v2_relationship_manifests","md5":"2c7b8fb497b08f8dd28da541e8e8aab4","pairs":[{"old_text":"((mutual_count >= 0) AND (mutual_count <= 1200))","new_text":"(mutual_count BETWEEN 0 AND 1500)","expected":1}]},
    {"name":"analysis_v2_relationship_manifests_limit_check","tbl":"analysis_v2_relationship_manifests","md5":"165c243402109548e38bdb0929d85797","pairs":[{"old_text":"ARRAY[300, 600, 900]","new_text":"ARRAY[300, 600, 900, 1200]","expected":1}]},
    {"name":"analysis_v2_relationship_rows_ordinal_check","tbl":"analysis_v2_relationship_rows","md5":"dce68d348c3f368bbb73f79bad9cfc1b","pairs":[{"old_text":"(ordinal <= 1200)","new_text":"(ordinal <= 1500)","expected":1}]},
    {"name":"analysis_v2_relationship_sides_count_check","tbl":"analysis_v2_relationship_sides","md5":"62ef075acfabd73e653ce436e1e85a53","pairs":[{"old_text":"(declared_count <= 1200)","new_text":"(declared_count <= 1500)","expected":1}]},
    {"name":"analysis_v2_relationship_sides_policy_check","tbl":"analysis_v2_relationship_sides","md5":"ee0c278a61b8069144b8eec01a5d34c3","pairs":[{"old_text":"(relationship_coverage_policy = 'allow_missing_10_v1'::text)","new_text":"(relationship_coverage_policy = ANY (ARRAY['allow_missing_10_v1'::text, 'allow_missing_10_or_5pct_v1'::text]))","expected":1}]},
    {"name":"analysis_v2_result_coverage_telemetry_counts_check","tbl":"analysis_v2_result_coverage_telemetry","md5":"d1edfcbfc51184a0c0156adf611f0d08","pairs":[{"old_text":"((followers_declared >= 0) AND (followers_declared <= 1200))","new_text":"(followers_declared BETWEEN 0 AND 1500)","expected":1},{"old_text":"(following_declared <= 1200)","new_text":"(following_declared <= 1500)","expected":1},{"old_text":"(detected_mutuals <= 1200)","new_text":"(detected_mutuals <= 1500)","expected":1}]},
    {"name":"analysis_v2_result_coverage_telemetry_plan_id_check","tbl":"analysis_v2_result_coverage_telemetry","md5":"5310536513b8a84135c0cd2370a33234","pairs":[{"old_text":"ARRAY['basic'::character varying, 'standard'::character varying, 'plus'::character varying]","new_text":"ARRAY['basic'::character varying, 'standard'::character varying, 'plus'::character varying, 'pro'::character varying]","expected":1}]},
    {"name":"analysis_v2_result_revision_female_rows_sort_ordinal_check","tbl":"analysis_v2_result_revision_female_rows","md5":"43d954538bb3e349ea220e4dfcbdbb7d","pairs":[{"old_text":"(sort_ordinal <= 900)","new_text":"(sort_ordinal <= 1200)","expected":1}]},
    {"name":"analysis_v2_result_revisions_gender_total_check","tbl":"analysis_v2_result_revisions","md5":"4409d1e9f7936da3d057d674b11baa1a","pairs":[{"old_text":"((male_count + female_count) + unknown_count) <= 900","new_text":"((male_count + female_count) + unknown_count) <= 1200","expected":1}]},
    {"name":"analysis_v2_result_summaries_plan_id_check","tbl":"analysis_v2_result_summaries","md5":"5310536513b8a84135c0cd2370a33234","pairs":[{"old_text":"ARRAY['basic'::character varying, 'standard'::character varying, 'plus'::character varying]","new_text":"ARRAY['basic'::character varying, 'standard'::character varying, 'plus'::character varying, 'pro'::character varying]","expected":1}]},
    {"name":"analysis_v2_result_summaries_relationship_policy_check","tbl":"analysis_v2_result_summaries","md5":"ee0c278a61b8069144b8eec01a5d34c3","pairs":[{"old_text":"(relationship_coverage_policy = 'allow_missing_10_v1'::text)","new_text":"(relationship_coverage_policy = ANY (ARRAY['allow_missing_10_v1'::text, 'allow_missing_10_or_5pct_v1'::text]))","expected":1}]},
    {"name":"analysis_v2_result_summary_count_check","tbl":"analysis_v2_result_summaries","md5":"549a76a6ddbe298c9938ebc63336c413","pairs":[{"old_text":"((detected_mutuals >= 0) AND (detected_mutuals <= 1200))","new_text":"(detected_mutuals BETWEEN 0 AND 1500)","expected":1}]},
    {"name":"analysis_v2_result_summary_coverage_check","tbl":"analysis_v2_result_summaries","md5":"e9dac470735ddaa55226e2b05ac7e924","pairs":[{"old_text":"(followers_declared <= 1200)","new_text":"(followers_declared <= 1500)","expected":1},{"old_text":"(following_declared <= 1200)","new_text":"(following_declared <= 1500)","expected":1}]},
    {"name":"analysis_v2_reverse_like_manifests_item_count_check","tbl":"analysis_v2_reverse_like_manifests","md5":"e2e5884b5657f8ed12e3696a16e9f264","pairs":[{"old_text":"(item_count <= 900)","new_text":"(item_count <= 1200)","expected":1}]},
    {"name":"analysis_v2_score_audit_intents_checkpoint_item_count_check","tbl":"analysis_v2_score_audit_intents","md5":"bb53941a146c1dc9714393dcbccd7ea7","pairs":[{"old_text":"(checkpoint_item_count <= 900)","new_text":"(checkpoint_item_count <= 1200)","expected":1}]},
    {"name":"analysis_v2_score_audit_rows_actual_rank_check","tbl":"analysis_v2_score_audit_rows","md5":"7caf39343466b52c458e45d0e5ca0aad","pairs":[{"old_text":"(actual_rank <= 900)","new_text":"(actual_rank <= 1200)","expected":1}]},
    {"name":"analysis_v2_score_audit_sources_captured_count_check","tbl":"analysis_v2_score_audit_sources","md5":"bc1adb22056d428e07b70f061a102e7f","pairs":[{"old_text":"(captured_count <= 900)","new_text":"(captured_count <= 1200)","expected":1}]},
    {"name":"earlybird_orders_plan_check","tbl":"earlybird_orders","md5":"db98453aec1d84bb05fa5c3d089b4d7f","pairs":[{"old_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text]","new_text":"ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text]","expected":1}]},
    {"name":"paid_gender_review_floor_exceptions_minimum_determined_check","tbl":"paid_gender_review_floor_exceptions","md5":"f65690306490b2df76bec7d3a352e71c","pairs":[{"old_text":"(minimum_determined <= 900)","new_text":"(minimum_determined <= 1200)","expected":1}]}
    ]$pro_spec$::jsonb)
               AS (name text, tbl text, md5 text, pairs jsonb)
          ) WITH ORDINALITY AS patch(name, tbl, md5, pairs, ord)
         ORDER BY patch.ord
    LOOP
        SELECT pg_get_constraintdef(constraint_row.oid)
          INTO v_definition
          FROM pg_constraint constraint_row
         WHERE constraint_row.conrelid = to_regclass(format('public.%I', spec.tbl))
           AND constraint_row.conname = spec.name
           AND constraint_row.contype = 'c';
        IF v_definition IS NULL OR md5(v_definition) IS DISTINCT FROM spec.md5 THEN
            RAISE EXCEPTION 'PRO_PLAN_CONSTRAINT_DRIFT: %', spec.name;
        END IF;

        v_new_definition := v_definition;
        FOR pair IN
            SELECT replacement.old_text, replacement.new_text, replacement.expected
              FROM ROWS FROM (
                       jsonb_to_recordset(spec.pairs) AS (old_text text, new_text text, expected integer)
                   ) WITH ORDINALITY AS replacement(old_text, new_text, expected, ord)
             ORDER BY replacement.ord
        LOOP
            v_matches := (length(v_definition) - length(replace(v_definition, pair.old_text, '')))
                         / length(pair.old_text);
            IF v_matches IS DISTINCT FROM pair.expected THEN
                RAISE EXCEPTION 'PRO_PLAN_CONSTRAINT_DRIFT: %', spec.name;
            END IF;
            v_new_definition := replace(v_new_definition, pair.old_text, pair.new_text);
        END LOOP;
        IF v_new_definition = v_definition THEN
            RAISE EXCEPTION 'PRO_PLAN_CONSTRAINT_DRIFT: %', spec.name;
        END IF;

        EXECUTE format(
            'ALTER TABLE public.%I DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
            spec.tbl, spec.name, spec.name, v_new_definition
        );
    END LOOP;
END;
$pro_constraints$;

-- Queue estimate shown by load_paid_analysis_capacity_v1 (every plan is 40 minutes today).
ALTER TABLE public.paid_analysis_capacity_policy
    ADD COLUMN expected_pro_max_minutes integer CHECK (expected_pro_max_minutes > 0);
UPDATE public.paid_analysis_capacity_policy SET expected_pro_max_minutes = 40;

COMMIT;
