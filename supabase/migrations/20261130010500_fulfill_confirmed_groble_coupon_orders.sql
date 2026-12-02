BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_orders DROP CONSTRAINT operator_paid_checkout_pilot_exact_price;
ALTER TABLE public.earlybird_orders ADD CONSTRAINT operator_paid_checkout_pilot_price
    CHECK (NOT operator_paid_checkout_pilot OR (
        expected_amount_krw IS NOT DISTINCT FROM 10900
        AND actual_amount_krw IS NOT NULL AND actual_amount_krw IN (0, 10900)
    ));

-- An accepted, reference-verified v4 Groble completion can represent a fully
-- discounted coupon order. Keep the existing payment, product, and owner
-- checks and extend only the amount predicate for these checkouts.
DO $coupon$
DECLARE
    routine record;
    definition text;
    amount_pattern constant text := 'o[.]actual_amount_krw[[:space:]]*>[[:space:]]*0\M';
    allowed_amount constant text := '(o.actual_amount_krw>0 OR
        (o.actual_amount_krw=0 AND o.disclosure_version=''earlybird-auto-email-v4''))';
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text,text)', false),
        ('public.paid_result_email_recipient(uuid,uuid)', false),
        ('public.handoff_ready_signed_paid_fulfillment_v1(uuid,integer,integer,uuid)', false),
        ('public.complete_published_capacity_order_v1(uuid)', false),
        ('public.paid_standard_capacity_approved_v1(uuid,text,uuid)', true)
    ) AS routines(signature, optional) LOOP
        IF routine.optional AND to_regprocedure(routine.signature) IS NULL THEN CONTINUE; END IF;
        definition := pg_get_functiondef(routine.signature::regprocedure);
        IF regexp_count(definition, amount_pattern) <> 1 THEN
            RAISE EXCEPTION 'SIGNED_COUPON_AMOUNT_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE regexp_replace(definition, amount_pattern, allowed_amount);
    END LOOP;

    definition := pg_get_functiondef('public.enqueue_earlybird_payment_discord_outbox()'::regprocedure);
    IF strpos(definition, $old$IF NEW.status = 'paid'$old$) = 0 THEN
        RAISE EXCEPTION 'SIGNED_COUPON_DISCORD_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, $old$IF NEW.status = 'paid'$old$, $new$IF NEW.status = 'paid'
       AND (NEW.disclosure_version, NEW.actual_amount_krw) IS DISTINCT FROM ('earlybird-auto-email-v4', 0)$new$);
END;
$coupon$;

COMMIT;
