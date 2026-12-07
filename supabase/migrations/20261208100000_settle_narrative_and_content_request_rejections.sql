BEGIN;
SET LOCAL lock_timeout = '5s';

-- A usage-less request rejection settles one candidate or batch instead of failing the order.
-- Two widenings of the confirmed-rejection branch, both additive:
--   * highRiskNarrative joins privateAccountName and partnerSafety: its row is the v2.11
--     template copy built from verified inputs, saved as safe_fallback.
--   * REQUEST_HTTP_4XX_CONTENT joins REQUEST_HTTP_403: a 400/422 whose provider body names a
--     content or safety reason. Any other 4xx keeps no finish reason and stays loud.
-- A worker that never records either keeps exactly its current behavior.
DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.analysis_v2_ai_fallback_evidence_matches(uuid,text,text,text)'::regprocedure
    );
    stage_anchor TEXT := $anchor$p_stage IN ('privateAccountName', 'partnerSafety')$anchor$;
    stage_replacement TEXT := $replacement$p_stage IN ('privateAccountName', 'partnerSafety', 'highRiskNarrative')$replacement$;
    reason_anchor TEXT := $anchor$AND rejected_attempt.finish_reason = 'REQUEST_HTTP_403'$anchor$;
    reason_replacement TEXT := $replacement$AND rejected_attempt.finish_reason IN ('REQUEST_HTTP_403', 'REQUEST_HTTP_4XX_CONTENT')$replacement$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, stage_anchor, ''))
        <> pg_catalog.length(stage_anchor)
       OR pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, reason_anchor, ''))
        <> pg_catalog.length(reason_anchor) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_REQUEST_REJECTION_SETTLEMENT_DEFINITION_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(
        pg_catalog.replace(definition, stage_anchor, stage_replacement),
        reason_anchor,
        reason_replacement
    );
END;
$migration$;

COMMENT ON FUNCTION public.analysis_v2_ai_fallback_evidence_matches(UUID, TEXT, TEXT, TEXT)
    IS 'Checks exact durable evidence for response rejection, exhausted rate limits, or a confirmed request rejection (403 or a content 4xx) for private names, partner safety, and high-risk narratives.';

COMMIT;
