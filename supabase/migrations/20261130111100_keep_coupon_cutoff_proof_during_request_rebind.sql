BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The order detaches its failed request before creating the replacement.
-- Count all existing reservations while that pointer is temporarily NULL.
DO $replay$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.paid_coupon_ai_cutoff_retry_source(uuid,uuid)'::REGPROCEDURE
    );
    old_test CONSTANT TEXT := 'AND unresolved.run_id <> paid_order.result_request_id::TEXT';
    new_test CONSTANT TEXT := 'AND unresolved.run_id IS DISTINCT FROM paid_order.result_request_id::TEXT';
BEGIN
    IF length(definition) - length(replace(definition, old_test, '')) <> length(old_test) THEN
        RAISE EXCEPTION 'PAID_COUPON_CUTOFF_REBIND_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, old_test, new_test);
END;
$replay$;

COMMIT;
