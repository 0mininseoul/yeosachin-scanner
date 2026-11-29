ALTER TABLE public.kakao_signup_discord_outbox
    ADD COLUMN cherry_signup boolean DEFAULT false;

-- Historic rows retain the legacy destination. A new row has no confirmed
-- source until a callback stages it.
ALTER TABLE public.kakao_signup_discord_outbox
    ALTER COLUMN cherry_signup DROP DEFAULT;


-- Old web deployments still stage and deliver their normal rows during rollout.
CREATE OR REPLACE FUNCTION public.set_kakao_signup_discord_outbox_profile(p_user_id uuid,p_masked_name text,p_birthyear char,p_gender text,p_signed_up_at timestamptz,p_attribution_label text DEFAULT NULL,p_attribution_origin text DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ BEGIN UPDATE public.kakao_signup_discord_outbox SET cherry_signup=false,masked_name=p_masked_name,birthyear=p_birthyear,gender=CASE WHEN p_gender IN ('여성','남성') THEN p_gender ELSE NULL END,signed_up_at=p_signed_up_at,attribution_label=CASE WHEN p_attribution_label IN ('직접 방문','UTM: 카카오','UTM: 구글','UTM: 인스타그램','UTM: 기타','외부 참조: 카카오','외부 참조: 구글','외부 참조: 인스타그램','외부 참조: 기타') THEN p_attribution_label ELSE NULL END,attribution_origin=CASE WHEN p_attribution_origin ~ '^https?://[a-z0-9][a-z0-9.-]{0,251}/$' AND p_attribution_origin ~ '^https?://[^/]*\.[^/]+/$' AND p_attribution_origin !~ '^https?://(?:localhost|(?:[0-9]{1,3}\.){3}[0-9]{1,3})/' AND p_attribution_origin !~ '\.(localhost|local|internal|test|example|invalid|home|lan|localdomain|corp)/$' THEN p_attribution_origin ELSE NULL END,updated_at=clock_timestamp(),profile_staged_at=clock_timestamp() WHERE user_id=p_user_id AND status='pending' AND profile_staged_at IS NULL; RETURN FOUND; END; $$;

CREATE FUNCTION public.set_kakao_signup_discord_outbox_profile_v2(
    p_user_id uuid, p_masked_name text, p_birthyear char, p_gender text,
    p_signed_up_at timestamptz, p_attribution_label text, p_attribution_origin text,
    p_cherry_signup boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    IF NOT public.set_kakao_signup_discord_outbox_profile(
        p_user_id, p_masked_name, p_birthyear, p_gender,
        p_signed_up_at, p_attribution_label, p_attribution_origin
    ) THEN
        RETURN false;
    END IF;

    UPDATE public.kakao_signup_discord_outbox
    SET cherry_signup = COALESCE(p_cherry_signup, false)
    WHERE user_id = p_user_id;
    RETURN true;
END;
$$;

CREATE FUNCTION public.claim_kakao_signup_discord_outbox_v2(
    p_user_id uuid DEFAULT NULL, p_limit integer DEFAULT 1, p_include_cherry boolean DEFAULT true
) RETURNS TABLE (
    id uuid, claim_token uuid, masked_name text, birthyear char(4), gender text,
    signed_up_at timestamptz, attribution_label text, attribution_origin text,
    attempts integer, cherry_signup boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    RETURN QUERY
    WITH candidates AS (
        SELECT o.id
        FROM public.kakao_signup_discord_outbox AS o
        WHERE o.status = 'pending'
          AND o.profile_staged_at IS NOT NULL
          AND (o.cherry_signup IS FALSE OR (p_include_cherry AND o.cherry_signup IS TRUE))
          AND o.next_attempt_at <= clock_timestamp()
          AND (p_user_id IS NULL OR o.user_id = p_user_id)
        ORDER BY o.created_at
        FOR UPDATE SKIP LOCKED
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 10)
    ), claimed AS (
        UPDATE public.kakao_signup_discord_outbox AS o
        SET status = 'sending',
            attempts = o.attempts + 1,
            claim_token = uuid_generate_v4(),
            claimed_at = clock_timestamp(),
            updated_at = clock_timestamp()
        FROM candidates
        WHERE o.id = candidates.id
        RETURNING o.*
    )
    SELECT c.id, c.claim_token, c.masked_name, c.birthyear, c.gender,
           c.signed_up_at, c.attribution_label, c.attribution_origin,
           c.attempts, c.cherry_signup
    FROM claimed AS c;
END;
$$;

-- An older cron must leave Cherry rows for a routing-aware dispatcher.
CREATE OR REPLACE FUNCTION public.claim_kakao_signup_discord_outbox(
    p_user_id uuid DEFAULT NULL, p_limit integer DEFAULT 1
) RETURNS TABLE (
    id uuid, claim_token uuid, masked_name text, birthyear char(4), gender text,
    signed_up_at timestamptz, attribution_label text, attribution_origin text, attempts integer
)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT c.id, c.claim_token, c.masked_name, c.birthyear, c.gender,
           c.signed_up_at, c.attribution_label, c.attribution_origin, c.attempts
    FROM public.claim_kakao_signup_discord_outbox_v2(p_user_id, p_limit, false) AS c;
$$;

-- Never assume a destination when the callback never recorded the signup source.
CREATE OR REPLACE FUNCTION public.recover_unstaged_kakao_signup_discord_outbox(
    p_grace_seconds integer DEFAULT 300
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_count integer;
BEGIN
    UPDATE public.kakao_signup_discord_outbox
    SET status = CASE WHEN cherry_signup IS NULL THEN 'failed' ELSE status END,
        masked_name = NULL,
        birthyear = NULL,
        gender = NULL,
        profile_staged_at = clock_timestamp(),
        failure_code = CASE WHEN cherry_signup IS NULL THEN 'SIGNUP_SOURCE_UNAVAILABLE'
                            ELSE 'PROFILE_STAGE_GRACE_EXPIRED_UNAVAILABLE' END,
        updated_at = clock_timestamp()
    WHERE status = 'pending'
      AND profile_staged_at IS NULL
      AND created_at < clock_timestamp()
            - make_interval(secs => LEAST(GREATEST(COALESCE(p_grace_seconds, 300), 60), 3600));
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.set_kakao_signup_discord_outbox_profile_v2(uuid,text,char,text,timestamptz,text,text,boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_kakao_signup_discord_outbox_v2(uuid,integer,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_kakao_signup_discord_outbox_profile_v2(uuid,text,char,text,timestamptz,text,text,boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_kakao_signup_discord_outbox_v2(uuid,integer,boolean) TO service_role;
