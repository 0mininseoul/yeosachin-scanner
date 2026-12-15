BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- Pro plan, part 1 of 3 (validation, preflight writers, checkout, coverage policy, cost gate):
-- patch the live plpgsql/sql function definitions so the database accepts the new paid plan
-- ('pro'), the 1,500-follower relationship side and the coverage policy
-- 'allow_missing_10_or_5pct_v1'. Each function is patched from its live definition by exact
-- text: the md5 of pg_get_functiondef is pinned, every replacement has an expected match count
-- (measured on the text as it stands when that replacement is applied) and any difference
-- raises PRO_PLAN_FUNCTION_DRIFT. The patched text is EXECUTEd as CREATE OR REPLACE FUNCTION,
-- which keeps the owner, grants and attributes. Re-running raises PRO_PLAN_ALREADY_PATCHED.
-- Later parts of this task add rows to the same spec (the rows are independent of each other).
DO $pro_functions$
DECLARE
    spec record;
    pair record;
    v_oid oid;
    v_definition text;
    v_new_definition text;
    v_matches integer;
BEGIN
    IF position('allow_missing_10_or_5pct_v1' IN pg_catalog.pg_get_functiondef(
        'public.analysis_v2_relationship_coverage_met(text,integer,integer)'::regprocedure
    )) > 0 THEN
        RAISE EXCEPTION 'PRO_PLAN_ALREADY_PATCHED';
    END IF;

    FOR spec IN
        SELECT *
          FROM jsonb_to_recordset($pro_fn_spec$[
    {"name":"analysis_v2_valid_launch_snapshot","sig":"public.analysis_v2_valid_launch_snapshot(jsonb)","md5":"0635246337fe6c256079cb3a5e4cac19","pairs":[{"old_text":"p_snapshot - ARRAY['basic', 'standard', 'plus'] <> '{}'::JSONB","new_text":"p_snapshot - ARRAY['basic', 'standard', 'plus', 'pro'] <> '{}'::JSONB","expected":1},{"old_text":"FOREACH plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP","new_text":"FOREACH plan_id IN ARRAY CASE WHEN p_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro'] ELSE ARRAY['basic', 'standard', 'plus'] END LOOP","expected":1}]},
    {"name":"analysis_v2_valid_plan_catalog_snapshot","sig":"public.analysis_v2_valid_plan_catalog_snapshot(jsonb)","md5":"d063f3d8d9aedeccdc26689c640fc22c","pairs":[{"old_text":"p_snapshot - ARRAY['basic', 'standard', 'plus'] <> '{}'::JSONB","new_text":"p_snapshot - ARRAY['basic', 'standard', 'plus', 'pro'] <> '{}'::JSONB","expected":1},{"old_text":"FOREACH plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP","new_text":"FOREACH plan_id IN ARRAY CASE WHEN p_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro'] ELSE ARRAY['basic', 'standard', 'plus'] END LOOP","expected":1}]},
    {"name":"analysis_v2_valid_plan_cards_snapshot","sig":"public.analysis_v2_valid_plan_cards_snapshot(jsonb)","md5":"a8a5a3fa0d54ad2882299e63f70b29d2","pairs":[{"old_text":"p_snapshot - ARRAY['basic', 'standard', 'plus'] <> '{}'::JSONB","new_text":"p_snapshot - ARRAY['basic', 'standard', 'plus', 'pro'] <> '{}'::JSONB","expected":1},{"old_text":"FOREACH plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP","new_text":"FOREACH plan_id IN ARRAY CASE WHEN p_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro'] ELSE ARRAY['basic', 'standard', 'plus'] END LOOP","expected":1}]},
    {"name":"analysis_v2_valid_pricing_snapshot","sig":"public.analysis_v2_valid_pricing_snapshot(jsonb)","md5":"0d933dee2fa0c8e86f3df75a99c07864","pairs":[{"old_text":"p_snapshot - ARRAY['basic', 'standard', 'plus'] <> '{}'::JSONB","new_text":"p_snapshot - ARRAY['basic', 'standard', 'plus', 'pro'] <> '{}'::JSONB","expected":1},{"old_text":"FOREACH plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP","new_text":"FOREACH plan_id IN ARRAY CASE WHEN p_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro'] ELSE ARRAY['basic', 'standard', 'plus'] END LOOP","expected":1}]},
    {"name":"create_or_replay_analysis_v2_preflight","sig":"public.create_or_replay_analysis_v2_preflight(uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb)","md5":"58670a9ad2b354d3d099d2e5131a7bcb","pairs":[{"old_text":"FOREACH v_plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP","new_text":"FOREACH v_plan_id IN ARRAY CASE\n            WHEN p_launch_status_snapshot ? 'pro' OR p_plan_catalog_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro']\n            ELSE ARRAY['basic', 'standard', 'plus']\n        END LOOP","expected":1}]},
    {"name":"complete_analysis_v2_preflight","sig":"public.complete_analysis_v2_preflight(uuid,uuid,uuid,text,text,text,integer,integer,boolean,text,text,jsonb)","md5":"eff3f2c379cfcc5119fdd5de640c0beb","pairs":[{"old_text":"OR p_capacity_required_plan_id NOT IN ('basic', 'standard', 'plus')","new_text":"OR p_capacity_required_plan_id NOT IN ('basic', 'standard', 'plus', 'pro')","expected":1},{"old_text":"OR p_required_plan_id NOT IN ('basic', 'standard', 'plus')","new_text":"OR p_required_plan_id NOT IN ('basic', 'standard', 'plus', 'pro')","expected":1},{"old_text":"    v_capacity_rank := CASE p_capacity_required_plan_id\n","new_text":"    IF (p_capacity_required_plan_id IS NOT NULL\n        AND (NOT (p_plan_cards_snapshot ? p_capacity_required_plan_id)))\n       OR (p_required_plan_id IS NOT NULL\n        AND (NOT (p_plan_cards_snapshot ? p_required_plan_id))) THEN\n        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PLAN_NOT_ALLOWED', ERRCODE = 'P0001';\n    END IF;\n    v_capacity_rank := CASE p_capacity_required_plan_id\n","expected":1},{"old_text":"WHEN 'standard' THEN 2 ELSE 3 END","new_text":"WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4 END","expected":2},{"old_text":"    IF v_preflight.expires_at <= v_now OR v_preflight.status = 'expired' THEN\n        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PREFLIGHT_EXPIRED', ERRCODE = 'P0001';\n    END IF;\n","new_text":"    IF v_preflight.expires_at <= v_now OR v_preflight.status = 'expired' THEN\n        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PREFLIGHT_EXPIRED', ERRCODE = 'P0001';\n    END IF;\n    IF (p_capacity_required_plan_id IS NOT NULL\n        AND (NOT (v_preflight.plan_catalog_snapshot ? p_capacity_required_plan_id)))\n       OR (p_required_plan_id IS NOT NULL\n        AND (NOT (v_preflight.plan_catalog_snapshot ? p_required_plan_id))) THEN\n        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PLAN_NOT_ALLOWED', ERRCODE = 'P0001';\n    END IF;\n","expected":1},{"old_text":"FOREACH v_plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP\n        IF p_plan_cards_snapshot->v_plan_id->>'launchStatus'","new_text":"FOREACH v_plan_id IN ARRAY CASE\n            WHEN p_plan_cards_snapshot ? 'pro' OR v_preflight.plan_catalog_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro']\n            ELSE ARRAY['basic', 'standard', 'plus']\n        END LOOP\n        IF p_plan_cards_snapshot->v_plan_id->>'launchStatus'","expected":1},{"old_text":"FOREACH v_plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP\n        v_loop_rank := v_loop_rank + 1;","new_text":"FOREACH v_plan_id IN ARRAY CASE\n            WHEN p_plan_cards_snapshot ? 'pro' OR v_preflight.plan_catalog_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro']\n            ELSE ARRAY['basic', 'standard', 'plus']\n        END LOOP\n        v_loop_rank := v_loop_rank + 1;","expected":1}]},
    {"name":"complete_anonymous_analysis_v2_preflight","sig":"public.complete_anonymous_analysis_v2_preflight(uuid,uuid,text,text,text,integer,integer,boolean,text,text,jsonb)","md5":"babe5ce645eac1c0c431065cf3abd1a8","pairs":[{"old_text":"OR p_capacity_required_plan_id NOT IN ('basic', 'standard', 'plus')","new_text":"OR p_capacity_required_plan_id NOT IN ('basic', 'standard', 'plus', 'pro')","expected":1},{"old_text":"OR p_required_plan_id NOT IN ('basic', 'standard', 'plus')","new_text":"OR p_required_plan_id NOT IN ('basic', 'standard', 'plus', 'pro')","expected":1},{"old_text":"WHEN 'standard' THEN 2 ELSE 3 END","new_text":"WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4 END","expected":2},{"old_text":"        RAISE EXCEPTION USING MESSAGE = 'ANONYMOUS_PREFLIGHT_LEASE_LOST', ERRCODE = 'P0001';\n    END IF;\n","new_text":"        RAISE EXCEPTION USING MESSAGE = 'ANONYMOUS_PREFLIGHT_LEASE_LOST', ERRCODE = 'P0001';\n    END IF;\n\n    IF (p_capacity_required_plan_id IS NOT NULL\n        AND (NOT (p_plan_cards_snapshot ? p_capacity_required_plan_id)\n            OR NOT (v_preflight.plan_catalog_snapshot ? p_capacity_required_plan_id)))\n       OR (p_required_plan_id IS NOT NULL\n        AND (NOT (p_plan_cards_snapshot ? p_required_plan_id)\n            OR NOT (v_preflight.plan_catalog_snapshot ? p_required_plan_id))) THEN\n        RAISE EXCEPTION USING MESSAGE = 'ANONYMOUS_PREFLIGHT_PLAN_NOT_ALLOWED', ERRCODE = 'P0001';\n    END IF;\n","expected":1},{"old_text":"FOREACH v_plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP\n        IF p_plan_cards_snapshot->v_plan_id->>'launchStatus'","new_text":"FOREACH v_plan_id IN ARRAY CASE\n            WHEN p_plan_cards_snapshot ? 'pro' OR v_preflight.plan_catalog_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro']\n            ELSE ARRAY['basic', 'standard', 'plus']\n        END LOOP\n        IF p_plan_cards_snapshot->v_plan_id->>'launchStatus'","expected":1},{"old_text":"FOREACH v_plan_id IN ARRAY ARRAY['basic', 'standard', 'plus'] LOOP\n        v_loop_rank := v_loop_rank + 1;","new_text":"FOREACH v_plan_id IN ARRAY CASE\n            WHEN p_plan_cards_snapshot ? 'pro' OR v_preflight.plan_catalog_snapshot ? 'pro' THEN ARRAY['basic', 'standard', 'plus', 'pro']\n            ELSE ARRAY['basic', 'standard', 'plus']\n        END LOOP\n        v_loop_rank := v_loop_rank + 1;","expected":1}]},
    {"name":"create_earlybird_checkout","sig":"public.create_earlybird_checkout(uuid,uuid,text,text,integer,text,text,text,timestamp with time zone)","md5":"1025684389cf716dc49304ee0f4aef8a","pairs":[{"old_text":"IF p_plan_id IS NULL OR p_plan_id NOT IN ('basic', 'standard', 'plus') THEN","new_text":"IF p_plan_id IS NULL OR p_plan_id NOT IN ('basic', 'standard', 'plus', 'pro') THEN","expected":1},{"old_text":"OR (p_plan_id = 'plus' AND p_pricing_version <> 'earlybird-2026-11-v6')","new_text":"OR (p_plan_id IN ('plus', 'pro') AND p_pricing_version <> 'earlybird-2026-11-v6')","expected":1},{"old_text":"p_expected_amount_krw <> CASE p_plan_id\n            WHEN 'basic' THEN 3900 WHEN 'standard' THEN 6900 WHEN 'plus' THEN 10900 END)","new_text":"p_expected_amount_krw IS DISTINCT FROM CASE p_plan_id\n            WHEN 'basic' THEN 3900 WHEN 'standard' THEN 6900 WHEN 'plus' THEN 10900\n            WHEN 'pro' THEN 14900 END)","expected":1},{"old_text":"WHEN 'plus' THEN 3 ELSE 99 END","new_text":"WHEN 'plus' THEN 3 WHEN 'pro' THEN 4 ELSE 99 END","expected":2},{"old_text":"        v_preflight.target_following_count) NOT BETWEEN 801 AND 1200 THEN\n        RAISE EXCEPTION 'PLAN_SELECTION_UNAVAILABLE';\n    END IF;\n","new_text":"        v_preflight.target_following_count) NOT BETWEEN 801 AND 1200 THEN\n        RAISE EXCEPTION 'PLAN_SELECTION_UNAVAILABLE';\n    END IF;\n    IF p_plan_id = 'pro' AND greatest(v_preflight.target_followers_count,\n        v_preflight.target_following_count) NOT BETWEEN 1201 AND 1500 THEN\n        RAISE EXCEPTION 'PLAN_SELECTION_UNAVAILABLE';\n    END IF;\n","expected":1}]},
    {"name":"analysis_v2_relationship_coverage_met","sig":"public.analysis_v2_relationship_coverage_met(text,integer,integer)","md5":"4e6b67f34d61eee36582af3af3c1bf8c","pairs":[{"old_text":"        WHEN p_policy = 'allow_missing_10_v1' THEN p_collected >= p_declared - least(p_declared / 10, 10)\n","new_text":"        WHEN p_policy = 'allow_missing_10_v1' THEN p_collected >= p_declared - least(p_declared / 10, 10)\n        WHEN p_policy = 'allow_missing_10_or_5pct_v1' THEN p_collected >= p_declared - greatest(least(p_declared / 10, 10), p_declared / 20)\n","expected":1}]},
    {"name":"analysis_v2_ordinary_paid_coregent_followers_allowed","sig":"public.analysis_v2_ordinary_paid_coregent_followers_allowed(uuid,text,uuid,text,numeric)","md5":"3106f8542f7c5d9d44378da7f1eb22de","pairs":[{"old_text":"p_usd > 0 AND p_usd <= 1.60","new_text":"p_usd > 0 AND p_usd <= 2.0","expected":1}]}
    ]$pro_fn_spec$::jsonb)
               AS patch(name text, sig text, md5 text, pairs jsonb)
    LOOP
        v_oid := to_regprocedure(spec.sig);
        IF v_oid IS NULL THEN
            RAISE EXCEPTION 'PRO_PLAN_FUNCTION_DRIFT: %', spec.name;
        END IF;
        v_definition := pg_get_functiondef(v_oid);
        IF md5(v_definition) IS DISTINCT FROM spec.md5 THEN
            RAISE EXCEPTION 'PRO_PLAN_FUNCTION_DRIFT: %', spec.name;
        END IF;

        v_new_definition := v_definition;
        FOR pair IN
            SELECT *
              FROM jsonb_to_recordset(spec.pairs) AS replacement(old_text text, new_text text, expected integer)
        LOOP
            v_matches := (length(v_new_definition) - length(replace(v_new_definition, pair.old_text, '')))
                         / length(pair.old_text);
            IF v_matches <> pair.expected THEN
                RAISE EXCEPTION 'PRO_PLAN_FUNCTION_DRIFT: %', spec.name;
            END IF;
            v_new_definition := replace(v_new_definition, pair.old_text, pair.new_text);
        END LOOP;
        IF v_new_definition = v_definition THEN
            RAISE EXCEPTION 'PRO_PLAN_FUNCTION_DRIFT: %', spec.name;
        END IF;

        EXECUTE v_new_definition;
    END LOOP;
END;
$pro_functions$;

COMMIT;
