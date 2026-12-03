BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.admin_preflight_screen_archive
    ADD COLUMN blite_viewed_screen TEXT
        CONSTRAINT admin_preflight_blite_viewed_screen_check
        CHECK (blite_viewed_screen IN ('result', 'profile', 'fallback_plans', 'fallback_retry'));

GRANT UPDATE (blite_viewed_screen) ON public.admin_preflight_screen_archive TO service_role;

COMMENT ON COLUMN public.admin_preflight_screen_archive.blite_viewed_screen IS
    'First final preview observed by the browser. NULL means no observation. Preview content retains its existing lifetime.';

COMMIT;
