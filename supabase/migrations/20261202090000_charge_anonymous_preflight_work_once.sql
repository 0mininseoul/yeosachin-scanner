ALTER TABLE public.analysis_preflight_failures ADD COLUMN rate_limit_source text
    CHECK (rate_limit_source IS NULL OR (error_code = 'RATE_LIMITED' AND rate_limit_source IN (
        'anonymous_daily_cap', 'anonymous_actor_targets', 'anonymous_repeat_cap', 'signed_in_owner'
    )));

-- Retain the day counter and lock used by older deployments. A separate browser on
-- the same IP is a separate device/target pair, even when both enter the same target.
CREATE FUNCTION public.reserve_anonymous_preflight_work_budget(
    p_ip_hash varchar, p_device_hash varchar, p_target_input_hash varchar,
    p_daily_limit integer, p_preflight_id uuid
) RETURNS TABLE(allowed boolean, reason text, daily_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_now timestamptz;
    v_daily integer;
    v_targets integer;
    v_repeats integer;
BEGIN
    IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$'
       OR p_device_hash IS NULL OR p_device_hash !~ '^[0-9a-f]{64}$'
       OR p_target_input_hash IS NULL OR p_target_input_hash !~ '^[0-9a-f]{64}$'
       OR p_daily_limit IS NULL OR p_daily_limit NOT BETWEEN 1 AND 10000 THEN
        RAISE EXCEPTION 'ANONYMOUS_PREFLIGHT_INVALID_BUDGET_INPUT';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('anonymous-preflight-daily-budget', 0));
    v_now := pg_catalog.clock_timestamp();
    SELECT count(*) INTO v_daily FROM public.analysis_anonymous_preflight_attempts
    WHERE occurred_at >= pg_catalog.date_trunc('day', v_now);
    IF v_daily >= p_daily_limit THEN
        RETURN QUERY SELECT false, 'daily_cap'::text, v_daily;
        RETURN;
    END IF;

    SELECT count(DISTINCT (a.device_hash, a.target_input_hash)),
           count(*) FILTER (WHERE a.device_hash = p_device_hash AND a.target_input_hash = p_target_input_hash)
      INTO v_targets, v_repeats
      FROM public.analysis_anonymous_preflight_attempts a
     WHERE a.occurred_at >= v_now - interval '10 minutes'
       AND (a.ip_hash = p_ip_hash OR a.device_hash = p_device_hash);
    IF v_repeats >= 20 THEN
        RETURN QUERY SELECT false, 'repeat_cap'::text, v_daily;
        RETURN;
    ELSIF v_repeats = 0 AND v_targets >= 5 THEN
        RETURN QUERY SELECT false, 'actor_targets'::text, v_daily;
        RETURN;
    END IF;

    INSERT INTO public.analysis_anonymous_preflight_attempts(ip_hash, device_hash, target_input_hash, preflight_id)
    VALUES (p_ip_hash, p_device_hash, p_target_input_hash, p_preflight_id);
    RETURN QUERY SELECT true, 'accepted'::text, v_daily + 1;
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_anonymous_preflight_work_budget(varchar,varchar,varchar,integer,uuid)
    FROM PUBLIC, anon, authenticated, service_role;

-- The old web release understands only accepted, daily_cap and rate_limited.
CREATE OR REPLACE FUNCTION public.reserve_anonymous_preflight_budget(
    p_ip_hash varchar, p_device_hash varchar, p_target_input_hash varchar, p_daily_limit integer DEFAULT 300
) RETURNS TABLE(allowed boolean, reason text, daily_count integer)
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
    SELECT b.allowed, CASE WHEN b.reason IN ('actor_targets','repeat_cap') THEN 'rate_limited' ELSE b.reason END,
           b.daily_count
    FROM public.reserve_anonymous_preflight_work_budget(p_ip_hash,p_device_hash,p_target_input_hash,p_daily_limit,NULL) b
