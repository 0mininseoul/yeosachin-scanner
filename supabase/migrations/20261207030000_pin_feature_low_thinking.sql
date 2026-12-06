-- Low-thinking feature analysis, pinned per paid order like the display-name triage markers.
-- A flagged request runs the v2.11 featureAnalysis call with thinkingLevel LOW instead of
-- HIGH. Model, prompt, schema, output limit, attempt budget, response retries and the
-- oneLineOverview repair stay v2.11; the feature operation keys of a flagged request differ
-- from HIGH keys because the identity names the thinking level.
--   * The first request of an order (idempotency key earlybird:<order>) is flagged when the
--     order was paid inside [feature_low_thinking_starts_at, feature_low_thinking_ends_at).
--   * A successor request of the same order (earlybird:<order>.rN) copies the first request's
--     marker, so a replacement of a LOW order stays LOW after the window closes and a
--     replacement of a HIGH order stays HIGH if the window later covers its paid time.
--   * Both restate the base conditions of the other markers: v2 production paid order on
--     ai-stage-policy-v2.11 with ai-scheduler-v1, paid and not refunded.
-- The worker reads "featureThinkingLevel":"LOW" from the runtime policy. A featureAnalysis
-- attempt of a flagged request that is not LOW is rejected. The flag stays off until an
-- operator sets feature_low_thinking_starts_at, after every worker revision that serves
-- paid traffic reads "featureThinkingLevel"; older revisions reject the unknown key.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.analysis_v2_display_name_triage_rollout
    ADD COLUMN feature_low_thinking_starts_at timestamptz,
    ADD COLUMN feature_low_thinking_ends_at timestamptz,
    ADD CONSTRAINT analysis_v2_feature_low_thinking_window_check
        CHECK (feature_low_thinking_starts_at IS NULL OR feature_low_thinking_ends_at IS NULL
            OR feature_low_thinking_ends_at > feature_low_thinking_starts_at);
ALTER TABLE public.analysis_requests
    ADD COLUMN feature_thinking_low boolean NOT NULL DEFAULT false;

-- Patch the live bodies in place. Each anchor must occur exactly once, and no target may
-- already name feature_thinking_low, so a partial or repeated apply aborts.
CREATE TEMPORARY TABLE feature_low_thinking_patches (
    target regprocedure NOT NULL,
    ordinal integer NOT NULL,
    old_text text NOT NULL,
    new_text text NOT NULL,
    PRIMARY KEY (target, ordinal)
) ON COMMIT DROP;

INSERT INTO feature_low_thinking_patches (target, ordinal, old_text, new_text) VALUES
    ('public.pin_original_paid_public_display_name_triage()'::regprocedure, 1,
     $old$           OR NEW.public_profile_text_triage IS DISTINCT FROM OLD.public_profile_text_triage THEN$old$,
     $new$           OR NEW.public_profile_text_triage IS DISTINCT FROM OLD.public_profile_text_triage
           OR NEW.feature_thinking_low IS DISTINCT FROM OLD.feature_thinking_low THEN$new$),
    ('public.pin_original_paid_public_display_name_triage()'::regprocedure, 2,
     $old$        ) INTO NEW.public_profile_text_triage;
    END IF;
    RETURN NEW;$old$,
     $new$        ) INTO NEW.public_profile_text_triage;
    END IF;

    NEW.feature_thinking_low := false;
    IF NEW.pipeline_version='v2' AND NEW.plan_access_mode_snapshot='production'
       AND NEW.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
       AND NEW.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
       AND NEW.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.r[0-9]{1,3})?$' THEN
        SELECT EXISTS (
            SELECT FROM public.earlybird_orders paid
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
                       OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0))
              AND CASE WHEN NEW.idempotency_key='earlybird:'||paid.id::text
                  THEN EXISTS (SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
                      WHERE rollout.singleton AND rollout.feature_low_thinking_starts_at<=statement_timestamp()
                        AND paid.paid_at>=rollout.feature_low_thinking_starts_at
                        AND (rollout.feature_low_thinking_ends_at IS NULL
                             OR paid.paid_at<rollout.feature_low_thinking_ends_at))
                  ELSE EXISTS (SELECT FROM public.analysis_requests original
                      WHERE (original.user_id,original.idempotency_key)=(NEW.user_id,'earlybird:'||paid.id::text)
                        AND original.feature_thinking_low)
              END
        ) INTO NEW.feature_thinking_low;
    END IF;
    RETURN NEW;$new$),
    ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)'::regprocedure, 1,
     $old$    FROM public.analysis_requests r$old$,
     $new$      || CASE WHEN r.feature_thinking_low
                THEN '{"featureThinkingLevel":"LOW"}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
    ('public.analysis_v2_enforce_profile_gender_plan()'::regprocedure, 1,
     $old$    IF NEW.stage = 'featureAnalysis' THEN
$old$,
     $new$    IF NEW.stage = 'featureAnalysis' THEN
        IF TG_TABLE_NAME = 'analysis_v2_ai_attempts' THEN
            IF NEW.thinking_level IS DISTINCT FROM 'LOW' AND EXISTS (
                SELECT FROM public.analysis_requests r WHERE r.id = NEW.request_id AND r.feature_thinking_low
            ) THEN RAISE EXCEPTION 'ANALYSIS_V2_FEATURE_THINKING_POLICY_DRIFT'; END IF;
        END IF;
$new$);

DO $migration$
DECLARE
    v_target regprocedure;
    v_patch record;
    v_definition text;
    v_occurrences integer;
BEGIN
    FOR v_target IN SELECT DISTINCT target FROM feature_low_thinking_patches LOOP
        v_definition := pg_catalog.pg_get_functiondef(v_target);
        IF pg_catalog.strpos(v_definition, 'feature_thinking_low') > 0 THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_FEATURE_LOW_THINKING_ALREADY_PATCHED',
                DETAIL = v_target::text;
        END IF;
        FOR v_patch IN
            SELECT old_text, new_text FROM feature_low_thinking_patches
            WHERE target = v_target ORDER BY ordinal
        LOOP
            v_occurrences := (
                pg_catalog.length(v_definition)
                - pg_catalog.length(pg_catalog.replace(v_definition, v_patch.old_text, ''))
            ) / pg_catalog.length(v_patch.old_text);
            IF v_occurrences <> 1 THEN
                RAISE EXCEPTION USING
                    MESSAGE = 'ANALYSIS_V2_FEATURE_LOW_THINKING_ANCHOR_MISMATCH',
                    DETAIL = v_target::text || ' found ' || v_occurrences::text;
            END IF;
            v_definition := pg_catalog.replace(v_definition, v_patch.old_text, v_patch.new_text);
        END LOOP;
        EXECUTE v_definition;
    END LOOP;
END;
$migration$;

-- CREATE OR REPLACE keeps the owners and grants; restate the originals' ACLs anyway.
REVOKE ALL ON FUNCTION public.pin_original_paid_public_display_name_triage()
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.analysis_v2_enforce_profile_gender_plan()
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(uuid) TO service_role;

DROP TRIGGER pin_original_paid_public_display_name_triage ON public.analysis_requests;
CREATE TRIGGER pin_original_paid_public_display_name_triage
    BEFORE INSERT OR UPDATE OF public_display_name_triage, public_display_name_advisory, paid_gender_rule_v2,
        public_profile_text_triage, feature_thinking_low
    ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();

COMMIT;
