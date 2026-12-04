BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.admin_console_attribution_label_valid(p_label TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT COALESCE(p_label IN (
        '직접 방문', 'UTM: 카카오', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버', 'UTM: 기타',
        '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버', '외부 참조: 기타'
    ), FALSE);
$$;

ALTER TABLE public.users
    DROP CONSTRAINT users_signup_attribution_label_check,
    ADD CONSTRAINT users_signup_attribution_label_check
        CHECK (signup_attribution_label IN (
            '직접 방문', 'UTM: 카카오', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버', 'UTM: 기타',
            '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버', '외부 참조: 기타'
        ));
ALTER TABLE public.landing_leads
    DROP CONSTRAINT landing_leads_attribution_label_check,
    ADD CONSTRAINT landing_leads_attribution_label_check
        CHECK (attribution_label IN (
            '직접 방문', 'UTM: 카카오', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버', 'UTM: 기타',
            '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버', '외부 참조: 기타'
        ));
ALTER TABLE public.kakao_signup_discord_outbox
    DROP CONSTRAINT kakao_signup_discord_outbox_attribution_label_check,
    ADD CONSTRAINT kakao_signup_discord_outbox_attribution_label_check
        CHECK (attribution_label IN (
            '직접 방문', 'UTM: 카카오', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버', 'UTM: 기타',
            '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버', '외부 참조: 기타'
        ));

DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef('public.set_kakao_signup_discord_outbox_profile(uuid,text,char,text,timestamptz,text,text)'::regprocedure);
    preflight_definition TEXT := pg_catalog.pg_get_functiondef('public.load_admin_lead_inputs(text,text,timestamptz,timestamptz,timestamptz,uuid,integer,text)'::regprocedure);
    preflight_anchor TEXT := $anchor$COALESCE(account.signup_attribution_label, page.attribution_label)$anchor$;
    label_anchor TEXT := $anchor$p_attribution_label IN ('직접 방문','UTM: 카카오','UTM: 구글','UTM: 인스타그램','UTM: 기타','외부 참조: 카카오','외부 참조: 구글','외부 참조: 인스타그램','외부 참조: 기타')$anchor$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, label_anchor, '')) <> pg_catalog.length(label_anchor) THEN
        RAISE EXCEPTION 'SIGNUP_ATTRIBUTION_LABEL_DEFINITION_DRIFT';
    END IF;
    IF pg_catalog.length(preflight_definition) - pg_catalog.length(pg_catalog.replace(preflight_definition, preflight_anchor, '')) <> pg_catalog.length(preflight_anchor) THEN
        RAISE EXCEPTION 'PREFLIGHT_ATTRIBUTION_DEFINITION_DRIFT';
    END IF;
    -- A direct return visit has no external reference to supersede signup attribution.
    EXECUTE pg_catalog.replace(preflight_definition, preflight_anchor, $replacement$
        COALESCE(NULLIF(page.attribution_label, '직접 방문'), account.signup_attribution_label, page.attribution_label)
    $replacement$);
    EXECUTE pg_catalog.replace(definition, label_anchor, 'public.admin_console_attribution_label_valid(p_attribution_label)');
END;
$migration$;

COMMIT;
