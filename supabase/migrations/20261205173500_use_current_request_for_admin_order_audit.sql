BEGIN;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
    definition text := pg_catalog.pg_get_functiondef(
        'public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)'::regprocedure);
    old_selection constant text := $old$AND (p_request_id IS NOT NULL OR NOT page.result_published OR (
              candidate.request_id = page.result_request_id
              AND (candidate.order_id IS NULL OR candidate.order_id = page.id)
          ))$old$;
    new_selection constant text := $new$AND (p_request_id IS NOT NULL OR page.result_request_id IS NULL OR (
              candidate.request_id = page.result_request_id
              AND (candidate.order_id IS NULL OR candidate.order_id = page.id)
          ))$new$;
BEGIN
    -- Audit version numbers only order bundles from the same request.
    IF length(definition)-length(replace(definition,old_selection,''))<>length(old_selection) THEN
        RAISE EXCEPTION 'ADMIN_ORDER_CURRENT_AUDIT_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition,old_selection,new_selection);
END;
$migration$;

COMMIT;
