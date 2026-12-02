BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.list_analysis_v2_dispatchable_jobs(integer)'::regprocedure
    );
    clock_predicate CONSTANT TEXT := '<= pg_catalog.clock_timestamp()';
    body_start CONSTANT TEXT := E'BEGIN\n    IF p_limit IS NULL';
BEGIN
    IF cardinality(string_to_array(definition, body_start)) IS DISTINCT FROM 2
       OR cardinality(string_to_array(definition, clock_predicate)) IS DISTINCT FROM 3 THEN
        RAISE EXCEPTION 'ANALYSIS_V2_RECOVERY_SCAN_ROUTINE_DRIFT';
    END IF;
    -- A fixed upper bound lets the recovery-ready index stop at the due range.
    definition := replace(definition, body_start,
        E'DECLARE\n    v_scan_at CONSTANT TIMESTAMPTZ := pg_catalog.statement_timestamp();\nBEGIN\n    IF p_limit IS NULL');
    EXECUTE replace(definition, clock_predicate, '<= v_scan_at');
END;
$migration$;

COMMIT;
