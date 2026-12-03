BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.admin_preflight_blite_views (
    preflight_id UUID PRIMARY KEY,
    view_id UUID NOT NULL,
    started_at_ms BIGINT NOT NULL CHECK (started_at_ms > 0),
    screen TEXT NOT NULL CHECK (screen IN ('result', 'profile', 'fallback_plans', 'fallback_retry')),
    show_profile_image BOOLEAN NOT NULL DEFAULT FALSE CHECK (NOT show_profile_image OR screen = 'result')
);

ALTER TABLE public.admin_preflight_blite_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_preflight_blite_views FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.admin_preflight_blite_views TO service_role;

CREATE FUNCTION public.record_admin_preflight_blite_view_v1(
    p_preflight_id UUID,
    p_view_id UUID,
    p_started_at_ms BIGINT,
    p_screen TEXT,
    p_image_visible BOOLEAN
)
RETURNS VOID
LANGUAGE SQL
SECURITY DEFINER
SET search_path = ''
AS $$
    INSERT INTO public.admin_preflight_blite_views AS prior
        (preflight_id, view_id, started_at_ms, screen, show_profile_image)
    VALUES (p_preflight_id, p_view_id, p_started_at_ms, p_screen, p_image_visible)
    ON CONFLICT (preflight_id) DO UPDATE SET
        view_id = EXCLUDED.view_id,
        started_at_ms = EXCLUDED.started_at_ms,
        screen = EXCLUDED.screen,
        show_profile_image = EXCLUDED.show_profile_image
    WHERE EXCLUDED.started_at_ms < prior.started_at_ms
       OR (EXCLUDED.started_at_ms = prior.started_at_ms
           AND EXCLUDED.view_id = prior.view_id
           AND EXCLUDED.screen = prior.screen
           AND EXCLUDED.show_profile_image
           AND NOT prior.show_profile_image);
$$;

REVOKE ALL ON FUNCTION public.record_admin_preflight_blite_view_v1(UUID, UUID, BIGINT, TEXT, BOOLEAN)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_admin_preflight_blite_view_v1(UUID, UUID, BIGINT, TEXT, BOOLEAN)
    TO service_role;

COMMENT ON TABLE public.admin_preflight_blite_views IS
    'First final preview observed by the browser, including observations before preflight is ready. No preview content is stored here.';

COMMIT;
