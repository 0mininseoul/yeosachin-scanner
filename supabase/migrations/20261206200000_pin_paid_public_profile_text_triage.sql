-- Profile-text first pass for named public accounts, pinned per request like the other
-- display-name triage markers. A request gets it only when it already has paid gender rule v2
-- (and so display-name triage and advisory estimates). For such a request the worker sends a
-- named account's display name, username and profile picture together
-- (prompt 'gender-triage-name-username-profile-v1'). A "male, high" answer excludes the
-- account; anything else goes on to feature analysis. A named account without a usable
-- profile picture keeps the name-only first pass, and an unnamed account keeps the image pass.
-- Result rows keep the existing image-triage shape (one triage selection: the profile picture),
-- so no result validator changes. The triage result JSON carries evidenceBasis 'profile_text'.
-- The flag stays off until profile_text_triage_starts_at is set, after the worker that reads
-- "publicProfileTextTriage" is deployed. Requests created before that keep the current pass.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.analysis_v2_display_name_triage_rollout
    ADD COLUMN profile_text_triage_starts_at timestamptz;
ALTER TABLE public.analysis_requests
    ADD COLUMN public_profile_text_triage boolean NOT NULL DEFAULT false;

DO $migration$
DECLARE
    definition text;
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.pin_original_paid_public_display_name_triage()',
         $old$           OR NEW.paid_gender_rule_v2 IS DISTINCT FROM OLD.paid_gender_rule_v2 THEN$old$,
         $new$           OR NEW.paid_gender_rule_v2 IS DISTINCT FROM OLD.paid_gender_rule_v2
           OR NEW.public_profile_text_triage IS DISTINCT FROM OLD.public_profile_text_triage THEN$new$),
        ('public.pin_original_paid_public_display_name_triage()',
         $old$        ) INTO NEW.paid_gender_rule_v2;
    END IF;
    RETURN NEW;$old$,
         $new$        ) INTO NEW.paid_gender_rule_v2;
    END IF;

    NEW.public_profile_text_triage := false;
    IF NEW.paid_gender_rule_v2 THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.profile_text_triage_starts_at <= statement_timestamp()
              AND paid.paid_at >= rollout.profile_text_triage_starts_at
        ) INTO NEW.public_profile_text_triage;
    END IF;
    RETURN NEW;$new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN r.public_profile_text_triage
                THEN '{"publicProfileTextTriage":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_TEXT_TRIAGE_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$migration$;

DROP TRIGGER pin_original_paid_public_display_name_triage ON public.analysis_requests;
CREATE TRIGGER pin_original_paid_public_display_name_triage
    BEFORE INSERT OR UPDATE OF public_display_name_triage, public_display_name_advisory, paid_gender_rule_v2,
        public_profile_text_triage
    ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();

COMMIT;
