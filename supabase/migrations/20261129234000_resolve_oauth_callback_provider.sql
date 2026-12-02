BEGIN;

-- GoTrue removes its PKCE row when it exchanges the code. Read only the
-- provider for a recent, completed OAuth flow before calling that exchange.
CREATE FUNCTION public.resolve_oauth_callback_provider_v1(p_code_sha256 text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT min(flow.provider_type)
    FROM auth.flow_state AS flow
    WHERE p_code_sha256 ~ '^[0-9a-f]{64}$'
      AND flow.authentication_method = 'oauth'
      AND flow.provider_type IN ('kakao', 'google')
      AND flow.user_id IS NOT NULL
      AND flow.code_challenge IS NOT NULL
      AND flow.code_challenge_method = 's256'
      AND flow.created_at >= pg_catalog.statement_timestamp() - interval '30 minutes'
      AND flow.auth_code_issued_at >= pg_catalog.statement_timestamp() - interval '5 minutes'
      AND pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to(flow.auth_code, 'UTF8')), 'hex'
      ) = p_code_sha256
    HAVING count(*) = 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_oauth_callback_provider_v1(text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_oauth_callback_provider_v1(text) TO service_role;

COMMIT;
