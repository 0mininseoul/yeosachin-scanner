-- Ordinary preflight reads the target profile on the paid secondary Apify account
-- when no free account can take the read. On 2026-12-18 every free account was
-- spent, so every ordinary preflight retried capacity for 30 minutes and expired.
--
-- Allow only that ordinary path: an explicit secondary reservation at the $0.0026
-- profile charge, admitted through its own preflight budget. The free-pool
-- allocator still never selects secondary, and betatest preflights stay on their
-- held free slot (the fixed reservation and the admission claim both refuse them).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

INSERT INTO public.analysis_provider_admission_budgets (
    budget_key, workload_role, logical_provider, credential_slot, max_active, rate_limit_per_minute
) VALUES ('preflight:apify:secondary', 'preflight', 'apify', 'secondary', 4, 30)
ON CONFLICT (budget_key) DO NOTHING;

DO $preflight_secondary_admission$
DECLARE
    admission CONSTANT regprocedure :=
        'public.acquire_analysis_provider_admission(text,text,text,text,text,uuid,text,text,uuid,uuid,bigint,uuid,integer)'::regprocedure;
    free_guard CONSTANT text := $old$IF p_workload_role = 'preflight'
       AND (p_logical_provider <> 'apify'
            OR NOT public.analysis_beta_valid_apify_credential_slot(p_credential_slot)) THEN$old$;
    fallback_guard CONSTANT text := $new$IF p_workload_role = 'preflight'
       AND (p_logical_provider <> 'apify'
            OR NOT (public.analysis_beta_valid_apify_credential_slot(p_credential_slot)
                    OR p_credential_slot = 'secondary')) THEN$new$;
    definition text := pg_catalog.pg_get_functiondef(admission);
    free_matches integer := pg_catalog.cardinality(pg_catalog.string_to_array(definition, free_guard)) - 1;
    fallback_matches integer := pg_catalog.cardinality(pg_catalog.string_to_array(definition, fallback_guard)) - 1;
BEGIN
    IF free_matches = 1 AND fallback_matches = 0 THEN
        EXECUTE pg_catalog.replace(definition, free_guard, fallback_guard);
    ELSIF free_matches <> 0 OR fallback_matches <> 1 THEN
        RAISE EXCEPTION 'ANALYSIS_PREFLIGHT_SECONDARY_ADMISSION_GUARD_DRIFT';
    END IF;
END;
$preflight_secondary_admission$;

DO $preflight_secondary_reservation$
DECLARE
    reservation CONSTANT regprocedure :=
        'public.reserve_analysis_preflight_provider_run(uuid,uuid,text,text,numeric)'::regprocedure;
    free_guard CONSTANT text := $old$IF v_slot IS NULL
       OR NOT public.analysis_beta_valid_apify_credential_slot(v_slot) THEN$old$;
    fallback_guard CONSTANT text := $new$IF v_slot IS NULL
       OR NOT (public.analysis_beta_valid_apify_credential_slot(v_slot)
               OR (p_credential_slot = 'secondary' AND p_max_charge_usd = 0.0026)) THEN$new$;
    definition text := pg_catalog.pg_get_functiondef(reservation);
    free_matches integer := pg_catalog.cardinality(pg_catalog.string_to_array(definition, free_guard)) - 1;
    fallback_matches integer := pg_catalog.cardinality(pg_catalog.string_to_array(definition, fallback_guard)) - 1;
BEGIN
    IF free_matches = 1 AND fallback_matches = 0 THEN
        EXECUTE pg_catalog.replace(definition, free_guard, fallback_guard);
    ELSIF free_matches <> 0 OR fallback_matches <> 1 THEN
        RAISE EXCEPTION 'ANALYSIS_PREFLIGHT_SECONDARY_RESERVATION_GUARD_DRIFT';
    END IF;
END;
$preflight_secondary_reservation$;

COMMIT;
