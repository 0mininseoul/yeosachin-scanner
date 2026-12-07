-- A scheduler operation whose only paid attempts are definite response rejections
-- becomes terminal_unavailable on its next claim instead of waiting six minutes.
-- The recovery deadline exists for a reserved attempt whose response may still
-- arrive. A response_rejected attempt is already terminalized without a result
-- checkpoint, and the scheduler never re-executes an operation with such an
-- attempt, so waiting only delays the same terminal outcome. On 12-07, two
-- profile-ai batches of one paid Standard order idled about five minutes this way.
-- Reserved, success, cutoff and other attempt states keep the existing deadline.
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
           OR NOT EXISTS (
                SELECT 1
                FROM public.analysis_v2_ai_attempts AS attempt
                WHERE attempt.request_id = p_request_id
                  AND attempt.job_key = p_job_key
                  AND attempt.operation_key = p_operation_key
                  AND attempt.status NOT IN ('rate_limited', 'response_rejected')
           ) THEN$new$;
    v_definition TEXT;
    v_occurrences INTEGER;
BEGIN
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
