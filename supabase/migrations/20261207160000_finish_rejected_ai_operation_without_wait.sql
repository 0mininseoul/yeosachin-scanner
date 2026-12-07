-- A scheduler operation whose only paid attempts are definite response rejections
-- becomes terminal_unavailable on its next claim instead of waiting six minutes.
-- The recovery deadline exists for a reserved attempt whose response may still
-- arrive. A response_rejected attempt is already terminalized without a result
-- checkpoint, and the scheduler never re-executes an operation with such an
-- attempt, so waiting only delays the same terminal outcome. On 12-07, two
-- profile-ai batches of one paid Standard order idled about five minutes this way.
-- The rule needs at least one response_rejected attempt and no attempt other than
-- rate_limited or response_rejected, decided in one statement, so an operation whose
-- in-flight attempt just became rate_limited is still re-executed. Attempt 1 of a
-- resumed paid order (resumed_forbidden_ai_attempt_v1) is ignored, as it already is
-- for v_has_unsafe_attempt. Only a later delivery ends it at once: every counted
-- attempt must carry another job lease token. Each delivery claims the job with a
-- fresh token and an earlier delivery can no longer commit, while the delivery that
-- recorded the rejection may still save a repaired result (v2.11 overview repair),
-- so a claim under that same token keeps the deadline. Reserved, success, ambiguous,
-- rejected and cutoff attempts keep the existing deadline.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '3s';

DO $migration$
DECLARE
    v_target CONSTANT REGPROCEDURE :=
        'public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)'::REGPROCEDURE;
    v_old CONSTANT TEXT := $old$    IF v_has_unsafe_attempt THEN
        IF v_operation.recovery_deadline_at <= v_now THEN$old$;
    v_new CONSTANT TEXT := $new$    IF v_has_unsafe_attempt THEN
        IF v_operation.recovery_deadline_at <= v_now
           OR (
                SELECT COALESCE(
                    pg_catalog.bool_or(attempt.status = 'response_rejected')
                    AND pg_catalog.bool_and(attempt.status IN ('rate_limited', 'response_rejected'))
                    AND pg_catalog.bool_and(attempt.job_claim_token IS DISTINCT FROM p_job_claim_token),
                    FALSE
                )
                FROM public.analysis_v2_ai_attempts AS attempt
                WHERE attempt.request_id = p_request_id
                  AND attempt.job_key = p_job_key
                  AND attempt.operation_key = p_operation_key
                  AND NOT (attempt.attempt = 1
                      AND public.resumed_forbidden_ai_attempt_v1(p_request_id, p_operation_key))
           ) THEN$new$;
    v_definition TEXT;
    v_occurrences INTEGER;
BEGIN
    -- Added by 20261206070000; the patched body calls it on every rejected claim.
    IF pg_catalog.to_regprocedure('public.resumed_forbidden_ai_attempt_v1(uuid,text)') IS NULL THEN
        RAISE EXCEPTION USING MESSAGE = 'REJECTED_AI_OPERATION_TERMINAL_RESUME_HELPER_MISSING';
    END IF;
    v_definition := pg_catalog.pg_get_functiondef(v_target);
    IF pg_catalog.strpos(v_definition, 'response_rejected') > 0 THEN
        RAISE EXCEPTION USING MESSAGE = 'REJECTED_AI_OPERATION_TERMINAL_ALREADY_PATCHED';
    END IF;
    v_occurrences := (
        pg_catalog.length(v_definition)
        - pg_catalog.length(pg_catalog.replace(v_definition, v_old, ''))
    ) / pg_catalog.length(v_old);
    IF v_occurrences <> 1 THEN
        RAISE EXCEPTION USING
            MESSAGE = 'REJECTED_AI_OPERATION_TERMINAL_ANCHOR_MISMATCH',
            DETAIL = 'found ' || v_occurrences::TEXT;
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_old, v_new);
END;
$migration$;

COMMIT;
