-- Profile-text gender rules, pinned per paid order like the subject screen (20261208000500).
-- A flagged request's profile stage applies two text rules after featureAnalysis:
--   * Korean female given name: a public account whose display name is only a listed Korean
--     female given name (optionally after a surname) becomes a verified woman when it is still
--     unresolved after the resolver, no stage (triage, features, resolver) read it as male, and
--     it is not an official, business or pet account. Its row says classification_source
--     'display_name', with baseline = terminal = verified_female.
--   * Pet subject needs profile text: a screened pet subject stands only when the username,
--     display name or bio shows a pet. Otherwise the outcome carries
--     "nonpersonalSubjectOverride":"pet_without_profile_text" and the account is read as a
--     person's; analysis_v2_outcome_nonpersonal_subject (gate, review and audit) honours it.
-- The worker reads "profileTextGenderRule":"korean-name-pet-text-v1" from the runtime policy.
-- Flagging follows the other markers:
--   * The first request of an order (idempotency key earlybird:<order>) is flagged when the
--     order was paid inside [profile_text_gender_rule_starts_at, profile_text_gender_rule_ends_at).
--   * A successor request of the same order (earlybird:<order>.rN) copies the first request's
--     marker, so a replacement keeps the semantics its first request was admitted with.
--   * Both restate the base conditions of the other markers: v2 production paid order on
--     ai-stage-policy-v2.11 with ai-scheduler-v1, paid and not refunded.
-- The flag stays off until an operator sets profile_text_gender_rule_starts_at, after every
-- worker revision that serves paid traffic reads "profileTextGenderRule"; older revisions
-- reject the unknown runtime key.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- analysis_requests first, as in 20261208165000: a paid insert holds it and then reads the
-- rollout row from the pin trigger. Feature rows are written after the request row is read.
LOCK TABLE public.analysis_requests, public.analysis_v2_display_name_triage_rollout,
    public.analysis_v2_candidate_feature_rows
    IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.analysis_v2_display_name_triage_rollout
    ADD COLUMN profile_text_gender_rule_starts_at timestamptz,
    ADD COLUMN profile_text_gender_rule_ends_at timestamptz,
    ADD CONSTRAINT analysis_v2_profile_text_gender_rule_window_check
        CHECK (profile_text_gender_rule_starts_at IS NULL OR profile_text_gender_rule_ends_at IS NULL
            OR profile_text_gender_rule_ends_at > profile_text_gender_rule_starts_at);
ALTER TABLE public.analysis_requests
    ADD COLUMN profile_text_gender_rule boolean NOT NULL DEFAULT false;

-- A display-name woman is settled at the baseline, so terminal = baseline = verified_female and
-- the resolution-change check is unchanged. The constraint stays NOT VALID as before.
ALTER TABLE public.analysis_v2_candidate_feature_rows
    DROP CONSTRAINT analysis_v2_candidate_feature_classification_source_check,
    ADD CONSTRAINT analysis_v2_candidate_feature_classification_source_check CHECK (
        classification_source = ANY (ARRAY['triage', 'feature', 'gender_resolution', 'unknown', 'unavailable'])
        OR classification_source = 'manual_review'
        OR (classification_source = 'display_name'
            AND terminal_classification = 'verified_female'
            AND baseline_classification = 'verified_female'
            AND feature_operation_key IS NOT NULL)
    ) NOT VALID;

-- Patch the live bodies in place. Each anchor must occur exactly once, and no target may
-- already name the new marker, so a partial or repeated apply aborts.
CREATE TEMPORARY TABLE profile_text_gender_rule_patches (
    target regprocedure NOT NULL,
    ordinal integer NOT NULL,
    marker text NOT NULL,
    old_text text NOT NULL,
    new_text text NOT NULL,
    PRIMARY KEY (target, ordinal)
) ON COMMIT DROP;