$$;
REVOKE ALL ON FUNCTION public.reserve_anonymous_preflight_budget(varchar,varchar,varchar,integer)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reserve_anonymous_preflight_budget(varchar,varchar,varchar,integer) TO service_role;

-- The public invoker normally gets this filter from RLS. Keep the same explicit
-- row boundary when the trusted transaction below invokes it as function owner.
DO $migration$
DECLARE
    v_definition text := pg_catalog.pg_get_functiondef(
        'public.create_anonymous_analysis_v2_preflight(text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb)'::regprocedure
    );
    v_anchor text := 'AND preflight.idempotency_key = p_idempotency_key';
BEGIN
    IF pg_catalog.strpos(v_definition, v_anchor) = 0 THEN
        RAISE EXCEPTION 'anonymous create lookup has changed';
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_anchor,
        'AND preflight.provider_selector = ''anonymous_apify'' ' || v_anchor);
END;
$migration$;

CREATE INDEX IF NOT EXISTS analysis_anonymous_attempts_preflight_idx
    ON public.analysis_anonymous_preflight_attempts(preflight_id) WHERE preflight_id IS NOT NULL;

-- The existing create RPC serializes requests with the same idempotency key.
-- Raising on a budget denial rolls back the pending row and any claim rotation.
CREATE FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    p_target_instagram_id text, p_target_input_hash varchar, p_idempotency_key varchar,
    p_claim_token_hash varchar, p_claim_expires_at timestamptz, p_launch_status_snapshot jsonb,
    p_plan_catalog_snapshot jsonb, p_pricing_version varchar, p_pricing_snapshot jsonb,
    p_policy_versions_snapshot jsonb, p_ip_hash varchar, p_device_hash varchar,
    p_daily_limit integer, p_anonymous_principal_hash varchar
) RETURNS TABLE(preflight_id uuid, expires_at timestamptz, created boolean, preflight_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_row record;
    v_budget record;
BEGIN
    IF p_device_hash IS NULL OR p_device_hash !~ '^[0-9a-f]{64}$'
       OR p_anonymous_principal_hash IS NULL OR p_anonymous_principal_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'ANONYMOUS_PREFLIGHT_INVALID_BUDGET_INPUT';
    END IF;
    SELECT * INTO STRICT v_row
    FROM public.create_anonymous_analysis_v2_preflight(
        p_target_instagram_id,p_target_input_hash,p_idempotency_key,p_claim_token_hash,p_claim_expires_at,
        p_launch_status_snapshot,p_plan_catalog_snapshot,p_pricing_version,p_pricing_snapshot,p_policy_versions_snapshot
    );

    IF v_row.created THEN
        SELECT * INTO STRICT v_budget FROM public.reserve_anonymous_preflight_work_budget(
            p_ip_hash,p_device_hash,p_target_input_hash,p_daily_limit,v_row.preflight_id
        );
        IF NOT v_budget.allowed THEN
            RAISE EXCEPTION USING MESSAGE = 'ANONYMOUS_PREFLIGHT_BUDGET_' || pg_catalog.upper(v_budget.reason);
        END IF;
    ELSIF EXISTS (SELECT 1 FROM public.analysis_anonymous_preflight_attempts a
                  WHERE a.preflight_id = v_row.preflight_id AND a.device_hash <> p_device_hash)
       OR EXISTS (SELECT 1 FROM public.landing_leads l
                  WHERE l.source_preflight_id = v_row.preflight_id AND l.input_context = 'target'
                    AND l.anonymous_principal_hash <> p_anonymous_principal_hash) THEN
        RAISE EXCEPTION 'ANONYMOUS_PREFLIGHT_IDEMPOTENCY_CONFLICT';
    END IF;
    RETURN QUERY SELECT v_row.preflight_id, v_row.expires_at, v_row.created, v_row.preflight_status;
END;
$$;
REVOKE ALL ON FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) TO service_role;
