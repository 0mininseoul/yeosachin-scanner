BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.paid_analysis_capacity_policy
    ADD COLUMN expected_plus_max_minutes integer CHECK (expected_plus_max_minutes > 0);

-- The manual price migration already installed Plus inventory and the operator workflow.
-- Widen the capacity routines that were absent from that release.
DO $capacity$
DECLARE
    routine record;
    definition text;
    updated text;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('register_paid_analysis_capacity_v1', ''),
        ('paid_analysis_capacity_available_v1', 'integer'),
        ('claim_paid_analysis_capacity_v1', 'uuid'),
        ('handoff_ready_signed_paid_fulfillment_v1', 'uuid,integer,integer,uuid'),
        ('complete_published_capacity_order_v1', 'uuid')
    ) AS routines(name, arguments) LOOP
        definition := pg_get_functiondef(format('public.%s(%s)', routine.name, routine.arguments)::regprocedure);
        updated := regexp_replace(definition, '\(''basic'',\s*''standard''\)', '(''basic'', ''standard'', ''plus'')', 'g');
        IF updated = definition THEN
            RAISE EXCEPTION 'PAID_CAPACITY_PLAN_ROUTINE_DRIFT %', routine.name;
        END IF;
        IF routine.name = 'claim_paid_analysis_capacity_v1' THEN
            IF strpos(updated, 'WHEN ''standard'' THEN v_policy.expected_standard_max_minutes END') = 0 THEN
                RAISE EXCEPTION 'PAID_CAPACITY_PLUS_ESTIMATE_DRIFT';
            END IF;
            updated := replace(updated, 'WHEN ''standard'' THEN v_policy.expected_standard_max_minutes END',
                'WHEN ''standard'' THEN v_policy.expected_standard_max_minutes
                 WHEN ''plus'' THEN v_policy.expected_plus_max_minutes END');
        END IF;
        EXECUTE updated;
    END LOOP;
END;
$capacity$;

DO $disclosure$
DECLARE
    routine record;
    definition text;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        (
            'public.create_earlybird_checkout(uuid,uuid,text,text,integer,text,text,text,timestamptz)',
            $old$IF (p_disclosure_version, p_disclosure_text) IS DISTINCT FROM
            ('earlybird-manual-email-v3', '결제 확인 후 1일 이내에 결제할 때 입력한 이메일로 판독 결과를 보내드려요.') THEN$old$,
            $new$IF (p_disclosure_version, p_disclosure_text) IS DISTINCT FROM
            ('earlybird-manual-email-v3', '결제 확인 후 1일 이내에 결제할 때 입력한 이메일로 판독 결과를 보내드려요.')
           AND (p_disclosure_version, p_disclosure_text) IS DISTINCT FROM
            ('earlybird-auto-email-v4', '결제 확인 후 순서대로 판독을 시작하고, 결과가 준비되면 결제할 때 입력한 이메일로 알려드려요.') THEN$new$
        ), (
            'public.finalize_automatic_paid_analysis_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text)',
            $old$AND f.capacity_queued_at IS NULL AND o.status='paid' AND o.paid_at IS NOT NULL;$old$,
            $new$AND f.capacity_queued_at IS NULL AND o.status='paid' AND o.paid_at IS NOT NULL
          AND (o.disclosure_version='earlybird-auto-start-v2'
            OR (o.disclosure_version='earlybird-auto-email-v4' AND p_seller_reference IS NOT NULL
                AND o.seller_reference_confirmed_at IS NOT NULL));$new$
        ), (
            'public.finalize_automatic_paid_analysis_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text)',
            $old$SELECT max_active INTO STRICT v_limit FROM public.paid_analysis_capacity_policy WHERE singleton;$old$,
            $new$IF p_seller_reference IS NULL AND EXISTS (
        SELECT FROM public.earlybird_orders o WHERE o.id=payment.order_id
          AND o.disclosure_version='earlybird-auto-email-v4'
    ) THEN
        RAISE EXCEPTION 'AUTOMATIC_PAID_CHECKOUT_REFERENCE_REQUIRED';
    END IF;
    SELECT max_active INTO STRICT v_limit FROM public.paid_analysis_capacity_policy WHERE singleton;$new$
        ), (
            'public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text,text)',
            $old$WHERE o.id=payment.order_id AND o.groble_seller_reference=p_seller_reference$old$,
            $new$WHERE o.id=payment.order_id AND o.groble_seller_reference=p_seller_reference
          AND o.disclosure_version='earlybird-auto-email-v4'$new$
        ), (
            'public.finalize_paid_analysis_with_result_email_v1(text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz,text,text)',
            $old$ON CONFLICT DO NOTHING;
    END IF;$old$,
            $new$ON CONFLICT DO NOTHING;
        IF EXISTS (SELECT FROM public.earlybird_orders o WHERE o.id=payment.order_id
            AND o.disclosure_version='earlybird-auto-email-v4')
          AND NOT EXISTS (SELECT FROM public.paid_result_email_recipients r WHERE r.order_id=payment.order_id) THEN
            RAISE EXCEPTION 'PAID_RESULT_EMAIL_CAPTURE_UNAVAILABLE';
        END IF;
    END IF;$new$
        )
    ) AS changes(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(routine.signature::regprocedure);
        IF strpos(definition, routine.before_text) = 0 THEN
            RAISE EXCEPTION 'PAID_CHECKOUT_DISCLOSURE_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.before_text, routine.after_text);
    END LOOP;
END;
$disclosure$;

COMMIT;
