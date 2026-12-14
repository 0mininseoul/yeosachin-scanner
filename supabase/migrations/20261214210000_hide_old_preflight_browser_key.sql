-- Show a signed-out Preflight row's browser code only for 7 days after the input (2026-12-14).
--
-- The code (first 8 hex of landing_leads.anonymous_principal_hash, added by
-- 20261214120000_show_preflight_browser_key) stays the same for as long as the browser keeps
-- its device id. Once an operator matches one signed-out row to a member, every older row with
-- the same code would read as that member's too. load_admin_lead_inputs now sends visitorKey
-- only for rows entered in the last 7 days; older rows get null and the console says the code
-- is hidden. The window matches PREFLIGHT_BROWSER_KEY_DAYS in
-- lib/contracts/admin-preflight-browser-key.ts, which also guards the API response.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $routine$
DECLARE
    definition text;
    original constant text := $old$                         AND page.anonymous_principal_hash ~ '^[0-9a-f]{64}$'
                    THEN pg_catalog.substr(page.anonymous_principal_hash, 1, 8)
$old$;
    replacement constant text := $new$                         AND page.anonymous_principal_hash ~ '^[0-9a-f]{64}$'
                         AND page.created_at >= pg_catalog.now() - '7 days'::pg_catalog.interval
                    THEN pg_catalog.substr(page.anonymous_principal_hash, 1, 8)
$new$;
BEGIN
    definition := pg_catalog.pg_get_functiondef(
        'public.load_admin_lead_inputs(text,text,timestamptz,timestamptz,timestamptz,uuid,integer,text)'::regprocedure);
    -- The anchor survives the patch, so a second run would add the window twice.
    IF strpos(definition, '''7 days''::pg_catalog.interval') > 0 THEN
        RAISE EXCEPTION 'PREFLIGHT_BROWSER_KEY_WINDOW_ALREADY_PATCHED';
    END IF;
    IF cardinality(string_to_array(definition, original)) <> 2 THEN
        RAISE EXCEPTION 'PREFLIGHT_BROWSER_KEY_WINDOW_DEFINITION_DRIFT';
    END IF;
    EXECUTE replace(definition, original, replacement);
END;
$routine$;

NOTIFY pgrst, 'reload schema';

COMMIT;
