-- Anonymous attempts already outlive the preflight row. Keep signed-in usage
-- separately so scrubbing or reopening a preflight cannot refund today's count.
ALTER TABLE public.analysis_preflight_failures
    DROP CONSTRAINT analysis_preflight_failures_check,
    ADD CONSTRAINT analysis_preflight_failures_check
    CHECK (rate_limit_source IS NULL OR (error_code = 'RATE_LIMITED' AND rate_limit_source IN (
        'anonymous_daily_cap','anonymous_actor_targets','anonymous_repeat_cap','signed_in_owner','free_daily_cap'
    ))) NOT VALID;

CREATE TABLE public.analysis_preflight_signed_daily_attempts (
    preflight_id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    device_hash varchar(64) CHECK (device_hash ~ '^[0-9a-f]{64}$'),
    quota_day date NOT NULL
);

ALTER TABLE public.analysis_preflight_signed_daily_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.analysis_preflight_signed_daily_attempts FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX analysis_preflight_signed_daily_owner_idx
    ON public.analysis_preflight_signed_daily_attempts(user_id, quota_day);
CREATE INDEX analysis_preflight_signed_daily_device_idx
    ON public.analysis_preflight_signed_daily_attempts(device_hash, quota_day);
CREATE INDEX analysis_preflight_signed_daily_day_idx
    ON public.analysis_preflight_signed_daily_attempts(quota_day);

-- Backfill retained admissions with a target capture claimed by the same
-- account. Ordinary signed-in web admissions create this evidence. A paid
-- rebind does not, and a claimed anonymous preflight keeps its original selector.
INSERT INTO public.analysis_preflight_signed_daily_attempts(preflight_id,user_id,quota_day)
SELECT p.id,p.user_id,(p.created_at AT TIME ZONE 'Asia/Seoul')::date
FROM public.analysis_preflights p
WHERE p.provider_selector = 'selfhosted_auth'
  AND p.access_mode = 'production'
  AND p.analysis_entry_channel = 'standard'
  AND p.created_at >= (pg_catalog.date_trunc('day',pg_catalog.clock_timestamp() AT TIME ZONE 'Asia/Seoul')
                        AT TIME ZONE 'Asia/Seoul')
  AND EXISTS (
      SELECT 1 FROM public.landing_leads l
      WHERE l.source_preflight_id = p.id AND l.input_context = 'target' AND l.auth_user_id = p.user_id
  );

CREATE FUNCTION public.check_free_preflight_daily_quota(
    p_device_hash varchar,
    p_user_id uuid,
    p_current_preflight_id uuid
) RETURNS date
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_day date;
    v_admitted_at timestamptz;
    v_start timestamptz;
    v_browser_usage bigint;
    v_owner_usage bigint;
BEGIN
    IF (p_device_hash IS NULL AND p_user_id IS NULL)
       OR (p_device_hash IS NOT NULL AND p_device_hash !~ '^[0-9a-f]{64}$') THEN
        RAISE EXCEPTION 'PREFLIGHT_FREE_DAILY_INVALID_DEVICE';
    END IF;

    -- The final metering check is shared across browser and owner scopes. The
    -- underlying create transactions get their own locks before this short
    -- critical section, and neither starts provider work inside it.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('free-preflight-daily-accounting', 0)
    );
    IF p_user_id IS NULL AND p_current_preflight_id IS NOT NULL THEN
        -- The anonymous reservation already recorded its admission time. Use that
        -- timestamp for the quota too, including when lock contention spans midnight.
        SELECT a.occurred_at INTO STRICT v_admitted_at
        FROM public.analysis_anonymous_preflight_attempts a
        WHERE a.preflight_id = p_current_preflight_id;
    ELSE
        v_admitted_at := pg_catalog.clock_timestamp();
    END IF;
    v_day := (v_admitted_at AT TIME ZONE 'Asia/Seoul')::date;
    v_start := v_day::timestamp AT TIME ZONE 'Asia/Seoul';

    SELECT
        (SELECT count(*) FROM public.analysis_anonymous_preflight_attempts a
         WHERE a.device_hash = p_device_hash AND a.occurred_at >= v_start
           AND a.occurred_at < v_start + INTERVAL '24 hours'
           AND (p_current_preflight_id IS NULL OR a.preflight_id IS DISTINCT FROM p_current_preflight_id))
        + (SELECT count(*) FROM public.analysis_preflight_signed_daily_attempts s
           WHERE s.device_hash = p_device_hash AND s.quota_day = v_day)
      INTO v_browser_usage;

    -- Signed admissions bind the browser to the account for this Seoul day.
    -- Check those same account totals on anonymous admissions from a linked
    -- browser so that simultaneous requests or logging out cannot reset them.
    SELECT coalesce(max(
        (SELECT count(*) FROM public.analysis_preflight_signed_daily_attempts s
         WHERE s.user_id = owners.user_id AND s.quota_day = v_day)
        + (SELECT count(*) FROM public.analysis_anonymous_preflight_attempts a
           WHERE a.occurred_at >= v_start AND a.occurred_at < v_start + INTERVAL '24 hours'
             AND (p_current_preflight_id IS NULL OR a.preflight_id IS DISTINCT FROM p_current_preflight_id)
             AND (a.device_hash = p_device_hash OR a.device_hash IN (
                 SELECT seen.device_hash FROM public.analysis_preflight_signed_daily_attempts seen
                 WHERE seen.user_id = owners.user_id AND seen.quota_day = v_day AND seen.device_hash IS NOT NULL
             )))
    ),0)
      INTO v_owner_usage
      FROM (
          SELECT p_user_id AS user_id WHERE p_user_id IS NOT NULL
          UNION
          SELECT linked.user_id FROM public.analysis_preflight_signed_daily_attempts linked
          WHERE p_user_id IS NULL AND linked.device_hash = p_device_hash AND linked.quota_day = v_day
      ) owners;

    IF greatest(v_browser_usage,v_owner_usage) >= 10 THEN
        RAISE EXCEPTION 'PREFLIGHT_FREE_DAILY_CAP';
    END IF;

    -- Retain yesterday for requests that recorded their admission just before
    -- midnight and are still waiting for the accounting lock.
    DELETE FROM public.analysis_preflight_signed_daily_attempts a WHERE a.preflight_id IN (
        SELECT stale.preflight_id FROM public.analysis_preflight_signed_daily_attempts stale
        WHERE stale.quota_day < v_day - 1
        ORDER BY stale.quota_day,stale.preflight_id
        LIMIT 250 FOR UPDATE SKIP LOCKED
    );

    RETURN v_day;
