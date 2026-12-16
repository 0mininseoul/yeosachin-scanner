BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- Operator test orders get the customer's per-order analysis settings. The single-use
-- operator pilot (owner test checkout, operator_paid_checkout_pilot) is meant to run the
-- customer path, but the request-insert pins still skipped pilot orders: display-name
-- triage and its advisory / gender rule v2 / profile-text triage chain, the replacement
-- request's inherited gender pins, featureAnalysis LOW thinking, the business/pet subject
-- screen, feed-image LOW and the profile-text gender rule were all false for them, and the
-- relationship coverage policy reached only Pro pilot orders. The owner's Pro coupon test
-- (2026-12-16 12:15 KST) therefore ran with all of them off.
-- This migration removes those pilot exclusions, so a pilot order is pinned exactly like a
-- customer order paid at the same moment (each pin still follows its own rollout window).
-- Pins are fixed at request INSERT, so orders already created are unchanged. Auto-recovery,
-- console review eligibility and failure retention keep their own pilot rules.
-- Both functions are patched from their live definitions: md5s are pinned and each removed
-- line must match the expected number of times; any difference raises
-- OPERATOR_PILOT_PINS_DRIFT and the whole transaction rolls back. Re-running raises
-- OPERATOR_PILOT_PINS_ALREADY_APPLIED.
DO $operator_pilot_pins$
DECLARE
    v_def text;
    v_patched text;
BEGIN
    v_def := pg_get_functiondef('public.pin_original_paid_public_display_name_triage()'::regprocedure);
    IF position('operator_paid_checkout_pilot' IN v_def) = 0 THEN
        RAISE EXCEPTION 'OPERATOR_PILOT_PINS_ALREADY_APPLIED';
    END IF;
    IF md5(v_def) IS DISTINCT FROM '00b6332d235fc6d1cd7c8b5fa6035ae5'
       OR (length(v_def) - length(replace(v_def, 'operator_paid_checkout_pilot', ''))) / length('operator_paid_checkout_pilot') IS DISTINCT FROM 6
       OR (length(v_def) - length(replace(v_def, $l14$
              AND NOT paid.operator_paid_checkout_pilot$l14$, ''))) / length($l14$
              AND NOT paid.operator_paid_checkout_pilot$l14$) IS DISTINCT FROM 5
       OR (length(v_def) - length(replace(v_def, $l10$
          AND NOT paid.operator_paid_checkout_pilot$l10$, ''))) / length($l10$
          AND NOT paid.operator_paid_checkout_pilot$l10$) IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'OPERATOR_PILOT_PINS_DRIFT';
    END IF;
    v_patched := replace(replace(v_def, $l14$
              AND NOT paid.operator_paid_checkout_pilot$l14$, ''), $l10$
          AND NOT paid.operator_paid_checkout_pilot$l10$, '');
    IF position('operator_paid_checkout_pilot' IN v_patched) > 0 THEN
        RAISE EXCEPTION 'OPERATOR_PILOT_PINS_DRIFT';
    END IF;
    EXECUTE v_patched;

    v_def := pg_get_functiondef('public.pin_original_paid_relationship_coverage_policy()'::regprocedure);
    IF md5(v_def) IS DISTINCT FROM '54f2352747b5f7e96d4a550b3a91232c'
       OR (length(v_def) - length(replace(v_def, 'operator_paid_checkout_pilot', ''))) / length('operator_paid_checkout_pilot') IS DISTINCT FROM 1
       OR (length(v_def) - length(replace(v_def, $l13$
             AND (NOT paid.operator_paid_checkout_pilot OR paid.plan_id = 'pro')$l13$, ''))) / length($l13$
             AND (NOT paid.operator_paid_checkout_pilot OR paid.plan_id = 'pro')$l13$) IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'OPERATOR_PILOT_PINS_DRIFT';
    END IF;
    v_patched := replace(v_def, $l13$
             AND (NOT paid.operator_paid_checkout_pilot OR paid.plan_id = 'pro')$l13$, '');
    EXECUTE v_patched;
END;
$operator_pilot_pins$;

COMMIT;