INSERT INTO profile_text_gender_rule_patches (target, ordinal, marker, old_text, new_text) VALUES
    ('public.pin_original_paid_public_display_name_triage()'::regprocedure, 1, 'profile_text_gender_rule',
     $old$           OR NEW.feature_feed_media_low IS DISTINCT FROM OLD.feature_feed_media_low THEN$old$,
     $new$           OR NEW.feature_feed_media_low IS DISTINCT FROM OLD.feature_feed_media_low
           OR NEW.profile_text_gender_rule IS DISTINCT FROM OLD.profile_text_gender_rule THEN$new$),
    ('public.pin_original_paid_public_display_name_triage()'::regprocedure, 2, 'profile_text_gender_rule',
     $old$        ) INTO NEW.feature_feed_media_low;
    END IF;
    RETURN NEW;$old$,
     $new$        ) INTO NEW.feature_feed_media_low;
    END IF;

    NEW.profile_text_gender_rule := false;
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
                      WHERE rollout.singleton AND rollout.profile_text_gender_rule_starts_at<=statement_timestamp()
                        AND paid.paid_at>=rollout.profile_text_gender_rule_starts_at
                        AND (rollout.profile_text_gender_rule_ends_at IS NULL
                             OR paid.paid_at<rollout.profile_text_gender_rule_ends_at))
                  ELSE EXISTS (SELECT FROM public.analysis_requests original
                      WHERE (original.user_id,original.idempotency_key)=(NEW.user_id,'earlybird:'||paid.id::text)
                        AND original.profile_text_gender_rule)
              END
        ) INTO NEW.profile_text_gender_rule;
    END IF;
    RETURN NEW;$new$),
    ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)'::regprocedure, 1, 'profile_text_gender_rule',
     $old$      || CASE WHEN r.feature_feed_media_low
                THEN '{"featureFeedMediaResolution":"LOW"}'::jsonb ELSE '{}'::jsonb END
$old$,
     $new$      || CASE WHEN r.feature_feed_media_low
                THEN '{"featureFeedMediaResolution":"LOW"}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN r.profile_text_gender_rule
                THEN '{"profileTextGenderRule":"korean-name-pet-text-v1"}'::jsonb ELSE '{}'::jsonb END
$new$),
    ('public.analysis_v2_outcome_nonpersonal_subject(jsonb)'::regprocedure, 1, 'nonpersonalSubjectOverride',
     $old$      AND (p_outcome->'feature'->'features'->'evidenceSelectionIds'->'subjectKind'->0) IS NOT NULL;$old$,
     $new$      AND (p_outcome->'feature'->'features'->'evidenceSelectionIds'->'subjectKind'->0) IS NOT NULL
      AND p_outcome->'nonpersonalSubjectOverride' IS NULL;$new$),
    ('public.assemble_analysis_order_audit_bundle(uuid)'::regprocedure, 1, $m$classification_source = 'display_name'$m$,
     $old$feature.gender_resolution_status, feature.classification_source) END,$old$,
     $new$CASE WHEN feature.classification_source = 'display_name' THEN 'display_name'
                        ELSE feature.gender_resolution_status END, feature.classification_source) END,$new$);

DO $migration$
DECLARE
    v_target regprocedure;
    v_patch record;
    v_definition text;
    v_occurrences integer;
BEGIN
    FOR v_target IN SELECT DISTINCT target FROM profile_text_gender_rule_patches LOOP
        v_definition := pg_catalog.pg_get_functiondef(v_target);
        IF EXISTS (SELECT FROM profile_text_gender_rule_patches p
                   WHERE p.target = v_target AND pg_catalog.strpos(v_definition, p.marker) > 0) THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_PROFILE_TEXT_GENDER_RULE_ALREADY_PATCHED',
                DETAIL = v_target::text;
        END IF;
        FOR v_patch IN
            SELECT old_text, new_text FROM profile_text_gender_rule_patches
            WHERE target = v_target ORDER BY ordinal
        LOOP
            v_occurrences := (
                pg_catalog.length(v_definition)
                - pg_catalog.length(pg_catalog.replace(v_definition, v_patch.old_text, ''))
            ) / pg_catalog.length(v_patch.old_text);
            IF v_occurrences <> 1 THEN
                RAISE EXCEPTION USING
                    MESSAGE = 'ANALYSIS_V2_PROFILE_TEXT_GENDER_RULE_ANCHOR_MISMATCH',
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
REVOKE ALL ON FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_ai_runtime_policy_v1(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.analysis_v2_outcome_nonpersonal_subject(jsonb)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assemble_analysis_order_audit_bundle(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assemble_analysis_order_audit_bundle(uuid) TO service_role;

DROP TRIGGER pin_original_paid_public_display_name_triage ON public.analysis_requests;
CREATE TRIGGER pin_original_paid_public_display_name_triage
    BEFORE INSERT OR UPDATE OF public_display_name_triage, public_display_name_advisory, paid_gender_rule_v2,
        public_profile_text_triage, feature_thinking_low, feature_subject_screen, feature_feed_media_low,
        profile_text_gender_rule
    ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();

COMMIT;
