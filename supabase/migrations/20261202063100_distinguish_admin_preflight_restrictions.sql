-- Classify expected validation and policy outcomes for the operator list only.
BEGIN;

CREATE OR REPLACE FUNCTION public.load_admin_lead_inputs(
    p_mapping_status TEXT DEFAULT NULL,
    p_instagram_id TEXT DEFAULT NULL,
    p_from TIMESTAMPTZ DEFAULT NULL,
    p_to TIMESTAMPTZ DEFAULT NULL,
    p_cursor_created_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_page_size INTEGER DEFAULT 25,
    p_preflight_status TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_rows JSONB;
BEGIN
    IF p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 51
       OR (p_mapping_status IS NOT NULL AND p_mapping_status NOT IN (
            'legacy_unlinked', 'anonymous_device',
            'authenticated_user', 'unlinked_after_deletion'
       ))
       OR (p_instagram_id IS NOT NULL AND p_instagram_id !~ '^[a-z0-9._]{1,30}$')
       OR ((p_cursor_created_at IS NULL) <> (p_cursor_id IS NULL))
       OR (p_preflight_status IS NOT NULL AND p_preflight_status NOT IN (
            'processing', 'completed', 'failed', 'restricted', 'not_requested', 'unknown'
       )) THEN
        RAISE EXCEPTION 'ADMIN_LEAD_INPUT_FILTER_INVALID';
    END IF;

    WITH page AS (
        SELECT target.id,
               target.instagram_id,
               target.mapping_status,
               target.auth_user_id,
               target.attribution_label,
               target.created_at,
               target.source_preflight_id,
               target.preflight_status,
               outcome.restricted AS preflight_restricted,
               target.preflight_stage,
               target.preflight_error_code,
               target.preflight_outcome_at,
               target.preflight_followers_count,
               target.preflight_following_count,
               target.preflight_is_private,
               target.preflight_required_plan_id,
               (
                   (live.id IS NOT NULL AND live.pii_scrubbed_at IS NULL
                    AND live.status IN ('ready', 'consumed', 'expired') AND live.ready_at IS NOT NULL)
                   OR EXISTS (
                       SELECT 1 FROM public.admin_preflight_screen_archive AS archive
                       WHERE archive.preflight_id = target.source_preflight_id
                   )
               ) AS preflight_screen_available,
               excluded.instagram_id AS excluded_instagram_id
        FROM public.landing_leads AS target
        CROSS JOIN LATERAL (
            SELECT (target.preflight_status = 'failed' AND (
                target.preflight_error_code IN (
                    'TARGET_PRIVATE', 'TARGET_NOT_FOUND', 'TARGET_UNSUPPORTED',
                    'OVER_PLUS_CAPACITY', 'PLAN_CAPACITY_EXCEEDED',
                    'HANDLE_FORMAT_INVALID', 'EXCLUSION_RULE_VIOLATION'
                )
                OR (target.preflight_stage = 'request' AND target.preflight_error_code IN ('RATE_LIMITED', 'UNAUTHORIZED'))
            )) IS TRUE AS restricted
        ) AS outcome
        LEFT JOIN LATERAL (
            SELECT candidate.instagram_id
            FROM public.landing_leads AS candidate
            WHERE candidate.input_context = 'excluded'
              AND (
                  candidate.journey_id = target.journey_id
                  OR (
                      target.source_preflight_id IS NOT NULL
                      AND candidate.source_preflight_id = target.source_preflight_id
                  )
              )
            ORDER BY candidate.created_at ASC, candidate.id ASC
            LIMIT 1
        ) AS excluded ON TRUE
        LEFT JOIN public.analysis_preflights AS live ON live.id = target.source_preflight_id
        WHERE target.input_context = 'target'
          AND (p_mapping_status IS NULL OR target.mapping_status = p_mapping_status)
          AND (
              p_preflight_status IS NULL
              OR (p_preflight_status = 'not_requested' AND target.source_preflight_id IS NULL AND target.preflight_status IS NULL)
              OR (p_preflight_status = 'unknown' AND target.source_preflight_id IS NOT NULL AND target.preflight_status IS NULL)
              OR (p_preflight_status = 'restricted' AND outcome.restricted)
              OR (target.preflight_status = p_preflight_status AND NOT outcome.restricted)
          )
          AND (p_from IS NULL OR target.created_at >= p_from)
          AND (p_to IS NULL OR target.created_at < p_to)
          AND (
              p_instagram_id IS NULL
              OR target.instagram_id = p_instagram_id
              OR excluded.instagram_id = p_instagram_id
          )
          AND (
              p_cursor_created_at IS NULL
              OR (target.created_at, target.id) < (p_cursor_created_at, p_cursor_id)
          )
        ORDER BY target.created_at DESC, target.id DESC
        LIMIT p_page_size
    )
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'inputAt', page.created_at,
                'mappingStatus', page.mapping_status,
                'userName', account.name,
                'attributionLabel', COALESCE(account.signup_attribution_label, page.attribution_label),
                'targetInstagramId', page.instagram_id,
                'excludedInstagramId', page.excluded_instagram_id,
                'preflightId', page.source_preflight_id,
                'preflightStatus', page.preflight_status,
                'preflightRestricted', page.preflight_restricted,
                'preflightStage', page.preflight_stage,
                'preflightErrorCode', page.preflight_error_code,
                'preflightOutcomeAt', page.preflight_outcome_at,
                'preflightFollowersCount', page.preflight_followers_count,
                'preflightFollowingCount', page.preflight_following_count,
                'preflightIsPrivate', page.preflight_is_private,
                'preflightRequiredPlanId', page.preflight_required_plan_id,
                'preflightScreenAvailable', page.preflight_screen_available,
                'cursorCreatedAt', page.created_at,
                'cursorId', page.id
            )
            ORDER BY page.created_at DESC, page.id DESC
        ),
        '[]'::JSONB
    )
    INTO v_rows
    FROM page
    LEFT JOIN public.users AS account ON account.id = page.auth_user_id;

    RETURN pg_catalog.jsonb_build_object('rows', v_rows);
END;
$$;

COMMIT;
