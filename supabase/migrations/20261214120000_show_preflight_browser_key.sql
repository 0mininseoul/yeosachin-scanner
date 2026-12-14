-- Tell signed-out visitors apart in the Preflight console by browser (2026-12-14).
--
-- landing_leads.anonymous_principal_hash is an HMAC of the browser's stable device id (see
-- deriveAnonymousPrincipalHash in lib/services/landing/landing-lead-journey.ts). Every
-- signed-out Preflight row already has one, so the console can group rows from the same
-- browser, like the Cherry console's 'ID 조회' visitor code.
--
-- load_admin_lead_inputs now returns visitorKey: the first 8 hex characters of that hash,
-- only for 'anonymous_device' rows. The full hash, the device id and any IP never leave the
-- database. 8 characters keep two different browsers apart (about 0.01 expected shared codes
-- among 10,000 browsers; 6 characters would give about 3).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $routine$
DECLARE
    patch record;
    definition text;
BEGIN
    -- Both anchors survive the patch, so a second run would add the field twice.
    IF strpos(pg_catalog.pg_get_functiondef(
            'public.load_admin_lead_inputs(text,text,timestamptz,timestamptz,timestamptz,uuid,integer,text)'::regprocedure),
            '''visitorKey''') > 0 THEN
        RAISE EXCEPTION 'PREFLIGHT_BROWSER_KEY_ALREADY_PATCHED';
    END IF;
    FOR patch IN SELECT * FROM (VALUES
        ($old$               target.attribution_origin,
$old$,
         $new$               target.attribution_origin,
               target.anonymous_principal_hash,
$new$),
        ($old$                'targetInstagramId', page.instagram_id,
$old$,
         $new$                'visitorKey', CASE
                    WHEN page.mapping_status = 'anonymous_device'
                         AND page.anonymous_principal_hash ~ '^[0-9a-f]{64}$'
                    THEN pg_catalog.substr(page.anonymous_principal_hash, 1, 8)
                END,
                'targetInstagramId', page.instagram_id,
$new$)
    ) AS patches(original, replacement) LOOP
        definition := pg_catalog.pg_get_functiondef(
            'public.load_admin_lead_inputs(text,text,timestamptz,timestamptz,timestamptz,uuid,integer,text)'::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PREFLIGHT_BROWSER_KEY_DEFINITION_DRIFT';
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$routine$;

NOTIFY pgrst, 'reload schema';

COMMIT;
