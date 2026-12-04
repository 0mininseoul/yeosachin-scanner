BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

-- Restrict the Vertex join before aggregation so a single-order lookup uses
-- the request indexes instead of scanning and sorting both complete ledgers.
DO $migration$
DECLARE
    rollups_view CONSTANT regclass := 'public.analysis_v2_cost_rollups'::regclass;
    cte_start CONSTANT text := ', vertex_budget_rollup AS (';
    next_cte CONSTANT text := ', order_rollup AS (';
    old_join CONSTANT text :=
        'LEFT JOIN vertex_budget_rollup vertex_budget ON vertex_budget.request_id_text = request.id::text';
    attempt_join CONSTANT text := 'LEFT JOIN public.analysis_v2_ai_attempts ai_attempt ON ';
    reservation_filter CONSTANT text :=
        E'WHERE reservation.state <> ''cancelled''::text\n          GROUP BY reservation.run_id';
    definition text := pg_get_viewdef(rollups_view, true);
    start_at integer := strpos(definition, cte_start);
    end_at integer := strpos(definition, next_cte);
    vertex_rollup text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = rollups_view AND cardinality(reloptions) > 0) THEN
        RAISE EXCEPTION 'Unexpected analysis_v2_cost_rollups options';
    END IF;

    IF start_at = 0 OR end_at <= start_at + length(cte_start)
       OR cardinality(string_to_array(definition, old_join)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected analysis_v2_cost_rollups definition';
    END IF;

    vertex_rollup := substr(definition, start_at + length(cte_start),
        end_at - start_at - length(cte_start));
    IF cardinality(string_to_array(vertex_rollup, attempt_join)) <> 2
       OR cardinality(string_to_array(vertex_rollup, reservation_filter)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected Vertex cost rollup definition';
    END IF;

    vertex_rollup := replace(vertex_rollup, attempt_join,
        attempt_join || 'ai_attempt.request_id = request.id AND (');
    vertex_rollup := replace(vertex_rollup, reservation_filter,
        E')\n          WHERE reservation.run_id = request.id::text AND ' || substr(reservation_filter, 7));
    definition := left(definition, start_at - 1) || substr(definition, end_at);

    EXECUTE 'CREATE OR REPLACE VIEW public.analysis_v2_cost_rollups AS '
        || replace(definition, old_join,
            'LEFT JOIN LATERAL (' || vertex_rollup || ' vertex_budget ON true');
END;
$migration$;

COMMIT;
