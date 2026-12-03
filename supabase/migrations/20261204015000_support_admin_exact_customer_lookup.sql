BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.load_admin_users_filtered(
    p_user_id UUID,
    p_search TEXT DEFAULT NULL,
    p_cursor_created_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_page_size INTEGER DEFAULT 25
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_rows JSONB;
    v_pattern TEXT;
BEGIN
    IF p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 51
       OR (p_search IS NOT NULL AND pg_catalog.char_length(p_search) NOT BETWEEN 1 AND 100)
       OR ((p_cursor_created_at IS NULL) <> (p_cursor_id IS NULL)) THEN
        RAISE EXCEPTION 'ADMIN_USERS_FILTER_INVALID';
    END IF;
    IF p_search IS NOT NULL THEN
        v_pattern := '%' || pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    END IF;

    WITH page AS (
        SELECT account.*,
               COALESCE(account.created_at, '-infinity'::TIMESTAMPTZ) AS sort_at
        FROM public.users AS account
        -- Members who only ever used Cherry are listed in the Cherry console instead.
        WHERE NOT EXISTS (
            SELECT 1 FROM public.cherry_members AS member
            WHERE member.user_id = account.id AND member.signed_up_via_cherry
              AND NOT EXISTS (SELECT 1 FROM public.analysis_preflights AS preflight WHERE preflight.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.analysis_requests AS request WHERE request.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.earlybird_orders AS orders WHERE orders.user_id = account.id)
        )
          AND (p_user_id IS NULL OR account.id = p_user_id)
          AND (
              v_pattern IS NULL
              OR account.name ILIKE v_pattern
              OR account.nickname ILIKE v_pattern
              OR account.email ILIKE v_pattern
              OR account.phone_number ILIKE v_pattern
              OR account.phone_number_normalized ILIKE v_pattern
          )
          AND (
              p_cursor_created_at IS NULL
              OR (COALESCE(account.created_at, '-infinity'::TIMESTAMPTZ), account.id) < (p_cursor_created_at, p_cursor_id)
          )
        ORDER BY sort_at DESC, account.id DESC
        LIMIT p_page_size
    )
    SELECT COALESCE(pg_catalog.jsonb_agg(
        (pg_catalog.to_jsonb(page) - 'sort_at') || pg_catalog.jsonb_build_object(
            'paid_order_count', orders.paid_count,
            'paid_amount_krw', orders.paid_amount,
            'last_paid_at', orders.last_paid_at,
            'lead_input_count', leads.lead_count,
            'cursor_created_at', page.sort_at
        )
        ORDER BY page.sort_at DESC, page.id DESC
    ), '[]'::JSONB)
    INTO v_rows
    FROM page
    LEFT JOIN LATERAL (
        SELECT pg_catalog.count(*) FILTER (WHERE o.status IN ('paid', 'analysis_in_progress', 'completed')) AS paid_count,
               COALESCE(pg_catalog.sum(o.actual_amount_krw) FILTER (WHERE o.status IN ('paid', 'analysis_in_progress', 'completed')), 0) AS paid_amount,
               pg_catalog.max(o.paid_at) AS last_paid_at
        FROM public.earlybird_orders AS o
        WHERE o.user_id = page.id AND o.paid_at IS NOT NULL
          AND public.admin_console_is_real_order(o.actual_amount_krw, o.expected_amount_krw, o.preflight_id)
    ) AS orders ON TRUE
    LEFT JOIN LATERAL (
        SELECT pg_catalog.count(*) AS lead_count
        FROM public.landing_leads AS lead
        WHERE lead.auth_user_id = page.id AND lead.input_context = 'target'
    ) AS leads ON TRUE;

    RETURN pg_catalog.jsonb_build_object('rows', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.load_admin_users_filtered(UUID, TEXT, TIMESTAMPTZ, UUID, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_admin_users_filtered(UUID, TEXT, TIMESTAMPTZ, UUID, INTEGER)
    TO service_role;

CREATE OR REPLACE FUNCTION public.load_admin_users(
    p_search TEXT DEFAULT NULL,
    p_cursor_created_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_page_size INTEGER DEFAULT 25
)
RETURNS JSONB
LANGUAGE SQL STABLE SECURITY DEFINER SET search_path = ''
AS $$
    SELECT public.load_admin_users_filtered(NULL, p_search, p_cursor_created_at, p_cursor_id, p_page_size);
$$;

COMMIT;
