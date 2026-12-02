BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

DO $hold_until_publication$
DECLARE
    old_test constant text := 'r.status IN (''pending'', ''processing'')';
    new_test constant text := $predicate$r.status IN ('pending', 'processing')
        OR (f.capacity_acquired_at IS NOT NULL
            AND o.status = 'analysis_in_progress' AND r.status = 'completed')$predicate$;
    definition text := pg_get_functiondef('public.paid_analysis_capacity_available_v1(integer)'::regprocedure);
BEGIN
    IF length(definition) - length(replace(definition, old_test, '')) <> length(old_test) THEN
        RAISE EXCEPTION 'PAID_CAPACITY_PUBLICATION_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, old_test, new_test);
END;
$hold_until_publication$;

COMMIT;
