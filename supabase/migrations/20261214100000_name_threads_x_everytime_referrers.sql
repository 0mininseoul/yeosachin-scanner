-- Name Threads, X, Everytime and Cherry referrers instead of '외부 참조: 기타' (2026-12-14).
--
-- The proxy now labels a referrer on threads.net / threads.com as '외부 참조: 쓰레드',
-- x.com / twitter.com / t.co as '외부 참조: X' and everytime.kr as '외부 참조: 에브리타임'
-- (subdomains included). cherry.yeosachin.com sets no first-touch cookie of its own, so its
-- hand-off to the main site becomes '내부 참조: 체리'. The service's other hosts become
-- '직접 방문' and need no new label.
--
-- admin_console_attribution_label_valid backs the label CHECKs on users, landing_leads and
-- kakao_signup_discord_outbox and every attribution writer. This only adds four labels, so
-- every stored label stays valid; the guard below proves it before COMMIT.
-- Mirrors isSignupAttributionLabel in lib/services/identity/kakao-signup-attribution.ts.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.admin_console_attribution_label_valid(p_label TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT COALESCE(
        p_label IN (
            '직접 방문', 'UTM: 카카오', 'UTM: 카카오톡', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버',
            'UTM: X', 'UTM: 쓰레드', 'UTM: 기타',
            '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버',
            '외부 참조: 쓰레드', '외부 참조: X', '외부 참조: 에브리타임', '외부 참조: 기타',
            '내부 참조: 체리'
        )
        OR p_label ~ '^UTM: [0-9a-z가-힣._-]{1,40}$',
        FALSE
    );
$$;

DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM public.users
               WHERE signup_attribution_label IS NOT NULL
                 AND NOT public.admin_console_attribution_label_valid(signup_attribution_label))
       OR EXISTS (SELECT 1 FROM public.landing_leads
               WHERE attribution_label IS NOT NULL
                 AND NOT public.admin_console_attribution_label_valid(attribution_label))
       OR EXISTS (SELECT 1 FROM public.kakao_signup_discord_outbox
               WHERE attribution_label IS NOT NULL
                 AND NOT public.admin_console_attribution_label_valid(attribution_label)) THEN
        RAISE EXCEPTION 'ATTRIBUTION_LABEL_SET_NARROWED';
    END IF;
END;
$guard$;

COMMIT;
