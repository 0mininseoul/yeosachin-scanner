BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep the original ordering and operation keys even if an existing payment later
-- resumes through a replacement analysis request.
ALTER TABLE public.earlybird_orders
    ADD COLUMN followup_output_headroom BOOLEAN NOT NULL DEFAULT false;

CREATE FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(p_request_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT pg_catalog.jsonb_build_object(
        'snapshot', r.policy_versions_snapshot,
        'followupOutputHeadroom', COALESCE(o.followup_output_headroom, false)
    )
    FROM public.analysis_requests r
    LEFT JOIN public.earlybird_fulfillments f ON f.request_id = r.id
    LEFT JOIN public.earlybird_orders o ON o.id = f.order_id
    WHERE r.id = p_request_id AND r.pipeline_version = 'v2'
      AND public.analysis_v2_scheduler_reader_valid_policy_snapshot_v1(r.policy_versions_snapshot);
$$;

REVOKE ALL ON FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(UUID)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(UUID) TO service_role;

COMMIT;
