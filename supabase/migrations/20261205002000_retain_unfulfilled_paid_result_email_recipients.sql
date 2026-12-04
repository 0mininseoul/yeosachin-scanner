BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';

-- Pending fulfilment has no fixed expiry. The send lease and the provider
-- idempotency window still give each outbound attempt a finite deadline.
ALTER TABLE public.paid_result_email_recipients
    ALTER COLUMN expires_at SET DEFAULT 'infinity'::timestamptz;

-- Only carry forward addresses that are still eligible under the old policy.
UPDATE public.paid_result_email_recipients r
SET expires_at='infinity'::timestamptz
FROM public.earlybird_orders o
JOIN public.users buyer ON buyer.id=o.user_id
JOIN auth.users identity ON identity.id=buyer.id
WHERE r.order_id=o.id
  AND isfinite(r.expires_at) AND r.expires_at>statement_timestamp()
  AND o.status IN ('paid','analysis_in_progress','completed')
  AND buyer.lifecycle='active' AND identity.deleted_at IS NULL
  AND NOT EXISTS (
      SELECT FROM public.paid_result_email_outbox q
      WHERE q.order_id=o.id AND q.status='sent'
  );

CREATE OR REPLACE FUNCTION public.purge_paid_result_email_recipients_v1()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    removed integer;
BEGIN
    DELETE FROM public.paid_result_email_recipients r
    USING public.earlybird_orders o
    WHERE o.id=r.order_id AND (
        r.expires_at<=now()
        OR o.status NOT IN ('paid','analysis_in_progress','completed')
        OR NOT EXISTS (
            SELECT FROM public.users buyer JOIN auth.users identity ON identity.id=buyer.id
            WHERE buyer.id=o.user_id AND buyer.lifecycle='active' AND identity.deleted_at IS NULL
        )
        OR EXISTS (
            SELECT FROM public.paid_result_email_outbox q
            WHERE q.order_id=r.order_id AND q.status='sent'
        )
    );
    GET DIAGNOSTICS removed = ROW_COUNT;
    RETURN removed;
END;
$$;

COMMIT;
