-- Read-only failure cause of paid orders, for the operator console and the paid alert.
-- An order's fulfillment keeps a summary code (mostly ANALYSIS_FAILED). The root cause is the
-- v2 failure receipt of the order's current request: its error_code and the failed job.
-- Neither table is granted to service_role, so this SECURITY DEFINER reader returns only those
-- codes, the failed job key and the time. Callers map a code to a failure category
-- (lib/services/analysis/failure-categories.ts) when they read it; no stored code is renamed
-- or rewritten. Orders are looked up by id (console) or by paid-alert outbox id (alert).
-- Additive: a new function only. Paid worker revisions that do not call it are unaffected.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.load_paid_analysis_failure_causes_v1(
    p_order_ids uuid[] DEFAULT NULL,
    p_alert_ids uuid[] DEFAULT NULL
)
RETURNS TABLE(
    order_id uuid,
    alert_id uuid,
    fulfillment_error_code text,
    failure_error_code text,
    failed_job_key text,
    failed_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    IF COALESCE(pg_catalog.cardinality(p_order_ids), 0)
       + COALESCE(pg_catalog.cardinality(p_alert_ids), 0) > 50 THEN
        RAISE EXCEPTION USING MESSAGE = 'PAID_ANALYSIS_FAILURE_CAUSES_TOO_MANY', ERRCODE = '22023';
    END IF;
    RETURN QUERY
    WITH wanted AS (
        SELECT DISTINCT o.id AS wanted_order, NULL::uuid AS wanted_alert
          FROM pg_catalog.unnest(COALESCE(p_order_ids, '{}'::uuid[])) AS o(id)
        UNION ALL
        SELECT a.order_id, a.id
          FROM public.paid_analysis_alert_outbox a
         WHERE a.id = ANY (COALESCE(p_alert_ids, '{}'::uuid[]))
    )
    SELECT w.wanted_order, w.wanted_alert,
           f.last_error_code::text, r.error_code::text, r.failed_job_key::text, r.created_at
      FROM wanted w
      JOIN public.earlybird_fulfillments f ON f.order_id = w.wanted_order
      LEFT JOIN public.analysis_v2_failure_receipts r ON r.request_id = f.request_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.load_paid_analysis_failure_causes_v1(uuid[], uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.load_paid_analysis_failure_causes_v1(uuid[], uuid[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_paid_analysis_failure_causes_v1(uuid[], uuid[]) TO service_role;

COMMIT;
