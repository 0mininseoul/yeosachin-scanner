BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.paid_result_email_rollout
    ADD COLUMN operator_pilot_checkout_sha256 text
        CHECK (operator_pilot_checkout_sha256 ~ '^[a-f0-9]{64}$');

ALTER TABLE public.earlybird_orders
    ADD COLUMN operator_paid_checkout_pilot boolean NOT NULL DEFAULT false
        CHECK (NOT operator_paid_checkout_pilot OR (plan_id='plus' AND disclosure_version='earlybird-auto-email-v4'));

-- The same buyer/preflight digest that arms the web pilot permits recipient
-- capture for its signed Plus checkout. Record the pilot on the paid order so
-- its authority survives preflight replacement and disabling the selector.
DO $pilot$
DECLARE
    change record;
    definition text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        (
            'public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text,text)',
            $old$IF payment.disposition = 'accepted' AND payment.status = 'paid' THEN$old$,
            $new$IF payment.disposition = 'accepted' AND payment.status = 'paid' THEN
        WITH consumed_pilot AS (
            UPDATE public.paid_result_email_rollout rollout SET operator_pilot_checkout_sha256=NULL
            FROM public.earlybird_orders o JOIN public.users u ON u.id=o.user_id
            WHERE o.id=payment.order_id AND o.plan_id='plus' AND o.disclosure_version='earlybird-auto-email-v4'
              AND u.account_class='production' AND u.traffic_class='operator' AND u.lifecycle='active'
              AND rollout.singleton AND rollout.operator_pilot_checkout_sha256=
                  encode(sha256(convert_to(o.user_id::text || ':' || o.preflight_id::text,'UTF8')),'hex')
            RETURNING o.id
        )
        UPDATE public.earlybird_orders o SET operator_paid_checkout_pilot=true
        FROM consumed_pilot WHERE o.id=consumed_pilot.id;$new$
        )
    ) AS changes(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(change.signature::regprocedure);
        IF strpos(definition, change.before_text) = 0 THEN
            RAISE EXCEPTION 'PAID_EMAIL_OPERATOR_PILOT_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.before_text, change.after_text);
    END LOOP;

    FOR change IN SELECT * FROM (VALUES
        ('public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text,text)', false),
        ('public.paid_result_email_recipient(uuid,uuid)', false),
        ('public.handoff_ready_signed_paid_fulfillment_v1(uuid,integer,integer,uuid)', false),
        ('public.complete_published_capacity_order_v1(uuid)', false),
        ('public.paid_standard_capacity_approved_v1(uuid,text,uuid)', true)
    ) AS routines(signature, optional) LOOP
        IF change.optional AND to_regprocedure(change.signature) IS NULL THEN CONTINUE; END IF;
        definition := pg_get_functiondef(change.signature::regprocedure);
        IF strpos(definition, 'u.traffic_class=''external''') = 0 THEN
            RAISE EXCEPTION 'PAID_CHECKOUT_OPERATOR_PILOT_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, 'u.traffic_class=''external''',
            '(u.traffic_class=''external'' OR (u.traffic_class=''operator'' AND o.operator_paid_checkout_pilot))');
    END LOOP;

    IF to_regprocedure('paid_standard_capacity.serialize_revocation()') IS NOT NULL THEN
        CREATE TRIGGER paid_operator_pilot_capacity_update AFTER UPDATE OF id, account_class, traffic_class, lifecycle
        ON public.users FOR EACH ROW WHEN (OLD.account_class='production' AND OLD.traffic_class='operator'
            AND OLD.lifecycle='active' AND ROW(OLD.id, OLD.account_class, OLD.traffic_class, OLD.lifecycle)
                IS DISTINCT FROM ROW(NEW.id, NEW.account_class, NEW.traffic_class, NEW.lifecycle))
        EXECUTE FUNCTION paid_standard_capacity.serialize_revocation();
        CREATE TRIGGER paid_operator_pilot_capacity_delete AFTER DELETE ON public.users
        FOR EACH ROW WHEN (OLD.account_class='production' AND OLD.traffic_class='operator' AND OLD.lifecycle='active')
        EXECUTE FUNCTION paid_standard_capacity.serialize_revocation();
        CREATE TRIGGER paid_operator_pilot_order_revocation AFTER UPDATE OF operator_paid_checkout_pilot
        ON public.earlybird_orders FOR EACH ROW WHEN (OLD.operator_paid_checkout_pilot
            AND NOT NEW.operator_paid_checkout_pilot AND OLD.status='analysis_in_progress'
            AND OLD.result_request_id IS NOT NULL)
        EXECUTE FUNCTION paid_standard_capacity.serialize_revocation();
    END IF;
END;
$pilot$;

COMMIT;
