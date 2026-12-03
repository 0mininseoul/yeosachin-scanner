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
GRANT SELECT, INSERT ON TABLE public.admin_preflight_blite_views TO service_role;
GRANT UPDATE (show_profile_image) ON TABLE public.admin_preflight_blite_views TO service_role;

COMMENT ON TABLE public.admin_preflight_blite_views IS
    'First final preview observed by the browser, including observations before preflight is ready. No preview content is stored here.';

COMMIT;
