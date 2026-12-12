CREATE FUNCTION public.set_kakao_signup_discord_outbox_profile_v3(
    p_user_id uuid, p_masked_name text, p_birthyear char, p_gender text,
    p_signed_up_at timestamptz, p_attribution_label text, p_attribution_origin text,
    p_cherry_signup boolean, p_last_sign_in_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    -- The cron may exhaust source recovery before a first OAuth exchange finishes.
    -- Reopen only untouched deliveries whose new profile belongs to the current sign-in.
    IF p_cherry_signup IS NOT NULL AND p_last_sign_in_at IS NOT NULL THEN
        UPDATE public.kakao_signup_discord_outbox AS outbox
        SET status = 'pending', failure_code = NULL, profile_staged_at = NULL,
            next_attempt_at = clock_timestamp()
        FROM auth.users AS identity
        JOIN public.users AS profile ON profile.id = identity.id
        WHERE outbox.user_id = p_user_id
          AND identity.id = outbox.user_id
          AND identity.deleted_at IS NULL
          AND identity.created_at = outbox.signed_up_at
          AND identity.last_sign_in_at = p_last_sign_in_at
          AND identity.last_sign_in_at BETWEEN outbox.signed_up_at AND clock_timestamp()
          AND profile.created_at >= identity.last_sign_in_at
          AND profile.created_at <= clock_timestamp()
          AND clock_timestamp() - identity.last_sign_in_at < interval '10 minutes'
          AND outbox.status = 'failed'
          AND outbox.failure_code = 'SIGNUP_SOURCE_UNAVAILABLE'
          AND outbox.cherry_signup IS NULL
          AND outbox.attempts = 0
          AND outbox.claim_token IS NULL
          AND outbox.claimed_at IS NULL
          AND outbox.sent_at IS NULL;
    END IF;

    RETURN public.set_kakao_signup_discord_outbox_profile_v2(
        p_user_id, p_masked_name, p_birthyear, p_gender,
        p_signed_up_at, p_attribution_label, p_attribution_origin, p_cherry_signup
    );
END;
$$;

REVOKE ALL ON FUNCTION public.set_kakao_signup_discord_outbox_profile_v3(
    uuid, text, char, text, timestamptz, text, text, boolean, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_kakao_signup_discord_outbox_profile_v3(
    uuid, text, char, text, timestamptz, text, text, boolean, timestamptz
) TO service_role;
