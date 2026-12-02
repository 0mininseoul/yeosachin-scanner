-- Reuse the payment delivery state machine for both products.
ALTER TABLE public.earlybird_payment_discord_outbox
    ALTER COLUMN order_id DROP NOT NULL,
    ADD COLUMN cherry_payment_id uuid UNIQUE REFERENCES public.cherry_payments(id) ON DELETE CASCADE,
    ADD CONSTRAINT payment_discord_outbox_one_payment
        CHECK (num_nonnulls(order_id, cherry_payment_id) = 1);

CREATE FUNCTION public.enqueue_cherry_payment_discord_outbox()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    IF NEW.status = 'paid' AND NEW.granted
       AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'paid' OR NOT OLD.granted) THEN
        INSERT INTO public.earlybird_payment_discord_outbox (cherry_payment_id)
        VALUES (NEW.id) ON CONFLICT (cherry_payment_id) DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER on_cherry_payment_paid_discord_outbox
    AFTER INSERT OR UPDATE OF status, granted ON public.cherry_payments
    FOR EACH ROW EXECUTE FUNCTION public.enqueue_cherry_payment_discord_outbox();

CREATE FUNCTION public.claim_cherry_payment_discord_outbox(p_limit integer DEFAULT 1)
RETURNS TABLE (
    id uuid, claim_token uuid, plan_id text, actual_amount_krw integer,
    paid_at timestamptz, buyer_name text, gender text, attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    RETURN QUERY
    WITH candidates AS (
        SELECT o.id
        FROM public.earlybird_payment_discord_outbox AS o
        JOIN public.cherry_payments AS p ON p.id = o.cherry_payment_id
        WHERE o.status = 'pending'
          AND o.next_attempt_at <= pg_catalog.clock_timestamp()
          AND p.status = 'paid' AND p.granted AND p.paid_at IS NOT NULL
        ORDER BY o.created_at
        FOR UPDATE OF o SKIP LOCKED
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 10)
    ), claimed AS (
        UPDATE public.earlybird_payment_discord_outbox AS o
        SET status = 'sending',
            attempts = o.attempts + 1,
            claim_token = public.uuid_generate_v4(),
            claimed_at = pg_catalog.clock_timestamp(),
            updated_at = pg_catalog.clock_timestamp()
        FROM candidates
        WHERE o.id = candidates.id
        RETURNING o.*
    )
    SELECT c.id, c.claim_token, 'cherry'::text, p.amount_krw, p.paid_at,
           buyer.name::text, buyer.gender::text, c.attempts
    FROM claimed AS c
    JOIN public.cherry_payments AS p ON p.id = c.cherry_payment_id
    LEFT JOIN public.users AS buyer ON buyer.id = p.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_cherry_payment_discord_outbox() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_cherry_payment_discord_outbox(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_cherry_payment_discord_outbox(integer) TO service_role;
