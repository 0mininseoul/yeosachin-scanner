BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The paid worker records analysis finalization and order completion separately.
-- Use the completion of the linked fulfillment, with a legacy fallback when
-- there is no fulfillment record to provide an order completion time.
DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)'::regprocedure
    );
    anchor TEXT := $anchor$            COALESCE(completion_analysis.completed_at,
                CASE WHEN completion_fulfillment.status = 'completed'
                    AND (completion_request.id IS NULL OR completion_fulfillment.request_id = completion_request.id)
                    THEN completion_fulfillment.completed_at END) AS completed_at,$anchor$;
    completion TEXT := $completion$            CASE
                WHEN completion_fulfillment.status = 'completed'
                    AND (completion_request.id IS NULL OR completion_fulfillment.request_id = completion_request.id)
                    THEN completion_fulfillment.completed_at
                WHEN completion_fulfillment.order_id IS NULL
                    AND orders.status IN ('completed', 'refunded', 'cancelled', 'refund_pending')
                    THEN completion_analysis.completed_at
            END AS completed_at,$completion$;
    return_anchor TEXT := $return$    RETURN pg_catalog.jsonb_build_object('rows', v_rows);$return$;
    versioned_return TEXT := $return$    RETURN pg_catalog.jsonb_build_object('rows', v_rows, 'sortVersion', 2);$return$;
BEGIN
    IF pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, ''))
        <> pg_catalog.length(anchor)
        OR pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, return_anchor, ''))
        <> pg_catalog.length(return_anchor) THEN
        RAISE EXCEPTION 'ADMIN_ORDERS_COMPLETION_SORT_DEFINITION_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(pg_catalog.replace(definition, anchor, completion), return_anchor, versioned_return);
END;
$migration$;

COMMIT;