END;
$$;

REVOKE ALL ON FUNCTION public.check_free_preflight_daily_quota(varchar,uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) RENAME TO create_unmetered_anonymous_preflight_20261205;
REVOKE ALL ON FUNCTION public.create_unmetered_anonymous_preflight_20261205(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.create_daily_budgeted_anonymous_analysis_v2_preflight(
    p_target_instagram_id text, p_target_input_hash varchar, p_idempotency_key varchar,
    p_claim_token_hash varchar, p_claim_expires_at timestamptz, p_launch_status_snapshot jsonb,
    p_plan_catalog_snapshot jsonb, p_pricing_version varchar, p_pricing_snapshot jsonb,
    p_policy_versions_snapshot jsonb, p_ip_hash varchar, p_device_hash varchar,
    p_daily_limit integer, p_anonymous_principal_hash varchar
) RETURNS TABLE(preflight_id uuid, expires_at timestamptz, created boolean, preflight_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_row record;
BEGIN
    BEGIN
        SELECT * INTO STRICT v_row FROM public.create_unmetered_anonymous_preflight_20261205(
            p_target_instagram_id,p_target_input_hash,p_idempotency_key,p_claim_token_hash,p_claim_expires_at,
            p_launch_status_snapshot,p_plan_catalog_snapshot,p_pricing_version,p_pricing_snapshot,
            p_policy_versions_snapshot,p_ip_hash,p_device_hash,p_daily_limit,p_anonymous_principal_hash
        );
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM IN (
            'ANONYMOUS_PREFLIGHT_BUDGET_DAILY_CAP', 'ANONYMOUS_PREFLIGHT_BUDGET_ACTOR_TARGETS',
            'ANONYMOUS_PREFLIGHT_BUDGET_REPEAT_CAP'
        ) THEN
            PERFORM public.check_free_preflight_daily_quota(p_device_hash,NULL,NULL);
        END IF;
        RAISE;
    END;
    IF v_row.created THEN
        PERFORM public.check_free_preflight_daily_quota(p_device_hash,NULL,v_row.preflight_id);
    END IF;
    RETURN QUERY SELECT v_row.preflight_id,v_row.expires_at,v_row.created,v_row.preflight_status;
END;
$$;

REVOKE ALL ON FUNCTION public.create_daily_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_daily_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) TO service_role;

CREATE FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    p_target_instagram_id text, p_target_input_hash varchar, p_idempotency_key varchar,
    p_claim_token_hash varchar, p_claim_expires_at timestamptz, p_launch_status_snapshot jsonb,
    p_plan_catalog_snapshot jsonb, p_pricing_version varchar, p_pricing_snapshot jsonb,
    p_policy_versions_snapshot jsonb, p_ip_hash varchar, p_device_hash varchar,
    p_daily_limit integer, p_anonymous_principal_hash varchar
) RETURNS TABLE(preflight_id uuid, expires_at timestamptz, created boolean, preflight_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN QUERY SELECT * FROM public.create_daily_budgeted_anonymous_analysis_v2_preflight(
        p_target_instagram_id,p_target_input_hash,p_idempotency_key,p_claim_token_hash,p_claim_expires_at,
        p_launch_status_snapshot,p_plan_catalog_snapshot,p_pricing_version,p_pricing_snapshot,
        p_policy_versions_snapshot,p_ip_hash,p_device_hash,p_daily_limit,p_anonymous_principal_hash
    );
EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'PREFLIGHT_FREE_DAILY_CAP' THEN
        RAISE EXCEPTION 'ANONYMOUS_PREFLIGHT_BUDGET_DAILY_CAP';
    END IF;
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_budgeted_anonymous_analysis_v2_preflight(
    text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar
) TO service_role;

-- Meter the established signed-in entry during the web cutover too. Paid
-- recovery has its own writer and never enters either of these create RPCs.
ALTER FUNCTION public.create_or_replay_analysis_v2_preflight_with_target_hash(
    uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text
) RENAME TO create_unmetered_analysis_v2_preflight_20261205;
REVOKE ALL ON FUNCTION public.create_unmetered_analysis_v2_preflight_20261205(
    uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text
) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.create_daily_budgeted_analysis_v2_preflight(
    p_user_id uuid, p_email text, p_auth_provider text, p_target_instagram_id text,
    p_idempotency_key text, p_access_mode text, p_launch_status_snapshot jsonb,
    p_plan_catalog_snapshot jsonb, p_pricing_version text, p_pricing_snapshot jsonb,
    p_policy_versions_snapshot jsonb, p_target_input_hash text, p_device_hash varchar
) RETURNS TABLE(preflight_id uuid, created boolean, preflight_status text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_row record;
    v_day date;
BEGIN
    BEGIN
        SELECT * INTO STRICT v_row FROM public.create_unmetered_analysis_v2_preflight_20261205(
            p_user_id,p_email,p_auth_provider,p_target_instagram_id,p_idempotency_key,p_access_mode,
            p_launch_status_snapshot,p_plan_catalog_snapshot,p_pricing_version,p_pricing_snapshot,
            p_policy_versions_snapshot,p_target_input_hash
        );
    EXCEPTION WHEN raise_exception THEN
        IF p_access_mode = 'production' AND SQLERRM = 'ANALYSIS_V2_PREFLIGHT_RATE_LIMITED' THEN
            PERFORM public.check_free_preflight_daily_quota(p_device_hash,p_user_id,NULL);
        END IF;
        RAISE;
    END;

    IF v_row.created AND p_access_mode = 'production' THEN
        v_day := public.check_free_preflight_daily_quota(p_device_hash,p_user_id,v_row.preflight_id);
        INSERT INTO public.analysis_preflight_signed_daily_attempts(preflight_id,user_id,device_hash,quota_day)
        VALUES (v_row.preflight_id,p_user_id,p_device_hash,v_day);
    END IF;

    RETURN QUERY SELECT v_row.preflight_id,v_row.created,v_row.preflight_status,v_row.expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.create_daily_budgeted_analysis_v2_preflight(
    uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text,varchar
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_daily_budgeted_analysis_v2_preflight(
    uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text,varchar
) TO service_role;

CREATE FUNCTION public.create_or_replay_analysis_v2_preflight_with_target_hash(
    p_user_id uuid, p_email text, p_auth_provider text, p_target_instagram_id text,
    p_idempotency_key text, p_access_mode text, p_launch_status_snapshot jsonb,
    p_plan_catalog_snapshot jsonb, p_pricing_version text, p_pricing_snapshot jsonb,
    p_policy_versions_snapshot jsonb, p_target_input_hash text
) RETURNS TABLE(preflight_id uuid, created boolean, preflight_status text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_device_hash varchar := nullif(pg_catalog.current_setting('request.headers',true),'')::jsonb
        ->> 'x-preflight-quota-device';
BEGIN
    RETURN QUERY SELECT * FROM public.create_daily_budgeted_analysis_v2_preflight(
        p_user_id,p_email,p_auth_provider,p_target_instagram_id,p_idempotency_key,p_access_mode,
        p_launch_status_snapshot,p_plan_catalog_snapshot,p_pricing_version,p_pricing_snapshot,
        p_policy_versions_snapshot,p_target_input_hash,v_device_hash
    );
EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'PREFLIGHT_FREE_DAILY_CAP' AND v_device_hash IS NULL THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PREFLIGHT_RATE_LIMITED';
    END IF;
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.create_or_replay_analysis_v2_preflight_with_target_hash(
    uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_or_replay_analysis_v2_preflight_with_target_hash(
    uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text
) TO service_role;
NOTIFY pgrst, 'reload schema';
