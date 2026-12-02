BEGIN;
SET LOCAL lock_timeout = '5s';

-- Called only by the worker that received created=true, before issuing the
-- external POST. There is no proof of no-call on a replayed starting row.
CREATE FUNCTION public.cancel_unstarted_free_preflight_provider_run_v1(
    p_preflight_id uuid, p_claim_token uuid, p_input_hash text,
    p_credential_slot text, p_max_charge_usd numeric, p_reserved_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s'
AS $$
DECLARE
    parent public.analysis_preflights%ROWTYPE;
    admission public.analysis_provider_admission_leases%ROWTYPE;
BEGIN
    SELECT * INTO parent FROM public.analysis_preflights
    WHERE id = p_preflight_id AND status = 'processing' AND lease_token = p_claim_token
      AND claimed_at <= p_reserved_at AND analysis_entry_channel = 'standard'
      AND beta_entry_provenance IS NULL AND consumed_request_id IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    PERFORM 1 FROM public.analysis_preflight_provider_runs
    WHERE preflight_id = p_preflight_id AND operation_key = 'target-profile-fallback'
      AND logical_provider = 'apify' AND actor_id = 'apify/instagram-profile-scraper'
      AND input_hash = p_input_hash AND credential_slot = p_credential_slot
      AND public.analysis_beta_valid_apify_credential_slot(p_credential_slot)
      AND max_charge_usd = p_max_charge_usd AND p_max_charge_usd IN (0.0026, 0.003)
      AND reserved_at = p_reserved_at AND status = 'starting'
      AND run_id IS NULL AND run_started_at IS NULL AND terminalized_at IS NULL
      AND actual_usage_usd IS NULL AND usage_reconciled_at IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    SELECT * INTO admission FROM public.analysis_provider_admission_leases
    WHERE workload_role = 'preflight' AND logical_provider = 'apify' AND request_id = p_preflight_id
      AND job_key = 'preflight:provider' AND operation_key = 'target-profile-fallback'
    FOR UPDATE;
    IF FOUND THEN
        -- A lost acquire response, adopted lease or older operation cannot be
        -- released by a successor. A fresh lease can be discarded alongside the
        -- slot reservation so the next claim is free to use a different slot.
        IF admission.credential_slot IS DISTINCT FROM p_credential_slot
           OR admission.claim_token IS DISTINCT FROM p_claim_token
           OR admission.job_claim_token IS DISTINCT FROM p_claim_token
           OR admission.state <> 'leased' OR admission.fence <> 1
           OR admission.acquired_at < p_reserved_at THEN
            RETURN false;
        END IF;
        DELETE FROM public.analysis_provider_admission_leases WHERE admission_id = admission.admission_id;
    END IF;
    DELETE FROM public.analysis_preflight_provider_runs
    WHERE preflight_id = p_preflight_id AND operation_key = 'target-profile-fallback';
    -- Admission window counters remain consumed. They describe admission attempts.
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_unstarted_free_preflight_provider_run_v1(uuid,uuid,text,text,numeric,timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_unstarted_free_preflight_provider_run_v1(uuid,uuid,text,text,numeric,timestamptz)
    TO service_role;
COMMIT;
