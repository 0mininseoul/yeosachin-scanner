-- Correct the delivered result of order 85a719 (Standard, risk-policy-v2.6, paid 2026-12-07).
-- It was finalized before the business/pet subject screen (20261208000500, PR #1072) existed, so its
-- two featured high-risk accounts were a pet account and an esthetic shop. The owner asked to correct
-- this one result. This publishes a result revision that re-tiers the stored v2.6 scores with those two
-- accounts outside the personal ranking, as assignRelativeRiskTiersV26 does for official accounts:
--   * the pet and shop accounts become normal at their natural scores (3.5, 2.7) without a narrative;
--   * the two inbound personal accounts next in line take the high-risk slots (9.1, 8.2);
--   * the next two personal accounts take the caution slots (6.5, 6.3);
--   * every other row is copied unchanged.
-- The original rows stay in analysis_v2_female_results. Customer reads use
-- analysis_v2_effective_female_results, which serves the published revision.
-- The AI inputs were purged at completion, so the two new high-risk explanations are written from the
-- stored interaction facts and feature overviews, with names taken from the stored rows.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Revisions were only used to re-evaluate v2.10 test results. A v2.11 source is now allowed too.
ALTER TABLE public.analysis_v2_result_revisions
    DROP CONSTRAINT analysis_v2_result_revisions_source_ai_stage_policy_check,
    ADD CONSTRAINT analysis_v2_result_revisions_source_ai_stage_policy_check
        CHECK (source_ai_stage_policy IN ('ai-stage-policy-v2.10', 'ai-stage-policy-v2.11'));

CREATE TEMPORARY TABLE nonpersonal_revision_plan (
    old_ordinal smallint PRIMARY KEY,
    new_ordinal smallint NOT NULL UNIQUE,
    display_score numeric NOT NULL,
    risk_band text NOT NULL,
    featured_rank smallint,
    line_one text,
    line_two text
) ON COMMIT DROP;

-- {c} is the candidate's stored full name and {t} the target's. The lines follow the stored
-- interaction-card format the result reader enforces (storedRiskNarrativeLinesV1Schema): one sentence,
-- then two, each ending in 요, an interaction term, and no number, quantity word or coverage caveat.
INSERT INTO nonpersonal_revision_plan VALUES
    (4, 1, 9.1, 'high_risk', 1,
     '{c}님은 {t}님 게시물에 직접 좋아요를 남기며 관심을 보였어요.',
     '{c}님은 {t}님이 가장 최근에 맞팔한 여자 계정 가운데 하나예요. 바다 여행과 노들섬 나들이, 러닝 기록까지 소소한 일상이 피드에 단정하게 담겨 있어요.'),
    (6, 2, 8.2, 'high_risk', 2,
     '{c}님은 {t}님 게시물에 직접 좋아요를 남기며 관심을 보였어요.',
     '뉴욕과 태국 등 해외여행 기록이 {c}님 피드에 차곡차곡 쌓여 있어요. 지인들과 보내는 평범한 일상도 자연스럽게 담겨 있어요.'),
    (3, 3, 6.5, 'caution', 1, NULL, NULL),
    (9, 4, 6.3, 'caution', 2, NULL, NULL),
    (1, 5, 3.5, 'normal', NULL, NULL, NULL),
    (5, 6, 3.2, 'normal', NULL, NULL, NULL),
    (2, 7, 2.7, 'normal', NULL, NULL, NULL),
    (7, 8, 2.2, 'normal', NULL, NULL, NULL),
    (8, 9, 2.1, 'normal', NULL, NULL, NULL),
    (10, 10, 2.0, 'normal', NULL, NULL, NULL),
    (11, 11, 2.0, 'normal', NULL, NULL, NULL),
    (12, 12, 1.8, 'normal', NULL, NULL, NULL),
    (13, 13, 1.7, 'normal', NULL, NULL, NULL),
    (14, 14, 1.7, 'normal', NULL, NULL, NULL),
    (15, 15, 1.7, 'normal', NULL, NULL, NULL),
    (16, 16, 1.6, 'normal', NULL, NULL, NULL),
    (17, 17, 1.6, 'normal', NULL, NULL, NULL);

CREATE TEMPORARY TABLE nonpersonal_revision_rows ON COMMIT DROP AS
SELECT NULL::uuid AS revision_id, f.candidate_id, f.sort_ordinal, f.instagram_id, f.full_name,
    f.profile_image_url, f.bio, f.display_score, f.risk_band, f.featured_rank, f.recent_mutual_rank,
    f.analysis_depth, f.one_line_overview, f.narrative_line_one, f.narrative_line_two
FROM public.analysis_v2_result_revision_female_rows AS f WHERE false;

DO $migration$
DECLARE
    target constant text := '3cb8ffc82b6c116259ae1166eac31c0ec513386c7338a0e9793dc14230800e1f';
    expected_rows constant text := 'c3d919414562bf2e9ed5729614e62d67027463f5570ecce835da41b2a86721e1';
    v_request uuid;
    v_summary public.analysis_v2_result_summaries%ROWTYPE;
    v_target_name text;
    v_rows_sha text;
    v_payload_hash text;
    v_revision_id uuid;
    v_count integer;
BEGIN
    IF NOT EXISTS (SELECT FROM public.earlybird_orders o
                   WHERE encode(sha256(convert_to(o.id::text, 'UTF8')), 'hex') = target) THEN
        -- A database without this order (a local reset) records nothing.
        RETURN;
    END IF;
    SELECT r.id INTO v_request
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id = o.result_request_id
    WHERE encode(sha256(convert_to(o.id::text, 'UTF8')), 'hex') = target
      AND (o.status, o.plan_id) = ('completed', 'standard')
      AND (r.status, r.pipeline_version, r.plan_access_mode_snapshot, r.selected_plan_id_snapshot)
          = ('completed', 'v2', 'production', 'standard')
      AND r.policy_versions_snapshot = '{"pipeline":"v2","risk":"risk-policy-v2.6","aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}'::jsonb
    FOR UPDATE OF o, r;
    IF v_request IS NULL THEN
        RAISE EXCEPTION 'NONPERSONAL_REVISION_85A719_TARGET_DRIFT';
    END IF;
    SELECT s.* INTO v_summary FROM public.analysis_v2_result_summaries s
    WHERE s.request_id = v_request FOR UPDATE;
    IF NOT FOUND OR v_summary.score_policy_version <> 'risk-policy-v2.6'
       OR v_summary.female_count <> 17 THEN
        RAISE EXCEPTION 'NONPERSONAL_REVISION_85A719_SUMMARY_DRIFT';
    END IF;
    IF EXISTS (SELECT FROM public.analysis_v2_result_revisions rev WHERE rev.request_id = v_request) THEN
        RAISE EXCEPTION 'NONPERSONAL_REVISION_85A719_ALREADY_REVISED';
    END IF;
    -- Pins every field the revision copies or renders, plus the target name used in the lines.
    SELECT encode(sha256(convert_to(md5(coalesce(v_summary.target_full_name, '')) || E'\n' || string_agg(
            f.candidate_id || '|' || f.sort_ordinal || '|' || f.display_score::text || '|' || f.risk_band
            || '|' || coalesce(f.featured_rank::text, '-') || '|' || coalesce(f.recent_mutual_rank::text, '-')
            || '|' || f.analysis_depth || '|' || f.instagram_id || '|' || md5(coalesce(f.full_name, ''))
            || '|' || md5(coalesce(f.profile_image_url, '')) || '|' || md5(coalesce(f.bio, ''))
            || '|' || md5(f.one_line_overview),
            E'\n' ORDER BY f.sort_ordinal), 'UTF8')), 'hex')
    INTO v_rows_sha
    FROM public.analysis_v2_female_results f WHERE f.request_id = v_request;
    IF v_rows_sha IS DISTINCT FROM expected_rows THEN
        RAISE EXCEPTION 'NONPERSONAL_REVISION_85A719_ROWS_DRIFT';
    END IF;
    v_target_name := NULLIF(btrim(v_summary.target_full_name), '');
    IF v_target_name IS NULL OR EXISTS (
        SELECT FROM public.analysis_v2_female_results f
        JOIN nonpersonal_revision_plan p ON p.old_ordinal = f.sort_ordinal
        WHERE f.request_id = v_request AND p.line_one IS NOT NULL AND NULLIF(btrim(f.full_name), '') IS NULL
    ) THEN
        RAISE EXCEPTION 'NONPERSONAL_REVISION_85A719_NAME_MISSING';
    END IF;

    INSERT INTO nonpersonal_revision_rows
    SELECT NULL, f.candidate_id, p.new_ordinal, f.instagram_id, f.full_name, f.profile_image_url, f.bio,
        p.display_score, p.risk_band, p.featured_rank, f.recent_mutual_rank,
        CASE WHEN p.line_one IS NULL THEN 'features' ELSE 'narrative' END,
        f.one_line_overview,
        replace(replace(p.line_one, '{c}', btrim(f.full_name)), '{t}', v_target_name),
        replace(replace(p.line_two, '{c}', btrim(f.full_name)), '{t}', v_target_name)
    FROM public.analysis_v2_female_results f
    JOIN nonpersonal_revision_plan p ON p.old_ordinal = f.sort_ordinal
    WHERE f.request_id = v_request;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count <> 17 THEN
        RAISE EXCEPTION 'NONPERSONAL_REVISION_85A719_PLAN_DRIFT';
    END IF;

    SELECT encode(sha256(convert_to(concat_ws(E'\n', 'analysis-v2-nonpersonal-revision-payload:v1',
            v_request::text, v_rows_sha,
            encode(sha256(convert_to('feature-subject-screen:nonpersonal-subject-v1:pet,business', 'UTF8')), 'hex'),
            v_summary.male_count::text, v_summary.female_count::text, v_summary.unknown_count::text,
            jsonb_agg(to_jsonb(x) - 'revision_id' ORDER BY x.sort_ordinal)::text), 'UTF8')), 'hex')
    INTO v_payload_hash
    FROM nonpersonal_revision_rows x;

    INSERT INTO public.analysis_v2_result_revisions (
        request_id, revision_number, state, source_ai_stage_policy, evaluation_ai_stage_policy,
        source_fingerprint, original_finalizer_input_hash, semantic_input_fingerprint, payload_hash,
        idempotency_key, male_count, female_count, unknown_count
    ) VALUES (
        v_request, 1, 'published', 'ai-stage-policy-v2.11', 'ai-stage-policy-v2.11',
        v_rows_sha, v_summary.finalizer_input_hash,
        encode(sha256(convert_to('feature-subject-screen:nonpersonal-subject-v1:pet,business', 'UTF8')), 'hex'),
        v_payload_hash,
        encode(sha256(convert_to('analysis-v2-nonpersonal-revision:85a719:v1', 'UTF8')), 'hex'),
        v_summary.male_count, v_summary.female_count, v_summary.unknown_count
    ) RETURNING revision_id INTO v_revision_id;

    INSERT INTO public.analysis_v2_result_revision_female_rows (
        revision_id, candidate_id, sort_ordinal, instagram_id, full_name, profile_image_url, bio,
        display_score, risk_band, featured_rank, recent_mutual_rank, analysis_depth, one_line_overview,
        narrative_line_one, narrative_line_two
    )
    SELECT v_revision_id, x.candidate_id, x.sort_ordinal, x.instagram_id, x.full_name, x.profile_image_url,
        x.bio, x.display_score, x.risk_band, x.featured_rank, x.recent_mutual_rank, x.analysis_depth,
        x.one_line_overview, x.narrative_line_one, x.narrative_line_two
    FROM nonpersonal_revision_rows x;
END;
$migration$;

COMMIT;
