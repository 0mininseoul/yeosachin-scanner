BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Known sources keep a fixed name; any other utm_source is kept as its own
-- short value (lowercase ASCII/Hangul, '.', '_', '-', at most 40 characters).
-- Mirrors isSignupAttributionLabel in lib/services/identity/kakao-signup-attribution.ts.
CREATE OR REPLACE FUNCTION public.admin_console_attribution_label_valid(p_label TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT COALESCE(
        p_label IN (
            '직접 방문', 'UTM: 카카오', 'UTM: 카카오톡', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버',
            'UTM: X', 'UTM: 쓰레드', 'UTM: 기타',
            '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버', '외부 참조: 기타'
        )
        OR p_label ~ '^UTM: [0-9a-z가-힣._-]{1,40}$',
        FALSE
    );
$$;

ALTER TABLE public.users
    DROP CONSTRAINT users_signup_attribution_label_check,
    ADD CONSTRAINT users_signup_attribution_label_check
        CHECK (signup_attribution_label IS NULL
            OR public.admin_console_attribution_label_valid(signup_attribution_label));
ALTER TABLE public.landing_leads
    DROP CONSTRAINT landing_leads_attribution_label_check,
    ADD CONSTRAINT landing_leads_attribution_label_check
        CHECK (attribution_label IS NULL
            OR public.admin_console_attribution_label_valid(attribution_label));
ALTER TABLE public.kakao_signup_discord_outbox
    DROP CONSTRAINT kakao_signup_discord_outbox_attribution_label_check,
    ADD CONSTRAINT kakao_signup_discord_outbox_attribution_label_check
        CHECK (attribution_label IS NULL
            OR public.admin_console_attribution_label_valid(attribution_label));

COMMIT;
