BEGIN;
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.analysis_v2_ai_fallback_evidence_matches(uuid,text,text,text)'::regprocedure
    );
    anchor TEXT := $anchor$AND rejected_attempt.status = 'response_rejected'$anchor$;
    replacement TEXT := $replacement$AND (
              rejected_attempt.status = 'response_rejected'
              OR (
                  p_stage IN ('privateAccountName', 'partnerSafety')
                  AND rejected_attempt.status = 'rejected'
                  AND rejected_attempt.terminalized_at IS NOT NULL
                  AND rejected_attempt.usage_metadata_status = 'missing'
                  AND rejected_attempt.finish_reason = 'REQUEST_HTTP_403'
              )
          )$replacement$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, ''))
        <> pg_catalog.length(anchor) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_REQUEST_REJECTION_FALLBACK_DEFINITION_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(definition, anchor, replacement);
END;
$migration$;

COMMENT ON FUNCTION public.analysis_v2_ai_fallback_evidence_matches(UUID, TEXT, TEXT, TEXT)
    IS 'Checks exact durable evidence for response rejection, exhausted rate limits, or a confirmed request rejection for private names and partner safety.';

COMMIT;
