-- Paid gender rule v2 for the automatic paid gender gate, pinned per request like the
-- display-name triage markers. It applies only to requests that keep display-name
-- estimates (public_display_name_advisory):
--   1. An unresolved account whose triage said "male, medium" counts as settled, whether the
--      triage read the display name or the images.
--   2. An unresolved public account with zero posts leaves the gate denominator
--      (the owner view still shows it in the "기타" slice).
--   3. The gate blocks when more than 30% of the remaining accounts stay unresolved.
-- Result rows and AI routing do not change. The rule stays off until
-- gender_rule_v2_starts_at is set, after the worker that reads "paidGenderRuleV2" is
-- deployed. Requests created before that keep the original 45% rule.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.analysis_v2_display_name_triage_rollout
    ADD COLUMN gender_rule_v2_starts_at timestamptz;
ALTER TABLE public.analysis_requests
    ADD COLUMN paid_gender_rule_v2 boolean NOT NULL DEFAULT false;

DO $migration$
DECLARE
    definition text;
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.pin_original_paid_public_display_name_triage()',
         $old$           OR NEW.public_display_name_advisory IS DISTINCT FROM OLD.public_display_name_advisory THEN$old$,
         $new$           OR NEW.public_display_name_advisory IS DISTINCT FROM OLD.public_display_name_advisory
           OR NEW.paid_gender_rule_v2 IS DISTINCT FROM OLD.paid_gender_rule_v2 THEN$new$),
        ('public.pin_original_paid_public_display_name_triage()',
         $old$        ) INTO NEW.public_display_name_advisory;
    END IF;
    RETURN NEW;$old$,
         $new$        ) INTO NEW.public_display_name_advisory;
    END IF;

    NEW.paid_gender_rule_v2 := false;
    IF NEW.public_display_name_advisory THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.gender_rule_v2_starts_at <= statement_timestamp()
              AND paid.paid_at >= rollout.gender_rule_v2_starts_at
        ) INTO NEW.paid_gender_rule_v2;
    END IF;
    RETURN NEW;$new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN r.paid_gender_rule_v2
                THEN '{"paidGenderRuleV2":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PAID_GENDER_RULE_V2_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$migration$;

DROP TRIGGER pin_original_paid_public_display_name_triage ON public.analysis_requests;
CREATE TRIGGER pin_original_paid_public_display_name_triage
    BEFORE INSERT OR UPDATE OF public_display_name_triage, public_display_name_advisory, paid_gender_rule_v2
    ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();

COMMIT;
