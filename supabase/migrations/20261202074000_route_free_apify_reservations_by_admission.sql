BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

-- New ordinary/B-lite profile runs rotate eligible accounts. Fresh admissions
-- on the paid worker retain credit best-fit; existing run rows bypass selection.
CREATE OR REPLACE FUNCTION public.reserve_analysis_apify_free_provider_slot(
    p_preflight_id uuid, p_max_charge_usd numeric, p_rotate_preflight boolean
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_preflight public.analysis_preflights%ROWTYPE;
    v_snapshot public.analysis_apify_credit_snapshots%ROWTYPE;
    v_slot TEXT;
    v_capacity NUMERIC;
    v_now TIMESTAMP WITH TIME ZONE;
    v_lock_count INTEGER := 0;
BEGIN
    IF p_preflight_id IS NULL
       OR p_rotate_preflight IS NULL
       OR (p_max_charge_usd IS NULL OR p_max_charge_usd NOT IN (0.0026, 0.003)) THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE', ERRCODE = 'P0001';
    END IF;
    SELECT preflight.* INTO v_preflight
    FROM public.analysis_preflights AS preflight
    WHERE preflight.id = p_preflight_id
    FOR UPDATE;
    IF NOT FOUND
       OR v_preflight.beta_entry_provenance IS NOT NULL
       OR v_preflight.analysis_entry_channel = 'betatest' THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE', ERRCODE = 'P0001';
    END IF;

    PERFORM public.analysis_beta_pool_lock();
    FOR v_snapshot IN
        SELECT snapshot.*
        FROM public.analysis_apify_credit_snapshots AS snapshot
        WHERE public.analysis_beta_valid_apify_credential_slot(snapshot.credential_slot)
        ORDER BY CASE snapshot.credential_slot
            WHEN 'primary' THEN 1 WHEN 'tertiary' THEN 2
            WHEN 'quaternary' THEN 3 WHEN 'quinary' THEN 4
            WHEN 'senary' THEN 5 WHEN 'septenary' THEN 6
            WHEN 'octonary' THEN 7 WHEN 'nonary' THEN 8 WHEN 'tenth' THEN 9
        END
        FOR UPDATE
    LOOP
        v_lock_count := v_lock_count + 1;
    END LOOP;

    -- The subsequent acquire RPC owns the lease. Skip budgets that would already
    -- reject this new operation, including expired leases awaiting reconciliation.
    v_now := pg_catalog.clock_timestamp();
    WITH active_leases AS (
        SELECT lease.credential_slot, pg_catalog.count(*) AS active_count
        FROM public.analysis_provider_admission_leases AS lease
        WHERE p_rotate_preflight AND lease.workload_role = 'preflight'
          AND lease.logical_provider = 'apify'
          AND lease.state IN ('leased', 'recovery_required')
        GROUP BY GROUPING SETS ((lease.credential_slot), ())
    ), available_budgets AS (
        SELECT budget.credential_slot, COALESCE(usage.active_count, 0)::numeric / budget.max_active AS utilization
        FROM public.analysis_provider_admission_budgets AS budget
        LEFT JOIN active_leases AS usage
          ON usage.credential_slot IS NOT DISTINCT FROM budget.credential_slot
        WHERE p_rotate_preflight AND budget.workload_role = 'preflight'
          AND budget.logical_provider = 'apify'
          AND budget.budget_key = 'preflight:apify:' || COALESCE(budget.credential_slot, 'global')
          AND COALESCE(usage.active_count, 0) < budget.max_active
          AND (budget.window_count < budget.rate_limit_per_minute
               OR budget.window_started_at + INTERVAL '1 minute' <= v_now)
    )
    SELECT candidate.credential_slot, candidate.effective_capacity_usd
    INTO v_slot, v_capacity
    FROM (
        SELECT capacity.credential_slot,
               capacity.effective_capacity_usd
                 - COALESCE(provider_reservation.reserved_usd, 0::NUMERIC)
                   AS effective_capacity_usd,
               provider_reservation.last_initial_reservation_at,
               slot_budget.utilization
        FROM public.analysis_beta_pool_effective_capacity_snapshot() AS capacity
        JOIN public.analysis_apify_credit_snapshots AS snapshot
          ON snapshot.credential_slot = capacity.credential_slot
        LEFT JOIN available_budgets AS slot_budget
          ON slot_budget.credential_slot = capacity.credential_slot
        LEFT JOIN LATERAL (
            SELECT pg_catalog.sum(CASE
                WHEN provider_run.status IN ('starting', 'running')
                    THEN provider_run.max_charge_usd
                WHEN provider_run.status IN ('succeeded', 'failed', 'aborted', 'timed_out')
                     AND (
                         provider_run.usage_reconciled_at IS NULL
                         OR snapshot.observed_at < provider_run.usage_reconciled_at
                     )
                    THEN COALESCE(provider_run.actual_usage_usd, provider_run.max_charge_usd)
                ELSE 0::NUMERIC
            END) AS reserved_usd,
            pg_catalog.max(provider_run.reserved_at) FILTER (
                WHERE provider_run.operation_key = 'target-profile-fallback'
            ) AS last_initial_reservation_at
            FROM public.analysis_preflight_provider_runs AS provider_run
            JOIN public.analysis_preflights AS owner_preflight
              ON owner_preflight.id = provider_run.preflight_id
            WHERE provider_run.credential_slot = capacity.credential_slot
              AND owner_preflight.beta_entry_provenance IS NULL
              AND owner_preflight.analysis_entry_channel IS DISTINCT FROM 'betatest'
        ) AS provider_reservation ON TRUE
        WHERE (NOT p_rotate_preflight OR (
                slot_budget.credential_slot IS NOT NULL
                AND EXISTS (SELECT 1 FROM available_budgets WHERE credential_slot IS NULL)
              ))
          AND snapshot.health_state = 'healthy'
          AND snapshot.monthly_limit_usd IS NOT NULL
          AND snapshot.monthly_usage_usd IS NOT NULL
          AND snapshot.billing_cycle_start_at IS NOT NULL
          AND snapshot.billing_cycle_end_at IS NOT NULL
          AND snapshot.observed_at IS NOT NULL
          AND snapshot.billing_cycle_start_at <= v_now
          AND snapshot.billing_cycle_end_at > v_now
          AND snapshot.observed_at >= v_now - INTERVAL '5 minutes'
          AND snapshot.observed_at <= v_now + INTERVAL '1 minute'
          AND snapshot.manually_excluded IS NOT TRUE
          AND capacity.effective_capacity_usd
                - COALESCE(provider_reservation.reserved_usd, 0::NUMERIC)
                >= p_max_charge_usd
    ) AS candidate
    -- The caller inserts the run (and its reservation timestamp) before releasing
    -- the pool transaction lock. A retry of that run bypasses this choice.
    ORDER BY CASE WHEN p_rotate_preflight THEN candidate.last_initial_reservation_at END NULLS FIRST,
        candidate.utilization NULLS LAST,
        candidate.effective_capacity_usd - p_max_charge_usd,
        CASE candidate.credential_slot
            WHEN 'primary' THEN 1 WHEN 'tertiary' THEN 2
            WHEN 'quaternary' THEN 3 WHEN 'quinary' THEN 4
            WHEN 'senary' THEN 5 WHEN 'septenary' THEN 6
            WHEN 'octonary' THEN 7 WHEN 'nonary' THEN 8 WHEN 'tenth' THEN 9
        END
    LIMIT 1;

    IF v_lock_count <> 9 OR v_slot IS NULL OR v_capacity < p_max_charge_usd THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_APIFY_FREE_POOL_CAPACITY_UNAVAILABLE', ERRCODE = 'P0001';
    END IF;
    RETURN v_slot;
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_analysis_apify_free_provider_slot(uuid,numeric,boolean)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reserve_analysis_apify_free_provider_slot(
    p_preflight_id uuid, p_max_charge_usd numeric
) RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
    SELECT public.reserve_analysis_apify_free_provider_slot(p_preflight_id, p_max_charge_usd, true)
$$;
REVOKE ALL ON FUNCTION public.reserve_analysis_apify_free_provider_slot(uuid,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

-- Preserve the installed paid secondary and replay guards. Only NULL-slot
-- requests with no existing provider-run row reach this allocator call.
DO $patch$
DECLARE
    fn constant regprocedure :=
        'public.reserve_analysis_v2_fresh_admission_provider_run(uuid,integer,uuid,text,text,numeric)'::regprocedure;
    definition text := pg_catalog.pg_get_functiondef(fn);
    old_call constant text := $old$public.reserve_analysis_apify_free_provider_slot(
                p_preflight_id, p_max_charge_usd
            )$old$;
    new_call constant text := $new$public.reserve_analysis_apify_free_provider_slot(
                p_preflight_id, p_max_charge_usd, false
            )$new$;
BEGIN
    IF pg_catalog.cardinality(pg_catalog.string_to_array(definition, old_call)) = 2
       AND pg_catalog.strpos(definition, new_call) = 0 THEN
        EXECUTE pg_catalog.replace(definition, old_call, new_call);
    ELSIF pg_catalog.strpos(definition, old_call) > 0
       OR pg_catalog.cardinality(pg_catalog.string_to_array(definition, new_call)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected fresh admission allocator call';
    END IF;
END;
$patch$;

COMMIT;
