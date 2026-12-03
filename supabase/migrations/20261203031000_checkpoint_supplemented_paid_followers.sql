BEGIN;

ALTER TABLE public.analysis_v2_relationship_sides
    ADD COLUMN IF NOT EXISTS primary_provider_run_id varchar(128),
    ADD COLUMN IF NOT EXISTS primary_provider_operation_key varchar(128),
    ADD CONSTRAINT analysis_v2_supplemented_followers_proof_check CHECK (
        (primary_provider_run_id IS NULL AND primary_provider_operation_key IS NULL)
        OR (
            side = 'followers'
            AND provider = 'apify'
            AND primary_provider_run_id IS NOT NULL
            AND primary_provider_run_id ~ '^[A-Za-z0-9]{8,64}$'
            AND primary_provider_run_id <> provider_run_id
            AND primary_provider_operation_key IS NOT NULL
            AND primary_provider_operation_key ~ '^relationship-followers:[0-9a-f]{64}$'
            AND primary_provider_operation_key <> provider_operation_key
        )
    );

CREATE FUNCTION public.checkpoint_analysis_v2_supplemented_followers(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text,
    p_side text, p_declared_count integer, p_input_hash text, p_result_hash text,
    p_provider text, p_provider_run_id text, p_provider_operation_key text, p_rows jsonb,
    p_primary_run_id text, p_primary_operation_key text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_result jsonb;
BEGIN
    IF p_side IS DISTINCT FROM 'followers' OR p_provider IS DISTINCT FROM 'apify'
       OR p_primary_operation_key !~ '^relationship-followers:[0-9a-f]{64}$'
       OR p_primary_operation_key IS NOT DISTINCT FROM p_provider_operation_key
       OR p_primary_run_id IS NOT DISTINCT FROM p_provider_run_id
       OR NOT EXISTS (
           SELECT 1
           FROM public.analysis_v2_provider_runs primary_run
           JOIN public.analysis_v2_provider_runs supplement
             ON supplement.request_id = primary_run.request_id
            AND supplement.job_key = primary_run.job_key
           JOIN public.analysis_preflights preflight
             ON preflight.consumed_request_id = primary_run.request_id
           WHERE primary_run.request_id = p_request_id
             AND primary_run.job_key = p_job_key
             AND preflight.access_mode = 'production'
             AND primary_run.operation_key = p_primary_operation_key
             AND primary_run.run_id = p_primary_run_id
             AND primary_run.job_claim_token = p_claim_token
             AND primary_run.logical_provider = 'apify'
             AND primary_run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
             AND primary_run.status = 'succeeded'
             AND primary_run.actual_usage_usd IS NOT NULL
             AND primary_run.usage_reconciled_at IS NOT NULL
             AND supplement.operation_key = p_provider_operation_key
             AND supplement.run_id = p_provider_run_id
             AND supplement.job_claim_token = p_claim_token
             AND supplement.logical_provider = 'apify'
             AND supplement.actor_id = 'nologin/instagram-followers-scraper'
             AND supplement.status = 'succeeded'
             AND supplement.credential_slot = primary_run.credential_slot
             AND supplement.run_started_at BETWEEN primary_run.run_started_at
                 AND primary_run.run_started_at + interval '6 minutes'
       ) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_EVIDENCE_INVALID', ERRCODE = 'P0001';
    END IF;

    v_result := public.checkpoint_analysis_v2_relationship_side(
        p_request_id, p_job_key, p_claim_token, p_job_input_hash, p_side, p_declared_count,
        p_input_hash, p_result_hash, p_provider, p_provider_run_id, p_provider_operation_key, p_rows
    );
    UPDATE public.analysis_v2_relationship_sides
    SET primary_provider_run_id = p_primary_run_id,
        primary_provider_operation_key = p_primary_operation_key
    WHERE request_id = p_request_id AND job_key = p_job_key AND side = p_side
      AND (
          primary_provider_run_id IS NULL
          OR (primary_provider_run_id = p_primary_run_id
              AND primary_provider_operation_key = p_primary_operation_key)
      );
    IF NOT FOUND THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_RELATIONSHIP_SIDE_CONFLICT', ERRCODE = 'P0001';
    END IF;
    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.checkpoint_analysis_v2_supplemented_followers(
    uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb,text,text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.checkpoint_analysis_v2_supplemented_followers(
    uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb,text,text
) TO service_role;

COMMIT;
