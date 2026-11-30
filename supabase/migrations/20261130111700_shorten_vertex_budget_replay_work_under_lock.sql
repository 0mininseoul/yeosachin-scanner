BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the aggregate reservation lock and all three ceilings. The preliminary
-- guard already resolves the recovery source before the lock is taken.
DO $migration$
DECLARE
    signature REGPROCEDURE :=
        'public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)'::regprocedure;
    definition TEXT := pg_catalog.pg_get_functiondef(signature);
    change RECORD;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('    v_denial jsonb;', E'    v_denial jsonb;\n    v_coupon_source UUID;', 1),
        ('        PERFORM public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);',
         '        v_coupon_source := public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);', 1),
        ($old$    IF v_run_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       AND EXISTS ($old$,
         $new$    IF v_coupon_source IS NOT NULL AND EXISTS ($new$, 1),
        ('paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)',
         'paid_order.id, v_coupon_source', 3)
    ) AS changes(old_text, new_text, matches) LOOP
        IF length(definition) - length(replace(definition, change.old_text, ''))
            <> change.matches * length(change.old_text) THEN
            RAISE EXCEPTION 'VERTEX_AI_BUDGET_REPLAY_ROUTINE_DRIFT';
        END IF;
        definition := replace(definition, change.old_text, change.new_text);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

COMMIT;
