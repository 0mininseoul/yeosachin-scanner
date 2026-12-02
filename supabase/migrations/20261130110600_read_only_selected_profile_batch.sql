BEGIN;

CREATE FUNCTION public.load_analysis_v2_profile_batch_usernames(
    p_request_id UUID,
    p_job_key TEXT,
    p_claim_token UUID,
    p_job_input_hash TEXT
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT COALESCE((
        SELECT pg_catalog.jsonb_agg(mutual.username ORDER BY mutual.detailed_ordinal)
        FROM public.analysis_v2_mutual_rows AS mutual
        WHERE mutual.request_id = request.id
          AND mutual.job_key = 'track:relationships:collect'
          AND mutual.detailed_ordinal > job.batch * 30
          AND mutual.detailed_ordinal <= (job.batch + 1) * 30
          AND NOT mutual.is_private
    ), '[]'::JSONB)
    FROM public.analysis_requests AS request
    JOIN public.analysis_pipeline_jobs AS job ON job.request_id = request.id
    WHERE request.id = p_request_id
      AND request.pipeline_version = 'v2'
      AND request.status IN ('pending', 'processing')
      AND job.job_key = p_job_key
      AND job.kind = 'profile_fetch'
      AND job.track = 'profiles'
      AND job.batch BETWEEN 0 AND 29
      AND job.job_key = 'track:profiles:batch:' || job.batch::TEXT
      AND job.input_hash = p_job_input_hash
      AND job.status = 'processing'
      AND job.lease_token = p_claim_token
      AND job.lease_expires_at > pg_catalog.statement_timestamp();
$$;

REVOKE ALL ON FUNCTION public.load_analysis_v2_profile_batch_usernames(UUID, TEXT, UUID, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_profile_batch_usernames(UUID, TEXT, UUID, TEXT)
    TO service_role;

COMMIT;
