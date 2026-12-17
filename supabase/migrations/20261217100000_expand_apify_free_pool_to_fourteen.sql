BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
SET LOCAL search_path = pg_catalog;

-- Every one of the nine free Apify accounts ran out of monthly credit on
-- 2026-12-17. The owner added five more free accounts, so the free pool grows
-- from nine to fourteen: eleventh, twelfth, thirteenth, fourteenth and
-- fifteenth. secondary stays the only paid account.
--
-- The slot vocabulary lives in the two validators below and as literal lists,
-- orderings and exact counts inside the pool functions. Each pool function is
-- rewritten from its live definition (pg_get_functiondef) by replacing blocks
-- whose number of occurrences is checked first, so a definition that drifted
-- from the one reviewed stops this migration instead of being overwritten.
-- CREATE OR REPLACE keeps each function's owner, ACL and SECURITY DEFINER.
--
-- The retired hold_analysis_beta_apify_preflight_credit_pre_capacity_hardenin
-- still names only six slots and has no caller; it is left as it is.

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

DO $expand_apify_free_pool$
DECLARE
    -- Slot orderings: the new accounts follow tenth.
    v_case_old CONSTANT TEXT := $old$WHEN 'tenth' THEN 9$old$;
    v_case_new CONSTANT TEXT := $new$WHEN 'tenth' THEN 9
            WHEN 'eleventh' THEN 10 WHEN 'twelfth' THEN 11 WHEN 'thirteenth' THEN 12
            WHEN 'fourteenth' THEN 13 WHEN 'fifteenth' THEN 14$new$;
    -- One-column free slot lists.
    v_values_old CONSTANT TEXT := $old$('octonary'::TEXT), ('nonary'::TEXT), ('tenth'::TEXT)$old$;
    v_values_new CONSTANT TEXT := $new$('octonary'::TEXT), ('nonary'::TEXT), ('tenth'::TEXT),
               ('eleventh'::TEXT), ('twelfth'::TEXT), ('thirteenth'::TEXT),
               ('fourteenth'::TEXT), ('fifteenth'::TEXT)$new$;
