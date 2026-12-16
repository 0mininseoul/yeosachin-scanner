BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL search_path = pg_catalog;

-- The Pro plan migration (20261215090000) widened the cost snapshot CHECK to 'pro' but left the
-- plan filter of analysis_v2_cost_rollups at basic/standard/plus. Every reader of that view
-- (the snapshot refresh trigger, the order audit bundle cost and its cost source hash) saw no row
-- for a Pro request, so the console showed no stored cost for Pro orders.
-- Add 'pro' to that one filter, patched from the live definition like 20261205053000.
DO $migration$
DECLARE
    rollups_view CONSTANT regclass := 'public.analysis_v2_cost_rollups'::regclass;
    old_filter CONSTANT text :=
        '(request.selected_plan_id_snapshot = ANY (ARRAY[''basic''::text, ''standard''::text, ''plus''::text]))';
    new_filter CONSTANT text :=
        '(request.selected_plan_id_snapshot = ANY (ARRAY[''basic''::text, ''standard''::text, ''plus''::text, ''pro''::text]))';
    definition text := pg_get_viewdef(rollups_view, true);
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = rollups_view AND cardinality(reloptions) > 0) THEN
        RAISE EXCEPTION 'Unexpected analysis_v2_cost_rollups options';
    END IF;
    IF cardinality(string_to_array(definition, old_filter)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected analysis_v2_cost_rollups plan filter';
    END IF;

    EXECUTE 'CREATE OR REPLACE VIEW public.analysis_v2_cost_rollups AS '
        || replace(definition, old_filter, new_filter);
END;
$migration$;

-- Pro requests that already finished never got a cost snapshot, and their audit bundles were
-- assembled with COST_SOURCE_MISSING. Write the snapshot now and re-enqueue the bundle: the cost
-- source hash changed, so the recovery pass appends a new bundle version with the cost (the same
-- path a late provider cost finalization takes; purged evidence is carried forward).
DO $repair$
DECLARE
    v_request_id uuid;
    v_missing integer;
BEGIN
    FOR v_request_id IN
        SELECT request.id
          FROM public.analysis_requests AS request
         WHERE request.pipeline_version = 'v2'
           AND request.selected_plan_id_snapshot = 'pro'
           AND request.plan_access_mode_snapshot IN ('production', 'test_entitlement')
           AND request.status IN ('completed', 'failed')
         ORDER BY request.created_at, request.id
    LOOP
        PERFORM public.analysis_v2_refresh_cost_rollup_snapshot(v_request_id);
        IF EXISTS (
            SELECT 1 FROM public.analysis_order_audit_assembly_queue AS queue
             WHERE queue.request_id = v_request_id
        ) THEN
            PERFORM public.enqueue_analysis_order_audit_bundle(v_request_id);
        END IF;
    END LOOP;

    SELECT count(*)::integer
      INTO v_missing
      FROM public.analysis_requests AS request
     WHERE request.pipeline_version = 'v2'
       AND request.selected_plan_id_snapshot = 'pro'
       AND request.plan_access_mode_snapshot IN ('production', 'test_entitlement')
       AND request.status IN ('completed', 'failed')
       AND NOT EXISTS (
           SELECT 1 FROM public.analysis_v2_cost_rollup_snapshots AS snapshot
            WHERE snapshot.request_id = request.id
       );
    IF v_missing > 0 THEN
        RAISE EXCEPTION 'PRO_COST_ROLLUP_BACKFILL_INCOMPLETE: %', v_missing;
    END IF;
END;
$repair$;

COMMIT;
