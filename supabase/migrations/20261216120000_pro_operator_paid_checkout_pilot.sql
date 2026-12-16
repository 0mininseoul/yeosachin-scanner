BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- Operator test checkout for Pro. An operator account (the owner) may complete a paid
-- auto-email order only through the single-use operator pilot: the digest of
-- user_id:preflight_id in paid_result_email_rollout arms it, the result-email finalizer
-- consumes it and marks the order operator_paid_checkout_pilot. Until now the pilot was
-- Plus-only (finalizer literal plan_id='plus', CHECK earlybird_orders_check, and the
-- 10,900 KRW price CHECK), so the owner's 0 KRW Groble coupon test of Pro raised
-- PAID_RESULT_EMAIL_CAPTURE_UNAVAILABLE and Groble kept redelivering the payment event
-- (2026-12-16 11:35 KST). External buyers were never affected.
-- This migration lets the pilot also cover Pro (14,900 KRW, or 0 KRW with a coupon) and
-- gives a Pro pilot order the same relationship coverage policy as a customer's Pro order,
-- so the operator test runs the customer path. Plus pilot behaviour is unchanged.
-- Every object is patched from its live definition: constraint definitions are compared
-- exactly, function md5s are pinned and every replacement must match exactly once; any
-- difference raises PRO_OPERATOR_PILOT_DRIFT and the whole transaction rolls back (the
-- functions are checked one at a time, so the first may already be replaced in the
-- transaction when the second's check fails). Re-running raises
-- PRO_OPERATOR_PILOT_ALREADY_APPLIED.
DO $pro_operator_pilot$
DECLARE
    v_def text;
    v_patched text;
    spec record;
BEGIN
    SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
     WHERE c.conrelid = 'public.earlybird_orders'::regclass AND c.conname = 'earlybird_orders_check';
    IF v_def IS NOT NULL AND position('''pro''' IN v_def) > 0 THEN
        RAISE EXCEPTION 'PRO_OPERATOR_PILOT_ALREADY_APPLIED';
    END IF;
    IF v_def IS DISTINCT FROM $c1$CHECK (((NOT operator_paid_checkout_pilot) OR ((plan_id = 'plus'::text) AND ((disclosure_version)::text = 'earlybird-auto-email-v4'::text))))$c1$ THEN
        RAISE EXCEPTION 'PRO_OPERATOR_PILOT_DRIFT';
    END IF;
    SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
     WHERE c.conrelid = 'public.earlybird_orders'::regclass AND c.conname = 'operator_paid_checkout_pilot_price';
    IF v_def IS DISTINCT FROM $c2$CHECK (((NOT operator_paid_checkout_pilot) OR ((NOT (expected_amount_krw IS DISTINCT FROM 10900)) AND (actual_amount_krw IS NOT NULL) AND (actual_amount_krw = ANY (ARRAY[0, 10900])))))$c2$ THEN
        RAISE EXCEPTION 'PRO_OPERATOR_PILOT_DRIFT';
    END IF;

    FOR spec IN SELECT * FROM (VALUES
        (
            'public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamp with time zone,text,text,text,text,text,text,integer,timestamp with time zone,text,text)',
            '6f019eaecc33fe170304ab389304f805',
            $o1$WHERE o.id=payment.order_id AND o.plan_id='plus' AND o.disclosure_version='earlybird-auto-email-v4'$o1$,
            $n1$WHERE o.id=payment.order_id AND o.plan_id IN ('plus','pro') AND o.disclosure_version='earlybird-auto-email-v4'$n1$
        ),
        (
            'public.pin_original_paid_relationship_coverage_policy()',
            '0201847595bc35972d7befeeebf26ac3',
            $o2$             AND NOT paid.operator_paid_checkout_pilot
             AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw$o2$,
            $n2$             AND (NOT paid.operator_paid_checkout_pilot OR paid.plan_id = 'pro')
             AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw$n2$
        )
    ) AS s(sig, md5, old_text, new_text) LOOP
        v_def := pg_get_functiondef(spec.sig::regprocedure);
        IF md5(v_def) IS DISTINCT FROM spec.md5
           OR (length(v_def) - length(replace(v_def, spec.old_text, ''))) / length(spec.old_text) IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'PRO_OPERATOR_PILOT_DRIFT';
        END IF;
        v_patched := replace(v_def, spec.old_text, spec.new_text);
        EXECUTE v_patched;
    END LOOP;

    ALTER TABLE public.earlybird_orders
        DROP CONSTRAINT earlybird_orders_check,
        ADD CONSTRAINT earlybird_orders_check CHECK (
            NOT operator_paid_checkout_pilot
            OR (plan_id IN ('plus', 'pro') AND disclosure_version = 'earlybird-auto-email-v4')
        ),
        DROP CONSTRAINT operator_paid_checkout_pilot_price,
        ADD CONSTRAINT operator_paid_checkout_pilot_price CHECK (
            NOT operator_paid_checkout_pilot
            OR (actual_amount_krw IS NOT NULL AND (
                (plan_id = 'plus' AND expected_amount_krw = 10900 AND actual_amount_krw IN (0, 10900))
                OR (plan_id = 'pro' AND expected_amount_krw = 14900 AND actual_amount_krw IN (0, 14900))
            ))
        );
END;
$pro_operator_pilot$;

COMMIT;
