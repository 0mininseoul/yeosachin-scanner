BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_orders DROP CONSTRAINT earlybird_orders_plan_check,
    ADD CONSTRAINT earlybird_orders_plan_check CHECK (plan_id IN ('basic', 'standard', 'plus'));
ALTER TABLE public.earlybird_plan_inventory DROP CONSTRAINT earlybird_plan_inventory_plan_check,
    ADD CONSTRAINT earlybird_plan_inventory_plan_check CHECK (plan_id IN ('basic', 'standard', 'plus'));
INSERT INTO public.earlybird_plan_inventory(plan_id) VALUES ('plus') ON CONFLICT DO NOTHING;

-- Extend existing operator execution and recovery. New manual orders never enter the sweep.
DO $manual_plus$
DECLARE
    routine record;
    previous text;
    updated text;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('admit_earlybird_fulfillment_core_20260730140000', 'uuid'),
        ('rebind_expired_paid_earlybird_preflight', 'uuid'),
        ('create_or_replay_earlybird_fulfillment_request', 'uuid,uuid,bigint'),
        ('checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1', 'uuid,text,uuid,text,text[],jsonb,text,text')
    ) AS routines(name, arguments) LOOP
        previous := pg_get_functiondef(format('public.%s(%s)', routine.name, routine.arguments)::regprocedure);
        updated := regexp_replace(previous, '\(''basic'',\s*''standard''\)', '(''basic'', ''standard'', ''plus'')', 'g');
        IF updated = previous THEN
            RAISE EXCEPTION 'MANUAL_PLUS_ROUTINE_DRIFT %', routine.name;
        END IF;
        IF routine.name = 'admit_earlybird_fulfillment_core_20260730140000' THEN
            IF strpos(updated, 'WHEN ''basic'' THEN 1 WHEN ''standard'' THEN 2 ELSE NULL') = 0 THEN
                RAISE EXCEPTION 'MANUAL_PLUS_RANK_DRIFT %', routine.name;
            END IF;
            updated := replace(updated, 'WHEN ''basic'' THEN 1 WHEN ''standard'' THEN 2 ELSE NULL',
                'WHEN ''basic'' THEN 1 WHEN ''standard'' THEN 2 WHEN ''plus'' THEN 3 ELSE NULL');
        ELSIF routine.name = 'rebind_expired_paid_earlybird_preflight' THEN
            IF strpos(updated, 'CASE v_order.plan_id WHEN ''basic'' THEN 1 WHEN ''standard'' THEN 2 END') = 0 THEN
                RAISE EXCEPTION 'MANUAL_PLUS_RANK_DRIFT %', routine.name;
            END IF;
            updated := replace(updated, 'CASE v_order.plan_id WHEN ''basic'' THEN 1 WHEN ''standard'' THEN 2 END',
                'CASE v_order.plan_id WHEN ''basic'' THEN 1 WHEN ''standard'' THEN 2 WHEN ''plus'' THEN 3 END');
        END IF;
        EXECUTE updated;
    END LOOP;

    previous := pg_get_functiondef('public.auto_admit_eligible_earlybird_fulfillments(integer)'::regprocedure);
    updated := replace(previous,
        'AND earlybird_order.plan_id IN (''basic'', ''standard'')',
        'AND earlybird_order.plan_id IN (''basic'', ''standard'')
          AND earlybird_order.disclosure_version IS DISTINCT FROM ''earlybird-manual-email-v3''');
    IF updated = previous THEN RAISE EXCEPTION 'MANUAL_SWEEP_ROUTINE_DRIFT'; END IF;
    EXECUTE updated;
END;
$manual_plus$;

DO $launch_price$
DECLARE
    definition text := pg_get_functiondef('public.create_earlybird_checkout(uuid,uuid,text,text,integer,text,text,text,timestamptz)'::regprocedure);
    change record;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ($before$p_plan_id NOT IN ('basic', 'standard')$before$,
         $after$p_plan_id NOT IN ('basic', 'standard', 'plus')$after$),
        ($before$'earlybird-2026-08-v5'
       )$before$, $after$'earlybird-2026-08-v5', 'earlybird-2026-11-v6'
       )$after$),
        ($before$    IF p_disclosure_version = 'earlybird-auto-start-v2'$before$,
         $after$    IF p_pricing_version = 'earlybird-2026-11-v6' THEN
        IF (p_disclosure_version, p_disclosure_text) IS DISTINCT FROM
            ('earlybird-manual-email-v3', '결제 확인 후 1일 이내에 결제할 때 입력한 이메일로 판독 결과를 보내드려요.') THEN
            RAISE EXCEPTION 'EARLYBIRD_CONSENT_INVALID';
        END IF;
    ELSIF p_disclosure_version = 'earlybird-auto-start-v2'$after$),
        ($before$IF p_expected_amount_krw IS NULL$before$,
         $after$IF p_expected_amount_krw IS NULL
       OR (p_plan_id = 'plus' AND p_pricing_version <> 'earlybird-2026-11-v6')
       OR (p_pricing_version = 'earlybird-2026-11-v6' AND p_expected_amount_krw <> CASE p_plan_id
            WHEN 'basic' THEN 3900 WHEN 'standard' THEN 6900 WHEN 'plus' THEN 10900 END)$after$),
        ($before$IF p_pricing_version <> 'earlybird-2026-08-v5'
       OR v_preflight.pricing_version IN ('earlybird-2026-07-v1', 'earlybird-2026-07-v2', 'earlybird-2026-08-v3', 'earlybird-2026-08-v4')$before$,
         $after$IF p_pricing_version NOT IN ('earlybird-2026-08-v5', 'earlybird-2026-11-v6')
       OR v_preflight.pricing_version IS DISTINCT FROM p_pricing_version$after$),
        ($before$IF v_existing.expected_amount_krw < p_expected_amount_krw THEN$before$,
         $after$IF v_existing.expected_amount_krw < p_expected_amount_krw
               OR (p_pricing_version = 'earlybird-2026-11-v6'
                   AND v_existing.expected_amount_krw IS DISTINCT FROM p_expected_amount_krw) THEN$after$),
        ($before$v_existing.pricing_version <> 'earlybird-2026-08-v5'$before$,
         $after$v_existing.pricing_version IS DISTINCT FROM p_pricing_version$after$),
        ($before$WHEN 'basic' THEN 1 WHEN 'standard' THEN 2 ELSE 99$before$,
         $after$WHEN 'basic' THEN 1 WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 99$after$),
        ($before$IF v_required_rank = 3 THEN RAISE EXCEPTION 'EARLYBIRD_WAITLIST_REQUIRED'; END IF;$before$,
         $after$IF p_plan_id = 'plus' AND greatest(v_preflight.target_followers_count,
        v_preflight.target_following_count) NOT BETWEEN 801 AND 1200 THEN
        RAISE EXCEPTION 'PLAN_SELECTION_UNAVAILABLE';
    END IF;$after$)
    ) AS changes(before_text, after_text) LOOP
        IF strpos(definition, change.before_text) = 0 THEN
            RAISE EXCEPTION 'MANUAL_PLUS_CHECKOUT_DRIFT';
        END IF;
        definition := replace(definition, change.before_text, change.after_text);
    END LOOP;
    EXECUTE definition;
END;
$launch_price$;

COMMIT;
