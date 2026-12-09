-- Replace an unbilled timed-out or failed Apify profile run in a candidate profile batch.
--
-- The paid worker keeps one provider run per (request, job, operation key) and re-adopts it on
-- every attempt. A profile run that ended TIMED-OUT or FAILED was never replaced, and the
-- fresh-Apify checkpoint only accepts a succeeded run, so the batch fenced until its attempts
-- ran out (order 6cbe2b79, 2026-12-09).
--
-- The worker now moves such a batch to the next generation key once the earlier run is settled
-- at $0, at most twice per batch. This guard makes the reservation RPC enforce the same rule:
-- for track:profiles:batch:N before its checkpoint exists, a new profile-fallback run is allowed
-- only when every earlier profile-fallback run in the batch is a settled $0 timed_out/failed
-- profile-scraper run with the same identity, there are at most two of them, and the new key is
-- the replacement key derived from the first run's key. Every other reservation is unchanged.
-- Current body copied from production (2026-12-09) with only the guard block added.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE OR REPLACE FUNCTION public.analysis_v2_reserve_provider_run_internal(p_request_id uuid, p_job_key text, p_claim_token uuid, p_operation_key text, p_input_hash text, p_logical_provider text, p_actor_id text, p_credential_slot text, p_max_charge_usd numeric, p_reservation_token uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_now TIMESTAMP WITH TIME ZONE := pg_catalog.clock_timestamp();
    v_preflight_id UUID;
    v_request public.analysis_requests%ROWTYPE;
    v_job public.analysis_pipeline_jobs%ROWTYPE;
    v_existing public.analysis_v2_provider_runs%ROWTYPE;
    v_replacement_base TEXT;
    v_replacement_count INTEGER;
BEGIN
    IF p_request_id IS NULL
       OR p_job_key IS NULL
       OR pg_catalog.char_length(p_job_key) NOT BETWEEN 1 AND 160
       OR p_job_key !~ '^[a-z0-9][a-z0-9:._-]{0,159}$'
       OR p_claim_token IS NULL
       OR p_operation_key IS NULL
       OR NOT public.analysis_v2_valid_provider_operation_key(p_operation_key)
       OR p_input_hash IS NULL
       OR p_input_hash !~ '^[0-9a-f]{64}$'
       OR p_logical_provider IS NULL
       OR p_logical_provider NOT IN ('apify', 'coderx')
       OR p_actor_id IS NULL
       OR pg_catalog.char_length(p_actor_id) NOT BETWEEN 3 AND 200
       OR p_actor_id !~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{2,199}$'
       OR NOT public.analysis_v2_valid_apify_credential_slot(
            p_credential_slot
       )
       OR p_max_charge_usd IS NULL
       OR p_max_charge_usd NOT BETWEEN 0 AND 100000
       OR p_max_charge_usd <> pg_catalog.round(p_max_charge_usd, 12)
       OR p_reservation_token IS NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_INVALID',
            ERRCODE = 'P0001';
    END IF;

    SELECT preflight.id
    INTO v_preflight_id
    FROM public.analysis_preflights AS preflight
    WHERE preflight.consumed_request_id = p_request_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_NOT_FOUND',
            ERRCODE = 'P0001';
    END IF;

    SELECT analysis_request.*
    INTO v_request
    FROM public.analysis_requests AS analysis_request
    WHERE analysis_request.id = p_request_id
      AND analysis_request.pipeline_version = 'v2'
    FOR UPDATE;
    IF NOT FOUND OR v_request.status NOT IN ('pending', 'processing') THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_NOT_ACTIVE',
            ERRCODE = 'P0001';
    END IF;

    SELECT job.*
    INTO v_job
    FROM public.analysis_pipeline_jobs AS job
    WHERE job.request_id = p_request_id
      AND job.job_key = p_job_key
    FOR UPDATE;
    IF NOT FOUND
       OR v_job.status <> 'processing'
       OR v_job.lease_token IS DISTINCT FROM p_claim_token
       OR v_job.lease_expires_at IS NULL
       OR v_job.lease_expires_at <= v_now THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_FENCE_MISMATCH',
            ERRCODE = 'P0001';
    END IF;

    SELECT provider_run.*
    INTO v_existing
    FROM public.analysis_v2_provider_runs AS provider_run
    WHERE provider_run.request_id = p_request_id
      AND provider_run.job_key = p_job_key
      AND provider_run.operation_key = p_operation_key
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing.input_hash IS DISTINCT FROM p_input_hash
           OR v_existing.logical_provider IS DISTINCT FROM p_logical_provider
           OR v_existing.actor_id IS DISTINCT FROM p_actor_id
           OR v_existing.credential_slot IS DISTINCT FROM p_credential_slot
           OR v_existing.max_charge_usd IS DISTINCT FROM p_max_charge_usd THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_IDENTITY_CONFLICT',
                ERRCODE = 'P0001';
        END IF;

        IF v_existing.job_claim_token IS DISTINCT FROM p_claim_token THEN
            UPDATE public.analysis_v2_provider_runs AS provider_run
            SET job_claim_token = p_claim_token,
                updated_at = v_now
            WHERE provider_run.request_id = p_request_id
              AND provider_run.job_key = p_job_key
              AND provider_run.operation_key = p_operation_key
            RETURNING provider_run.* INTO v_existing;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'created', FALSE,
            'run', public.analysis_v2_provider_run_json(v_existing)
        );
    END IF;

    -- A candidate profile batch keeps one Apify run per generation. Before its
    -- checkpoint exists, a new profile-fallback run is allowed only as the next
    -- replacement of earlier runs that all ended timed_out/failed with $0 usage,
    -- at most twice, under the key derived from the first run's key.
    IF p_job_key ~ '^track:profiles:batch:[0-9]+$'
       AND p_operation_key ~ '^profile-fallback:'
       AND NOT EXISTS (
            SELECT FROM public.analysis_v2_profile_fetch_batches AS batch
            WHERE batch.request_id = p_request_id
              AND batch.job_key = p_job_key
       ) THEN
        SELECT pg_catalog.count(*)::INTEGER,
               (pg_catalog.array_agg(prior.operation_key ORDER BY prior.reserved_at, prior.operation_key))[1]
        INTO v_replacement_count, v_replacement_base
        FROM public.analysis_v2_provider_runs AS prior
        WHERE prior.request_id = p_request_id
          AND prior.job_key = p_job_key
          AND prior.operation_key LIKE 'profile-fallback:%';
        IF v_replacement_count > 0 AND (
            v_replacement_count > 2
            OR EXISTS (
                SELECT FROM public.analysis_v2_provider_runs AS prior
                WHERE prior.request_id = p_request_id
                  AND prior.job_key = p_job_key
                  AND prior.operation_key LIKE 'profile-fallback:%'
                  AND NOT (
                      prior.logical_provider = 'apify'
                      AND prior.actor_id = 'apify/instagram-profile-scraper'
                      AND prior.status IN ('timed_out', 'failed')
                      AND prior.run_id IS NOT NULL
                      AND prior.terminalized_at IS NOT NULL
                      AND prior.usage_reconciled_at IS NOT NULL
                      AND prior.actual_usage_usd = 0
                      AND prior.input_hash = p_input_hash
                      AND prior.logical_provider = p_logical_provider
                      AND prior.actor_id = p_actor_id
                      AND prior.credential_slot = p_credential_slot
                      AND prior.max_charge_usd = p_max_charge_usd
                  )
            )
            OR p_operation_key IS DISTINCT FROM (
                SELECT replacement.operation_key
                FROM public.paid_coupon_profile_replay_provider_key(
                    'profile-fallback',
                    ARRAY['profile-fallback-replacement-v1', v_replacement_base, v_replacement_count::TEXT]
                ) AS replacement
            )
        ) THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_PROFILE_REPLACEMENT_RUN_FORBIDDEN',
                ERRCODE = 'P0001';
        END IF;
    END IF;

    INSERT INTO public.analysis_v2_provider_runs (
        request_id,
        job_key,
        operation_key,
        input_hash,
        job_claim_token,
        reservation_token,
        logical_provider,
        actor_id,
        credential_slot,
        max_charge_usd
    ) VALUES (
        p_request_id,
        p_job_key,
        p_operation_key,
        p_input_hash,
        p_claim_token,
        p_reservation_token,
        p_logical_provider,
        p_actor_id,
        p_credential_slot,
        p_max_charge_usd
    )
    RETURNING * INTO v_existing;

    RETURN pg_catalog.jsonb_build_object(
        'created', TRUE,
        'run', public.analysis_v2_provider_run_json(v_existing)
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.analysis_v2_reserve_provider_run_internal(
    uuid, text, uuid, text, text, text, text, text, numeric, uuid
) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
