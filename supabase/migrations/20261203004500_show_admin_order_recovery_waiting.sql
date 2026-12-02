BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the existing admin projection, pagination, and grants. The recovery
-- flow clears the order's result link but keeps the original failed request.
DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.load_admin_orders(timestamptz,uuid,integer)'::regprocedure
    );
    anchor TEXT := $anchor$        'orderStatus', page.status,$anchor$;
    projection TEXT := $projection$        'orderStatus', page.status,
        'recoveryWaiting', CASE WHEN page.status = 'paid' AND page.result_request_id IS NULL THEN EXISTS (
            SELECT 1
            FROM public.earlybird_fulfillments AS fulfillment
            JOIN public.analysis_requests AS original
                ON original.user_id = page.user_id
                AND original.idempotency_key = 'earlybird:' || page.id::TEXT
                AND original.pipeline_version = 'v2'
                AND original.status = 'failed'
            JOIN public.analysis_v2_failure_receipts AS receipt
                ON receipt.request_id = original.id
                AND receipt.error_code = original.error_message
            WHERE fulfillment.order_id = page.id
                AND fulfillment.status IN ('admission_pending', 'retryable_failure')
                AND fulfillment.request_id IS NULL
        ) ELSE FALSE END,$projection$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, ''))
        <> pg_catalog.length(anchor) OR pg_catalog.strpos(definition, '''recoveryWaiting''') > 0 THEN
        RAISE EXCEPTION 'ADMIN_ORDERS_RECOVERY_WAITING_DEFINITION_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(definition, anchor, projection);
END;
$migration$;

COMMIT;