BEGIN
    -- Validators used by every slot CHECK constraint.
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.analysis_v2_valid_apify_credential_slot(text)',
        ARRAY[$old$'senary', 'septenary', 'octonary', 'nonary', 'tenth'$old$],
        ARRAY[$new$'senary', 'septenary', 'octonary', 'nonary', 'tenth',
            'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth'$new$],
        ARRAY[1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.analysis_beta_valid_apify_credential_slot(text)',
        ARRAY[$old$'septenary', 'octonary', 'nonary', 'tenth'$old$],
        ARRAY[$new$'septenary', 'octonary', 'nonary', 'tenth',
            'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth'$new$],
        ARRAY[1]);

    -- Every free-pool write locks all free snapshot rows and expects all of them.
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.upsert_analysis_beta_apify_credit_snapshots(jsonb)',
        ARRAY['pg_catalog.jsonb_array_length(p_snapshots) <> 9',
              'v_entry_count <> 9', 'v_distinct_slot_count <> 9',
              v_case_old, 'v_lock_count <> 9 THEN'],
        ARRAY['pg_catalog.jsonb_array_length(p_snapshots) <> 14',
              'v_entry_count <> 14', 'v_distinct_slot_count <> 14',
              v_case_new, 'v_lock_count <> 14 THEN'],
        ARRAY[1, 1, 1, 1, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.reserve_analysis_apify_free_provider_slot(uuid,numeric,boolean)',
        ARRAY[v_case_old, 'v_lock_count <> 9 OR'],
        ARRAY[v_case_new, 'v_lock_count <> 14 OR'],
        ARRAY[2, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.guard_analysis_beta_pool_reservation_headroom()',
        ARRAY[v_case_old, 'v_locked <> 9 THEN'],
        ARRAY[v_case_new, 'v_locked <> 14 THEN'],
        ARRAY[1, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.hold_analysis_beta_apify_preflight_credit_unfenced_20260802(uuid,uuid,text,numeric,integer)',
        ARRAY[v_case_old, 'v_lock_count <> 9 THEN'],
        ARRAY[v_case_new, 'v_lock_count <> 14 THEN'],
        ARRAY[2, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.activate_analysis_beta_apify_request_credit_unbound_pre_capacit(uuid,uuid,uuid,text,jsonb,jsonb,integer)',
        ARRAY[v_case_old, 'v_lock_count <> 9 THEN'],
        ARRAY[v_case_new, 'v_lock_count <> 14 THEN'],
        ARRAY[1, 1]);

    -- Read models listing every slot.
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_apify_account_control_state()',
        ARRAY[v_values_old, v_case_old],
        ARRAY[v_values_new, v_case_new],
        ARRAY[1, 1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_beta_apify_pool_observability(integer)',
        ARRAY[v_values_old],
        ARRAY[v_values_new],
        ARRAY[1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_beta_apify_credit_pool(integer)',
        ARRAY[$old$('tenth'::TEXT, 9)$old$],
        ARRAY[$new$('tenth'::TEXT, 9),
               ('eleventh'::TEXT, 10), ('twelfth'::TEXT, 11),
               ('thirteenth'::TEXT, 12), ('fourteenth'::TEXT, 13),
               ('fifteenth'::TEXT, 14)$new$],
        ARRAY[1]);
    PERFORM pg_temp.rewrite_apify_slot_routine(
        'public.load_analysis_apify_account_credit_inventory(integer)',
        ARRAY[$old$('tenth'::TEXT, 'free'::TEXT, 10)$old$],
        ARRAY[$new$('tenth'::TEXT, 'free'::TEXT, 10),
            ('eleventh'::TEXT, 'free'::TEXT, 11),
            ('twelfth'::TEXT, 'free'::TEXT, 12),
            ('thirteenth'::TEXT, 'free'::TEXT, 13),
            ('fourteenth'::TEXT, 'free'::TEXT, 14),
            ('fifteenth'::TEXT, 'free'::TEXT, 15)$new$],
        ARRAY[1]);
END;
$expand_apify_free_pool$;

-- One snapshot row per account, as for the earlier accounts: unhealthy until the
-- preflight worker's next refresh reads the account.
INSERT INTO public.analysis_apify_credit_snapshots (credential_slot, health_state)
VALUES
    ('eleventh', 'unhealthy'),
    ('twelfth', 'unhealthy'),
    ('thirteenth', 'unhealthy'),
    ('fourteenth', 'unhealthy'),
    ('fifteenth', 'unhealthy')
ON CONFLICT (credential_slot) DO NOTHING;

-- Admission budgets matching the existing free accounts (preflight 16 active /
-- 60 a minute; paid 8 / 30 and relationship 4 / 12). Live counters elsewhere are
-- untouched.
INSERT INTO public.analysis_provider_admission_budgets (
    budget_key, workload_role, logical_provider, credential_slot,
    max_active, rate_limit_per_minute
)
SELECT budget.budget_key, budget.workload_role, 'apify', slot.credential_slot,
       budget.max_active, budget.rate_limit_per_minute
FROM (VALUES ('eleventh'), ('twelfth'), ('thirteenth'), ('fourteenth'), ('fifteenth'))
    AS slot(credential_slot)
CROSS JOIN LATERAL (VALUES
    ('preflight:apify:' || slot.credential_slot, 'preflight', 16, 60),
    ('paid:apify:' || slot.credential_slot, 'paid', 8, 30),
    ('paid:apify:' || slot.credential_slot || ':relationship', 'paid', 4, 12)
) AS budget(budget_key, workload_role, max_active, rate_limit_per_minute)
ON CONFLICT (budget_key) DO NOTHING;

DO $verify_apify_free_pool$
DECLARE
    v_slot TEXT;
BEGIN
    FOREACH v_slot IN ARRAY ARRAY['eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth'] LOOP
        IF NOT public.analysis_v2_valid_apify_credential_slot(v_slot)
           OR NOT public.analysis_beta_valid_apify_credential_slot(v_slot)
           OR NOT EXISTS (
               SELECT 1 FROM public.analysis_apify_credit_snapshots AS snapshot
               WHERE snapshot.credential_slot = v_slot
           )
           OR (SELECT pg_catalog.count(*) FROM public.analysis_provider_admission_budgets AS budget
               WHERE budget.credential_slot = v_slot AND budget.logical_provider = 'apify') <> 3 THEN
            RAISE EXCEPTION 'APIFY_FREE_POOL_EXPANSION_INCOMPLETE: %', v_slot;
        END IF;
    END LOOP;
    IF public.analysis_beta_valid_apify_credential_slot('secondary')
       OR (SELECT pg_catalog.count(*) FROM public.analysis_apify_credit_snapshots AS snapshot
           WHERE public.analysis_beta_valid_apify_credential_slot(snapshot.credential_slot)) <> 14
       OR pg_catalog.jsonb_array_length(public.load_analysis_apify_account_credit_inventory(900)) <> 15
       OR pg_catalog.jsonb_array_length(public.load_analysis_apify_account_control_state()) <> 14 THEN
        RAISE EXCEPTION 'APIFY_FREE_POOL_EXPANSION_INCOMPLETE';
    END IF;
END;
$verify_apify_free_pool$;

COMMENT ON TABLE public.analysis_apify_credit_snapshots IS
    'Exact fifteen-slot sanitized Apify balance/cycle snapshots (fourteen free, secondary paid-only); a new account starts as an explicit unhealthy sentinel until refreshed. Manual free-slot controls are a mutable flag on this ledger.';
COMMENT ON FUNCTION public.load_analysis_apify_account_credit_inventory(INTEGER) IS
    'Service-only sanitized all-slot Apify balance/cycle inventory (fourteen free, secondary paid-only); missing or stale values remain explicit.';

COMMIT;
