-- Show where a '외부 참조: 기타' visit came from in the Preflight console (2026-12-14).
--
-- The first-touch cookie already keeps the referrer origin (scheme and host only, no path or
-- query) next to the label, but a landing journey stored only the label. Signup records keep
-- the origin in kakao_signup_discord_outbox.attribution_origin.
--
-- 1. landing_leads.attribution_origin stores that origin. The CHECK uses the same shape the
--    signup outbox already accepts.
-- 2. set_landing_lead_journey_attribution(uuid, text, text) sets the label and the origin
--    together, only while the label is still empty. The two-argument function stays as it is
--    for callers that have no origin.
-- 3. load_admin_lead_inputs returns attributionOrigin for the label it shows: the visit's
--    origin when the visit label is shown, the signup origin when the signup label is shown.
--    Rows saved before this change have no visit origin.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.admin_console_attribution_origin_valid(p_origin text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
    SELECT coalesce(
        p_origin ~ '^https?://[a-z0-9][a-z0-9.-]{0,251}/$'
        AND p_origin ~ '^https?://[^/]*\.[^/]+/$'
        AND p_origin !~ '^https?://(?:localhost|(?:[0-9]{1,3}\.){3}[0-9]{1,3})/'
        AND p_origin !~ '\.(localhost|local|internal|test|example|invalid|home|lan|localdomain|corp)/$',
        false
    );
$function$;
REVOKE ALL ON FUNCTION public.admin_console_attribution_origin_valid(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_console_attribution_origin_valid(text) TO service_role;

ALTER TABLE public.landing_leads
    ADD COLUMN attribution_origin text,
    ADD CONSTRAINT landing_leads_attribution_origin_check CHECK (
        attribution_origin IS NULL OR public.admin_console_attribution_origin_valid(attribution_origin)
    );

CREATE FUNCTION public.set_landing_lead_journey_attribution(p_journey_id uuid, p_label text, p_origin text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    IF p_journey_id IS NULL OR NOT public.admin_console_attribution_label_valid(p_label) THEN
        RETURN FALSE;
    END IF;
    UPDATE public.landing_leads
    SET attribution_label = p_label,
        attribution_origin = CASE WHEN public.admin_console_attribution_origin_valid(p_origin) THEN p_origin END
    WHERE journey_id = p_journey_id AND attribution_label IS NULL;
    RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public.set_landing_lead_journey_attribution(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_landing_lead_journey_attribution(uuid, text, text) TO service_role;

DO $routine$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ($old$               target.attribution_label,
$old$,
         $new$               target.attribution_label,
               target.attribution_origin,
$new$),
        ($old$                'targetInstagramId', page.instagram_id,
$old$,
         $new$                'attributionOrigin', CASE
                    WHEN NULLIF(page.attribution_label, '직접 방문') IS NOT NULL THEN page.attribution_origin
                    WHEN account.signup_attribution_label IS NOT NULL THEN CASE
                        WHEN signup.attribution_label IS NOT DISTINCT FROM account.signup_attribution_label
                        THEN signup.attribution_origin END
                    ELSE page.attribution_origin
                END,
                'targetInstagramId', page.instagram_id,
$new$),
        ($old$    LEFT JOIN public.users AS account ON account.id = page.auth_user_id;
$old$,
         $new$    LEFT JOIN public.users AS account ON account.id = page.auth_user_id
    LEFT JOIN public.kakao_signup_discord_outbox AS signup ON signup.user_id = account.id;
$new$)
    ) AS patches(original, replacement) LOOP
        definition := pg_catalog.pg_get_functiondef(
            'public.load_admin_lead_inputs(text,text,timestamptz,timestamptz,timestamptz,uuid,integer,text)'::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PREFLIGHT_REFERRER_ORIGIN_DEFINITION_DRIFT';
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$routine$;

NOTIFY pgrst, 'reload schema';

COMMIT;
