BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
SET LOCAL search_path = pg_catalog;

-- The fifteenth free Apify account never worked after it was added on
-- 2026-12-17 (its token is rejected) and no run, reservation, debit or cost row
-- ever used it. The owner removed it on 2026-12-19, so the free pool shrinks
-- from fourteen to thirteen: primary, tertiary … fourteenth. secondary stays the
-- only paid account.
--
-- This is the reverse of 20261217100000 for one slot. Each function is rewritten
-- from its live definition and a drifted definition stops the migration.
-- CREATE OR REPLACE keeps each function's owner, ACL and SECURITY DEFINER.

DO $fifteenth_unused$
DECLARE
    v_table TEXT[];
    v_used BOOLEAN;
BEGIN
    FOREACH v_table SLICE 1 IN ARRAY ARRAY[
        ['analysis_beta_pool_local_debits', 'credential_slot'],
        ['analysis_beta_pool_reservations', 'credential_slot'],
        ['analysis_beta_pool_reservation_archive', 'credential_slot'],
        ['analysis_provider_cost_ledger', 'credential_slot'],
        ['analysis_provider_runs', 'credential_slot'],
        ['analysis_provider_admission_leases', 'credential_slot'],
        ['analysis_v2_unconfirmed_start_resolutions', 'credential_slot'],
        ['analysis_v2_provider_runs', 'credential_slot'],
        ['analysis_v2_relationship_sides', 'provider_credential_slot'],
        ['analysis_preflight_provider_runs', 'credential_slot'],
        ['analysis_preflight_acquisition_cost_events', 'credential_slot'],
        ['analysis_preflights', 'order_scoped_apify_credential_slot'],
        ['cherry_provider_runs', 'credential_slot'],
        ['earlybird_orders', 'concierge_apify_credential_slot']
    ] LOOP
        EXECUTE pg_catalog.format(
            'SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I = ''fifteenth'')', v_table[1], v_table[2]
        ) INTO v_used;
        IF v_used THEN
            RAISE EXCEPTION 'APIFY_FIFTEENTH_SLOT_IN_USE: %', v_table[1];
        END IF;
    END LOOP;
END;
$fifteenth_unused$;

CREATE FUNCTION pg_temp.rewrite_apify_slot_routine(
    p_routine TEXT, p_old TEXT[], p_new TEXT[], p_count INTEGER[]
)
RETURNS VOID
LANGUAGE plpgsql
AS $rewrite$
DECLARE
    v_definition TEXT := pg_catalog.pg_get_functiondef(p_routine::pg_catalog.regprocedure);
    v_index INTEGER;
BEGIN
    FOR v_index IN 1 .. pg_catalog.array_length(p_old, 1) LOOP
        IF pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, p_old[v_index])) - 1
           <> p_count[v_index] THEN
            RAISE EXCEPTION 'APIFY_FREE_POOL_DEFINITION_DRIFT: % (block %)', p_routine, v_index;
        END IF;
        v_definition := pg_catalog.replace(v_definition, p_old[v_index], p_new[v_index]);
    END LOOP;
    EXECUTE v_definition;
END;
$rewrite$;

DO $shrink_apify_free_pool$
DECLARE
    v_case CONSTANT TEXT := $old$ WHEN 'fifteenth' THEN 14$old$;
    v_values CONSTANT TEXT := $old$, ('fifteenth'::TEXT)$old$;
    v_name CONSTANT TEXT := $old$, 'fifteenth'$old$;
