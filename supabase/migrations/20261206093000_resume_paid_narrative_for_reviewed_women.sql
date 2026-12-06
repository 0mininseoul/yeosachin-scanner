-- A saved operator review can confirm a woman whose original run left her unresolved.
-- Unresolved accounts never saved a media bundle, so her narrative failed with
-- ANALYSIS_V2_NARRATIVE_FEATURE_MISSING. The worker now fetches her analysed images again,
-- so the operator's one narrative rerun per resumed order also accepts that failure when
-- the order was resumed under its saved review. Every other check stays as it was.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

DO $migration$
DECLARE
    definition text;
    patch record;
BEGIN
    definition := pg_get_functiondef('public.resume_paid_narrative_after_aged_media_v1(uuid,text,text)'::regprocedure);
    FOR patch IN SELECT * FROM (VALUES
        ($old$    media_error constant text := 'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR';$old$,
         $new$    media_error text := 'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR';$new$),
        ($old$    IF resumed.narrative_resumed_at IS NOT NULL THEN RETURN 'already_resumed'; END IF;$old$,
         $new$    IF resumed.narrative_resumed_at IS NOT NULL THEN RETURN 'already_resumed'; END IF;
    -- From here on the narrative failure code is the reviewed woman's missing bundle.
    IF resumed.gender_rule = 'saved_review' AND EXISTS (SELECT FROM public.analysis_requests r
        WHERE r.id = paid.result_request_id AND r.error_message = 'ANALYSIS_V2_NARRATIVE_FEATURE_MISSING') THEN
        media_error := 'ANALYSIS_V2_NARRATIVE_FEATURE_MISSING';
    END IF;$new$)
    ) AS patches(original, replacement) LOOP
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_NARRATIVE_RESUME_ROUTINE_DRIFT';
        END IF;
        definition := replace(definition, patch.original, patch.replacement);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

REVOKE ALL ON FUNCTION public.resume_paid_narrative_after_aged_media_v1(uuid, text, text)
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
