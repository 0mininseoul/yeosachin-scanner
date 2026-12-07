-- Record the target's post count on the preflight, so the B-lite profile fallback can tell a
-- genuinely empty feed (0 posts) apart from other preview failures and show its own screen.
-- The count comes from the profile the preflight already collected: no extra collection.
--
-- * analysis_preflights.target_posts_count: written by the worker before readiness, under its
--   claim lease. NULL means unknown (older rows, or a profile without a post total).
-- * Cleared with the other target fields when the preflight is PII-scrubbed.
-- * Copied into the operator screen archive so /admin0min replays the screen the user saw.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.analysis_preflights
    ADD COLUMN target_posts_count INTEGER,
    ADD CONSTRAINT analysis_preflights_target_posts_count_check
        CHECK (target_posts_count IS NULL OR target_posts_count BETWEEN 0 AND 10000000);

ALTER TABLE public.admin_preflight_screen_archive
    ADD COLUMN target_posts_count INTEGER;

CREATE FUNCTION public.record_analysis_preflight_target_posts_count_v1(
    p_preflight_id UUID,
    p_claim_token UUID,
    p_posts_count INTEGER
)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH recorded AS (
        UPDATE public.analysis_preflights AS preflight
        SET target_posts_count = p_posts_count
        WHERE preflight.id = p_preflight_id
          AND preflight.status = 'processing'
          AND preflight.lease_token = p_claim_token
          AND preflight.lease_expires_at > pg_catalog.clock_timestamp()
          AND preflight.pii_scrubbed_at IS NULL
          AND p_posts_count BETWEEN 0 AND 10000000
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM recorded);
$$;

REVOKE ALL ON FUNCTION public.record_analysis_preflight_target_posts_count_v1(UUID, UUID, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_analysis_preflight_target_posts_count_v1(UUID, UUID, INTEGER)
    TO service_role;

CREATE FUNCTION public.scrub_analysis_preflight_target_posts_count_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF NEW.pii_scrubbed_at IS NOT NULL THEN
        NEW.target_posts_count := NULL;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.scrub_analysis_preflight_target_posts_count_v1()
    FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER scrub_analysis_preflight_target_posts_count
    BEFORE UPDATE OF pii_scrubbed_at ON public.analysis_preflights
    FOR EACH ROW
    EXECUTE FUNCTION public.scrub_analysis_preflight_target_posts_count_v1();

-- Redefine the archive copy only if it is still the definition from 20261120140000.
DO $guard$
BEGIN
    IF (
        SELECT pg_catalog.md5(p.prosrc)
        FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'public.admin_console_archive_preflight_screen(public.analysis_preflights)'::regprocedure
    ) IS DISTINCT FROM '55aadc50259133abd46d557677f34a55' THEN
        RAISE EXCEPTION 'ADMIN_PREFLIGHT_SCREEN_ARCHIVE_DEFINITION_DRIFT';
    END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.admin_console_archive_preflight_screen(p_preflight public.analysis_preflights)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    IF p_preflight.status NOT IN ('ready', 'consumed', 'expired')
       OR p_preflight.ready_at IS NULL
       OR p_preflight.pii_scrubbed_at IS NOT NULL
       OR p_preflight.target_instagram_id IS NULL
       OR p_preflight.plan_cards_snapshot IS NULL
       OR p_preflight.pricing_snapshot IS NULL THEN
        RETURN;
    END IF;
    INSERT INTO public.admin_preflight_screen_archive (
        preflight_id, user_id, ready_at,
        target_instagram_id,
        target_full_name,
        target_bio,
        target_profile_image_url,
        target_followers_count,
        target_following_count,
        target_posts_count,
        target_is_private,
        access_mode,
        capacity_required_plan_id,
        required_plan_id,
        exclusion_decision,
        expires_at,
        launch_status_snapshot,
        plan_cards_snapshot,
        pricing_snapshot,
        pricing_version
    ) VALUES (
        p_preflight.id, p_preflight.user_id, p_preflight.ready_at,
        p_preflight.target_instagram_id,
        p_preflight.target_full_name,
        p_preflight.target_bio,
        p_preflight.target_profile_image_url,
        p_preflight.target_followers_count,
        p_preflight.target_following_count,
        p_preflight.target_posts_count,
        p_preflight.target_is_private,
        p_preflight.access_mode,
        p_preflight.capacity_required_plan_id,
        p_preflight.required_plan_id,
        p_preflight.exclusion_decision,
        p_preflight.expires_at,
        p_preflight.launch_status_snapshot,
        p_preflight.plan_cards_snapshot,
        p_preflight.pricing_snapshot,
        p_preflight.pricing_version
    )
    ON CONFLICT (preflight_id) DO NOTHING;
END;
$$;

COMMIT;