BEGIN
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.upsert_analysis_beta_apify_credit_snapshots(jsonb)',
        ARRAY['pg_catalog.jsonb_array_length(p_snapshots) <> 14',
              'v_entry_count <> 14', 'v_distinct_slot_count <> 14',
              v_case, 'v_lock_count <> 14 THEN'],
        ARRAY['pg_catalog.jsonb_array_length(p_snapshots) <> 13',
              'v_entry_count <> 13', 'v_distinct_slot_count <> 13',
              '', 'v_lock_count <> 13 THEN'],
        ARRAY[1, 1, 1, 1, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.reserve_analysis_apify_free_provider_slot(uuid,numeric,boolean)',
        ARRAY[v_case, 'v_lock_count <> 14 OR'], ARRAY['', 'v_lock_count <> 13 OR'], ARRAY[2, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.guard_analysis_beta_pool_reservation_headroom()',
        ARRAY[v_case, 'v_locked <> 14 THEN'], ARRAY['', 'v_locked <> 13 THEN'], ARRAY[1, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.hold_analysis_beta_apify_preflight_credit_unfenced_20260802(uuid,uuid,text,numeric,integer)',
        ARRAY[v_case, 'v_lock_count <> 14 THEN'], ARRAY['', 'v_lock_count <> 13 THEN'], ARRAY[2, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.activate_analysis_beta_apify_request_credit_unbound_pre_capacit(uuid,uuid,uuid,text,jsonb,jsonb,integer)',
        ARRAY[v_case, 'v_lock_count <> 14 THEN'], ARRAY['', 'v_lock_count <> 13 THEN'], ARRAY[1, 1]);

    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_apify_account_control_state()',
        ARRAY[v_values, v_case], ARRAY['', ''], ARRAY[1, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_beta_apify_pool_observability(integer)',
        ARRAY[v_values], ARRAY[''], ARRAY[1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_beta_apify_credit_pool(integer)',
        ARRAY[$old$,
               ('fifteenth'::TEXT, 14)$old$], ARRAY[''], ARRAY[1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_apify_account_credit_inventory(integer)',
        ARRAY[$old$,
            ('fifteenth'::TEXT, 'free'::TEXT, 15)$old$], ARRAY[''], ARRAY[1]);

    DELETE FROM public.analysis_provider_admission_budgets
    WHERE credential_slot = 'fifteenth' AND logical_provider = 'apify';
    DELETE FROM public.analysis_apify_credit_snapshots WHERE credential_slot = 'fifteenth';

    -- Validators used by every slot CHECK constraint.
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.analysis_v2_valid_apify_credential_slot(text)', ARRAY[v_name], ARRAY[''], ARRAY[1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.analysis_beta_valid_apify_credential_slot(text)', ARRAY[v_name], ARRAY[''], ARRAY[1]);
END;
$shrink_apify_free_pool$;

DO $verify_apify_free_pool$
BEGIN
    IF public.analysis_v2_valid_apify_credential_slot('fifteenth')
       OR public.analysis_beta_valid_apify_credential_slot('fifteenth')
       OR NOT public.analysis_v2_valid_apify_credential_slot('fourteenth')
       OR NOT public.analysis_beta_valid_apify_credential_slot('fourteenth')
       OR NOT public.analysis_v2_valid_apify_credential_slot('secondary')
       OR public.analysis_beta_valid_apify_credential_slot('secondary')
       OR EXISTS (SELECT 1 FROM public.analysis_provider_admission_budgets AS budget
                  WHERE budget.credential_slot = 'fifteenth')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS routine
                  WHERE routine.pronamespace = 'public'::pg_catalog.regnamespace
                    AND routine.prosrc LIKE '%fifteenth%')
       OR (SELECT pg_catalog.count(*) FROM public.analysis_apify_credit_snapshots AS snapshot
           WHERE public.analysis_beta_valid_apify_credential_slot(snapshot.credential_slot)) <> 13
       OR (SELECT pg_catalog.count(*) FROM public.analysis_apify_credit_snapshots) <> 14
       OR pg_catalog.jsonb_array_length(public.load_analysis_apify_account_credit_inventory(900)) <> 14
       OR pg_catalog.jsonb_array_length(public.load_analysis_apify_account_control_state()) <> 13 THEN
        RAISE EXCEPTION 'APIFY_FREE_POOL_REMOVAL_INCOMPLETE';
    END IF;
END;
$verify_apify_free_pool$;

COMMENT ON TABLE public.analysis_apify_credit_snapshots IS
    'Exact fourteen-slot sanitized Apify balance/cycle snapshots (thirteen free, secondary paid-only); a new account starts as an explicit unhealthy sentinel until refreshed. Manual free-slot controls are a mutable flag on this ledger.';
COMMENT ON FUNCTION public.load_analysis_apify_account_credit_inventory(INTEGER) IS
    'Service-only sanitized all-slot Apify balance/cycle inventory (thirteen free, secondary paid-only); missing or stale values remain explicit.';

COMMIT;
