-- Replacement requests of a paid order inherit the first request's gender pins.
-- pin_original_paid_public_display_name_triage() pins four gender settings per paid order:
-- public_display_name_triage (name triage), public_display_name_advisory, paid_gender_rule_v2
-- and public_profile_text_triage (name, username and profile text triage). Their first-request
-- rule only matches earlybird:<order>, so a replacement request (earlybird:<order>.rN, created by
-- create_or_replay_earlybird_fulfillment_request) always got all four off and ran the older
-- gender path. Order 3e8411 hit this: its first request was pinned on, its .r1 replacement was
-- pinned off and left 65 of 73 public mutuals with unresolved gender.
-- The feature markers (20261207030000, 20261208000500) already copy the first request's value
-- into a replacement. This applies the same rule to the four gender pins:
--   * The first-request rule is unchanged, and it still leaves all four off for a .rN key.
--   * A .rN request then copies the four values of earlybird:<order> for the same user, under the
--     same base conditions as the feature markers: v2 production paid order on
--     ai-stage-policy-v2.11 with ai-scheduler-v1, paid and not refunded.
--   * Rows that already exist keep their values; the pins stay immutable on UPDATE.
-- Every paid worker revision already reads these four keys from the runtime policy.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    v_target CONSTANT regprocedure := 'public.pin_original_paid_public_display_name_triage()'::regprocedure;
    v_definition text := pg_catalog.pg_get_functiondef(v_target);
    v_anchor CONSTANT text := $old$        ) INTO NEW.public_profile_text_triage;
    END IF;

    NEW.feature_thinking_low := false;$old$;
    v_replacement CONSTANT text := $new$        ) INTO NEW.public_profile_text_triage;
    END IF;

    -- A replacement request (earlybird:<order>.rN) inherits the first request's gender pins.
    -- Keep this block after the four first-request blocks: those cast substring(key FROM 11)
    -- without FOR 36, which is safe only because a .rN key leaves the first of them off.
    IF NEW.pipeline_version='v2' AND NEW.plan_access_mode_snapshot='production'
       AND NEW.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
       AND NEW.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
       AND NEW.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.r[0-9]{1,3}$' THEN
        SELECT COALESCE(pg_catalog.bool_or(original.public_display_name_triage), false),
               COALESCE(pg_catalog.bool_or(original.public_display_name_advisory), false),
               COALESCE(pg_catalog.bool_or(original.paid_gender_rule_v2), false),
               COALESCE(pg_catalog.bool_or(original.public_profile_text_triage), false)
          INTO NEW.public_display_name_triage, NEW.public_display_name_advisory,
               NEW.paid_gender_rule_v2, NEW.public_profile_text_triage
        FROM public.earlybird_orders paid
        JOIN public.analysis_requests original
          ON (original.user_id,original.idempotency_key)=(NEW.user_id,'earlybird:'||paid.id::text)
        WHERE paid.id=substring(NEW.idempotency_key FROM 11 FOR 36)::uuid
          AND (paid.user_id,paid.preflight_id,paid.plan_id)=(NEW.user_id,NEW.preflight_id,NEW.selected_plan_id_snapshot)
          AND paid.status IN ('paid','analysis_in_progress') AND paid.result_request_id IS NULL
          AND NOT paid.operator_paid_checkout_pilot
          AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE (event.order_id,event.payment_id,event.product_id,event.amount_krw)=
                    (paid.id,paid.payment_id,paid.expected_groble_product_id,paid.actual_amount_krw)
                AND (event.event_type,event.disposition)=('payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event WHERE event.payment_id=paid.payment_id
              AND (event.event_type IN ('payment.refunded','payment.cancel_requested')
                   OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0));
    END IF;

    NEW.feature_thinking_low := false;$new$;
    v_occurrences integer;
BEGIN
    IF pg_catalog.strpos(v_definition, 'bool_or(original.public_display_name_triage)') > 0 THEN
        RAISE EXCEPTION 'ANALYSIS_V2_SUCCESSOR_GENDER_PINS_ALREADY_PATCHED';
    END IF;
    v_occurrences := (
        pg_catalog.length(v_definition)
        - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
    ) / pg_catalog.length(v_anchor);
    IF v_occurrences <> 1 THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_SUCCESSOR_GENDER_PINS_ANCHOR_MISMATCH',
            DETAIL = 'found ' || v_occurrences::text;
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_anchor, v_replacement);
END;
$migration$;

-- CREATE OR REPLACE keeps the owner and grants; restate the original's ACL anyway.
REVOKE ALL ON FUNCTION public.pin_original_paid_public_display_name_triage()
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
