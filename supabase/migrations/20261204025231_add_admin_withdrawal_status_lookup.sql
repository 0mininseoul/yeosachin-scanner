BEGIN;
SET LOCAL lock_timeout = '5s';

-- The account and its withdrawal job must be read from the same snapshot.
CREATE FUNCTION public.load_admin_users_with_withdrawal(
    p_user_id UUID,
    p_search TEXT,
    p_cursor_created_at TIMESTAMPTZ,
    p_cursor_id UUID,
    p_page_size INTEGER
)
RETURNS JSONB
LANGUAGE SQL STABLE SET search_path = ''
AS $$
    SELECT pg_catalog.jsonb_build_object(
        'rows',
        COALESCE(pg_catalog.jsonb_agg(
            account.row_data || CASE WHEN job.account_id IS NOT NULL THEN
                pg_catalog.jsonb_build_object(
                    'withdrawal_state', CASE WHEN job.state IN ('completed', 'database_purged') THEN job.state ELSE 'in_progress' END,
                    'withdrawn_at', job.completed_at
                )
            ELSE '{}'::JSONB END
            ORDER BY account.position
        ), '[]'::JSONB)
    )
    FROM pg_catalog.jsonb_array_elements(
        public.load_admin_users_filtered(p_user_id, p_search, p_cursor_created_at, p_cursor_id, p_page_size)->'rows'
    ) WITH ORDINALITY AS account(row_data, position)
    LEFT JOIN public.account_deletion_jobs AS job
      ON job.account_id = (account.row_data->>'id')::UUID
     AND account.row_data->>'lifecycle' = 'retired';
$$;

REVOKE ALL ON FUNCTION public.load_admin_users_with_withdrawal(UUID, TEXT, TIMESTAMPTZ, UUID, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_admin_users_with_withdrawal(UUID, TEXT, TIMESTAMPTZ, UUID, INTEGER)
    TO service_role;

COMMIT;
