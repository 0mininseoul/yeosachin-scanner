BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    definition TEXT;
    budget_lock CONSTANT TEXT := $sql$    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('vertex-ai-budget:all-scopes', 0)
    );$sql$;
BEGIN
    definition := pg_catalog.pg_get_functiondef(
        'public.settle_vertex_ai_budget(text,uuid,numeric)'::regprocedure
    );
    IF cardinality(string_to_array(definition, budget_lock)) <> 2 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_SETTLEMENT_LOCK_DRIFT';
    END IF;
    -- Null usage keeps the estimate in the totals. A charge at or below
    -- the estimate cannot increase exposure. The existing row lock still
    -- checks identity and rejects conflicting settlements.
    EXECUTE replace(definition, budget_lock, $sql$    IF p_actual_cost_usd IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.vertex_ai_budget_reservations AS reservation
        WHERE reservation.reservation_key = p_reservation_key
          AND reservation.reservation_id = p_reservation_id
          AND reservation.estimated_cost_usd >= p_actual_cost_usd
    ) THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('vertex-ai-budget:all-scopes', 0)
        );
    END IF;$sql$);

    definition := pg_catalog.pg_get_functiondef(
        'public.cancel_vertex_ai_budget(text,uuid)'::regprocedure
    );
    IF cardinality(string_to_array(definition, budget_lock)) <> 2 THEN
        RAISE EXCEPTION 'VERTEX_AI_BUDGET_CANCELLATION_LOCK_DRIFT';
    END IF;
    -- Cancellation can only release exposure. Serialize by reservation row.
    EXECUTE replace(definition, budget_lock, '');
END;
$migration$;

COMMIT;
