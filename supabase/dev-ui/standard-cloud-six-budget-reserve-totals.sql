-- Use one read of the eligible ledger rows for the three existing quota checks.
BEGIN;
DO $optimize$
DECLARE
    fn regprocedure := 'dev_cloud_six.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)'::regprocedure;
    definition text := pg_get_functiondef(fn);
    original_body text := (SELECT prosrc FROM pg_proc WHERE oid = fn);
    scope_name text;
    scope_column text;
    scope_value text;
    old_scan text;
    replacement text;
BEGIN
    IF encode(sha256(convert_to(replace(replace(replace(original_body,
        'dev_cloud_six.vertex_ai_budget_reservations', 'public.vertex_ai_budget_reservations'),
        'dev_cloud_six.vertex_ai_budget_denial_detail_v1', 'public.vertex_ai_budget_denial_detail_v1'),
        '''dev-cloud-six:vertex-budget:''||current_setting(''dev_cloud_six.budget_wave'')',
        '''vertex-ai-budget:all-scopes'''), 'UTF8')), 'hex')
        IS DISTINCT FROM '45b55d1b4807f9161997a0deaea0a25b8f8c778202d98fec1980f1f35ab82b1c'
    THEN
        RAISE EXCEPTION 'DEV_CLOUD_SIX_VERTEX_BUDGET_TOTALS_SOURCE_DRIFT';
    END IF;
    definition := replace(definition, '    v_current NUMERIC;', $vars$    v_run_total numeric;
    v_order_total numeric;
    v_day_total numeric;$vars$);
    FOR scope_name, scope_column, scope_value IN VALUES
        ('run', 'run_id', 'v_run_id'),
        ('order', 'order_id', 'v_order_id'),
        ('day', 'day_key', 'v_day_key')
    LOOP
        old_scan := format($scan$    SELECT COALESCE(pg_catalog.sum(
        COALESCE(reservation.actual_cost_usd, reservation.estimated_cost_usd)
    ), 0)
      INTO v_current
      FROM dev_cloud_six.vertex_ai_budget_reservations AS reservation
     WHERE reservation.%I = %s
       AND reservation.state IN ('reserved', 'settled');
$scan$, scope_column, scope_value);
        IF strpos(definition, old_scan) = 0 THEN
            RAISE EXCEPTION 'DEV_CLOUD_SIX_VERTEX_BUDGET_TOTALS_SOURCE_DRIFT';
        END IF;
        replacement := CASE WHEN scope_name = 'run' THEN $combined$    SELECT
        COALESCE(pg_catalog.sum(COALESCE(reservation.actual_cost_usd, reservation.estimated_cost_usd))
            FILTER (WHERE reservation.run_id = v_run_id), 0),
        COALESCE(pg_catalog.sum(COALESCE(reservation.actual_cost_usd, reservation.estimated_cost_usd))
            FILTER (WHERE reservation.order_id = v_order_id), 0),
        COALESCE(pg_catalog.sum(COALESCE(reservation.actual_cost_usd, reservation.estimated_cost_usd))
            FILTER (WHERE reservation.day_key = v_day_key), 0)
      INTO v_run_total, v_order_total, v_day_total
      FROM dev_cloud_six.vertex_ai_budget_reservations AS reservation
     WHERE reservation.state IN ('reserved', 'settled')
       AND (reservation.run_id = v_run_id OR reservation.order_id = v_order_id
           OR reservation.day_key = v_day_key);
$combined$ ELSE '' END;
        definition := replace(definition, old_scan, replacement);
        definition := replace(definition, 'IF v_current + p_estimated_cost_usd > p_' ||
            CASE WHEN scope_name = 'day' THEN 'daily' ELSE 'per_' || scope_name END || '_limit_usd',
            'IF v_' || scope_name || '_total + p_estimated_cost_usd > p_' ||
            CASE WHEN scope_name = 'day' THEN 'daily' ELSE 'per_' || scope_name END || '_limit_usd');
    END LOOP;
    IF strpos(definition, 'v_current') <> 0 THEN
        RAISE EXCEPTION 'DEV_CLOUD_SIX_VERTEX_BUDGET_TOTALS_SOURCE_DRIFT';
    END IF;
    EXECUTE definition;
END;
$optimize$;
COMMIT;
