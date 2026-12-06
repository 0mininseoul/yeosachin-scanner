-- Rule v2 display, follow-up to 20261206120000. A purged order reopened through the Apify re-import
-- (20261206100000, paid_purged_apify_reimport_reopened_v1) runs its gate under rule v2
-- (load_analysis_v2_ai_runtime_policy_v1 emits paidGenderRuleV2 for it), but the display helper only
-- looked at paid_gender_rule_v2 and v2 resumes, so those orders kept "male, medium" accounts in
-- "기타". The helper now uses the same three conditions as the runtime policy loader.
-- Nothing else changes; finalized orders keep their saved counts (no backfill).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

DO $migration$
DECLARE
    definition text;
    before_text constant text := $old$          AND (request.paid_gender_rule_v2 OR EXISTS ($old$;
    after_text constant text := $new$          AND (request.paid_gender_rule_v2
              OR public.paid_purged_apify_reimport_reopened_v1(request.id) OR EXISTS ($new$;
BEGIN
    definition := pg_catalog.pg_get_functiondef(
        'public.analysis_v2_paid_gender_rule_v2_triage_male(uuid)'::regprocedure);
    IF cardinality(string_to_array(definition, before_text)) <> 2 THEN
        RAISE EXCEPTION 'PAID_GENDER_RULE_V2_DISPLAY_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, before_text, after_text);
END;
$migration$;

COMMIT;
