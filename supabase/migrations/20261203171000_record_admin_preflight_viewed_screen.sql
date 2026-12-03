BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.admin_preflight_blite_views (
    preflight_id UUID PRIMARY KEY,
    view_id UUID NOT NULL,
    screen TEXT NOT NULL CHECK (screen IN ('result', 'profile', 'fallback_plans', 'fallback_retry')),
    show_profile_image BOOLEAN NOT NULL DEFAULT FALSE CHECK (NOT show_profile_image OR screen = 'result')
);

ALTER TABLE public.admin_preflight_blite_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_preflight_blite_views FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.admin_preflight_blite_views TO service_role;

CREATE FUNCTION public.record_admin_preflight_blite_view_v1(
    p_preflight_id UUID,
    p_view_id UUID,
    p_screen TEXT,
    p_image_visible BOOLEAN
)
RETURNS VOID
LANGUAGE SQL
SECURITY DEFINER
SET search_path = ''
AS $$
    INSERT INTO public.admin_preflight_blite_views AS prior
        (preflight_id, view_id, screen, show_profile_image)
    VALUES (p_preflight_id, p_view_id, p_screen, p_image_visible)
    ON CONFLICT (preflight_id) DO UPDATE SET show_profile_image = TRUE
    WHERE EXCLUDED.view_id = prior.view_id
      AND EXCLUDED.screen = prior.screen
      AND EXCLUDED.show_profile_image
      AND NOT prior.show_profile_image;
$$;

REVOKE ALL ON FUNCTION public.record_admin_preflight_blite_view_v1(UUID, UUID, TEXT, BOOLEAN)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_admin_preflight_blite_view_v1(UUID, UUID, TEXT, BOOLEAN)
    TO service_role;

COMMENT ON TABLE public.admin_preflight_blite_views IS
    'First received browser observation of a final preview, including observations before preflight is ready. No preview content is stored here.';

COMMIT;
