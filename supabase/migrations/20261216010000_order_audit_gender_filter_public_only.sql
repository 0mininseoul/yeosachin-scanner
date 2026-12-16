-- The order audit detail's final gender filter belongs inside the '공개' view (owner, 2026-12-16):
-- the operator picks 공개 first, then 여성 / 남성 / 불명 / 조회 불가 among public accounts only.
-- Until now female, male, unknown and unavailable also kept private accounts, so 불명 mixed every
-- private account (all private rows are unknown) into the public verdicts.
-- load_analysis_order_audit_bundle: those four filters now also require NOT is_private, in the row
-- count and the page alike. Every other filter and section is unchanged. The body is the production
-- definition (20261215070000) with only that condition added; CREATE OR REPLACE keeps the owner,
-- SECURITY DEFINER and the grants. Rollback: the 20261215070000 body.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.load_analysis_order_audit_bundle(p_request_id uuid, p_section text DEFAULT 'summary'::text, p_cursor integer DEFAULT 0, p_page_size integer DEFAULT 25, p_filter text DEFAULT 'all'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_bundle public.analysis_order_audit_bundles%ROWTYPE;
    v_summary JSONB;
    v_rows JSONB := '[]'::JSONB;
    v_total INTEGER := 0;
    v_section TEXT := pg_catalog.lower(COALESCE(p_section, 'summary'));
    v_filter TEXT := pg_catalog.lower(COALESCE(p_filter, 'all'));
BEGIN
    IF p_request_id IS NULL
       OR p_cursor NOT BETWEEN 0 AND 100000
       OR p_page_size NOT BETWEEN 1 AND 50
       OR p_section IS NOT NULL
          AND NOT (p_section IN ('summary', 'mutuals', 'gender', 'interactions', 'risk'))
       OR v_section NOT IN ('summary', 'mutuals', 'gender', 'interactions', 'risk')
       OR v_filter NOT IN ('all', 'public', 'public_female', 'private', 'comments', 'likes',
                           'candidate_likes', 'tags', 'mentions',
                           'female', 'male', 'unknown', 'unavailable')
       OR (v_filter = 'public_female' AND v_section <> 'risk')
       OR (v_filter IN ('female', 'male', 'unknown', 'unavailable') AND v_section <> 'gender') THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_ORDER_AUDIT_INVALID_QUERY', ERRCODE = 'P0001';
    END IF;

    SELECT bundle.*
      INTO v_bundle
      FROM public.analysis_order_audit_bundles AS bundle
     WHERE bundle.request_id = p_request_id
     ORDER BY bundle.version DESC
     LIMIT 1;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    v_summary := public.analysis_order_audit_bundle_payload(v_bundle);

    IF v_section = 'summary' THEN
        RETURN pg_catalog.jsonb_build_object(
            'summary', v_summary,
            'section', v_section,
            'rows', '[]'::JSONB,
            'total', 0,
            'nextCursor', NULL
        );
    END IF;

    IF v_section IN ('mutuals', 'gender', 'risk') THEN
        SELECT pg_catalog.count(*)::INTEGER
          INTO v_total
          FROM public.analysis_order_audit_candidates AS candidate
         WHERE candidate.request_id = v_bundle.request_id
           AND candidate.version = v_bundle.version
           AND (
               v_filter = 'all'
               OR (v_filter = 'private' AND candidate.is_private)
               OR (v_filter = 'public' AND NOT candidate.is_private)
               OR (v_filter = 'public_female'
                   AND NOT candidate.is_private
                   AND candidate.final_gender_output = 'female')
               OR (v_filter IN ('female', 'male', 'unknown', 'unavailable')
                   AND NOT candidate.is_private
                   AND candidate.final_gender_output = v_filter)
           );

        IF v_section = 'mutuals' THEN
            SELECT COALESCE(pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'candidateId', page.candidate_id,
                    'username', page.username,
                    'mutualOrdinal', page.mutual_ordinal,
                    'followingOrdinal', page.following_ordinal,
                    'isPrivate', page.is_private,
                    'isVerified', page.is_verified,
                    'profileAvailable', page.profile_available,
                    'profileImageAvailable', page.profile_image_available,
                    'profileFailureCode', page.profile_failure_code,
                    'finalInclusionState', page.final_inclusion_state,
                    'completeness', CASE
                        WHEN page.profile_available THEN 'complete' ELSE 'partial' END
                ) ORDER BY page.mutual_ordinal NULLS LAST, page.username
            ), '[]'::JSONB)
              INTO v_rows
              FROM (
                  SELECT candidate.*
                    FROM public.analysis_order_audit_candidates AS candidate
                   WHERE candidate.request_id = v_bundle.request_id
                     AND candidate.version = v_bundle.version
                     AND (
                         v_filter = 'all'
                         OR (v_filter = 'private' AND candidate.is_private)
                         OR (v_filter = 'public' AND NOT candidate.is_private)
                         OR (v_filter = 'public_female'
                             AND NOT candidate.is_private
                             AND candidate.final_gender_output = 'female')
                         OR (v_filter IN ('female', 'male', 'unknown', 'unavailable')
                             AND NOT candidate.is_private
                             AND candidate.final_gender_output = v_filter)
                     )
                   ORDER BY candidate.mutual_ordinal NULLS LAST, candidate.username
                   OFFSET p_cursor LIMIT p_page_size
              ) AS page;
        ELSIF v_section = 'gender' THEN
            SELECT COALESCE(pg_catalog.jsonb_agg(
                CASE WHEN page.resolver_audit IS NULL THEN '{}'::jsonb
                     ELSE jsonb_build_object('resolverAudit', page.resolver_audit) END ||
                CASE WHEN page.nonpersonal_evidence IS NULL THEN '{}'::JSONB
                     ELSE pg_catalog.jsonb_build_object('nonpersonalEvidence', page.nonpersonal_evidence) END ||
                pg_catalog.jsonb_build_object(
                    'candidateId', page.candidate_id,
                    'username', page.username,
                    'isPrivate', page.is_private,
                    'initial', pg_catalog.jsonb_build_object(
                        'output', page.initial_gender_output,
                        'model', page.initial_gender_model,
                        'confidence', page.initial_gender_confidence,
                        'reason', page.initial_gender_reason,
                        'operationKey', page.gender_operation_key,
                        'resultHash', page.gender_result_hash
                    ),
                    'final', pg_catalog.jsonb_build_object(
                        'output', page.final_gender_output,
                        'model', page.final_gender_model,
                        'confidence', page.final_gender_confidence,
                        'reason', page.final_gender_reason,
                        'operationKey', page.gender_resolution_operation_key,
                        'resultHash', page.gender_resolution_result_hash
                    ),
                    'completeness', CASE
                        WHEN page.final_gender_output IS NULL THEN 'partial' ELSE 'complete' END
                ) ORDER BY page.mutual_ordinal NULLS LAST, page.username
            ), '[]'::JSONB)
              INTO v_rows
              FROM (
                  SELECT candidate.*
                    FROM public.analysis_order_audit_candidates AS candidate
                   WHERE candidate.request_id = v_bundle.request_id
                     AND candidate.version = v_bundle.version
                     AND (
                         v_filter = 'all'
                         OR (v_filter = 'private' AND candidate.is_private)
                         OR (v_filter = 'public' AND NOT candidate.is_private)
                         OR (v_filter = 'public_female'
                             AND NOT candidate.is_private
                             AND candidate.final_gender_output = 'female')
                         OR (v_filter IN ('female', 'male', 'unknown', 'unavailable')
                             AND NOT candidate.is_private
                             AND candidate.final_gender_output = v_filter)
                     )
                   ORDER BY candidate.mutual_ordinal NULLS LAST, candidate.username
                   OFFSET p_cursor LIMIT p_page_size
              ) AS page;
        ELSE
            SELECT COALESCE(pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'candidateId', page.candidate_id,
                    'username', page.username,
                    'riskComponents', page.risk_components,
                    'riskFormulaVersion', page.risk_formula_version,
                    'preScore', page.pre_score,
                    'rawScore', page.raw_score,
                    'publicScore', page.public_score,
                    'finalScore', page.final_score,
                    'riskBand', page.risk_band,
                    'finalRank', page.final_rank,
                    'featuredRank', page.featured_rank,
                    'recentMutualRank', page.recent_mutual_rank,
                    'partnerSafety', pg_catalog.jsonb_build_object(
                        'operationKey', page.partner_safety_operation_key,
                        'resultHash', page.partner_safety_result_hash
                    ),
                    'completeness', CASE
                        WHEN page.final_score IS NULL THEN 'partial' ELSE 'complete' END
                ) ORDER BY page.final_rank NULLS LAST, page.username
            ), '[]'::JSONB)
              INTO v_rows
              FROM (
                  SELECT candidate.*
                    FROM public.analysis_order_audit_candidates AS candidate
                   WHERE candidate.request_id = v_bundle.request_id
                     AND candidate.version = v_bundle.version
                     AND (
                         v_filter = 'all'
                         OR (v_filter = 'private' AND candidate.is_private)
                         OR (v_filter = 'public' AND NOT candidate.is_private)
                         OR (v_filter = 'public_female'
                             AND NOT candidate.is_private
                             AND candidate.final_gender_output = 'female')
                         OR (v_filter IN ('female', 'male', 'unknown', 'unavailable')
                             AND NOT candidate.is_private
                             AND candidate.final_gender_output = v_filter)
                     )
                   ORDER BY candidate.final_rank NULLS LAST, candidate.username
                   OFFSET p_cursor LIMIT p_page_size
              ) AS page;
        END IF;
    ELSE
        IF v_filter NOT IN ('all', 'comments', 'likes', 'candidate_likes', 'tags', 'mentions') THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_ORDER_AUDIT_INVALID_QUERY', ERRCODE = 'P0001';
        END IF;
        SELECT pg_catalog.count(*)::INTEGER
          INTO v_total
          FROM public.analysis_order_audit_interactions AS interaction
         WHERE interaction.request_id = v_bundle.request_id
           AND interaction.version = v_bundle.version
           AND (
               v_filter = 'all'
               OR (v_filter = 'comments' AND interaction.signal = 'target_post_comment')
               OR (v_filter = 'likes' AND interaction.signal = 'target_post_like')
               OR (v_filter = 'candidate_likes' AND interaction.signal = 'candidate_post_like')
               OR (v_filter = 'tags' AND interaction.signal = 'tag')
               OR (v_filter = 'mentions' AND interaction.signal = 'mention')
           );
        SELECT COALESCE(pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'ordinal', page.ordinal,
                'candidateId', page.candidate_id,
                'username', page.username,
                'signal', page.signal,
                'sourcePostId', page.source_post_id,
                'evidenceId', page.evidence_id,
                'occurredAt', page.occurred_at,
                'commentText', page.comment_text,
                'details', public.analysis_order_audit_redact_json(page.details),
                'completeness', page.completeness_status,
                'gapCodes', pg_catalog.to_jsonb(page.gap_codes)
            ) ORDER BY page.ordinal
        ), '[]'::JSONB)
          INTO v_rows
          FROM (
              SELECT interaction.*
                FROM public.analysis_order_audit_interactions AS interaction
               WHERE interaction.request_id = v_bundle.request_id
                 AND interaction.version = v_bundle.version
                 AND (
                     v_filter = 'all'
                     OR (v_filter = 'comments' AND interaction.signal = 'target_post_comment')
                     OR (v_filter = 'likes' AND interaction.signal = 'target_post_like')
                     OR (v_filter = 'candidate_likes' AND interaction.signal = 'candidate_post_like')
                     OR (v_filter = 'tags' AND interaction.signal = 'tag')
                     OR (v_filter = 'mentions' AND interaction.signal = 'mention')
                 )
               ORDER BY interaction.ordinal
               OFFSET p_cursor LIMIT p_page_size
          ) AS page;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'summary', v_summary,
        'section', v_section,
        'rows', v_rows,
        'total', v_total,
        'nextCursor', CASE
            WHEN p_cursor + p_page_size < v_total THEN p_cursor + p_page_size
            ELSE NULL
        END
    );
END;
$function$;

COMMIT;
