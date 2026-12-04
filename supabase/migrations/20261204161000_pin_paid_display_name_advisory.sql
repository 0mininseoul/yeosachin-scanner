BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Keep the correction off until the worker understands the new runtime marker.
ALTER TABLE public.analysis_v2_display_name_triage_rollout
    ADD COLUMN advisory_starts_at timestamptz;
ALTER TABLE public.analysis_requests
    ADD COLUMN public_display_name_advisory boolean NOT NULL DEFAULT false;

DO $migration$
DECLARE
    definition text;
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.pin_original_paid_public_display_name_triage()',
         $old$        IF NEW.public_display_name_triage IS DISTINCT FROM OLD.public_display_name_triage THEN$old$,
         $new$        IF NEW.public_display_name_triage IS DISTINCT FROM OLD.public_display_name_triage
           OR NEW.public_display_name_advisory IS DISTINCT FROM OLD.public_display_name_advisory THEN$new$),
        ('public.pin_original_paid_public_display_name_triage()',
         $old$        ) INTO NEW.public_display_name_triage;
    END IF;
    RETURN NEW;$old$,
         $new$        ) INTO NEW.public_display_name_triage;
    END IF;

    NEW.public_display_name_advisory := false;
    IF NEW.public_display_name_triage THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_display_name_triage_rollout rollout
            JOIN public.earlybird_orders paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
            WHERE rollout.singleton AND rollout.advisory_starts_at <= statement_timestamp()
              AND paid.paid_at >= rollout.advisory_starts_at
        ) INTO NEW.public_display_name_advisory;
    END IF;
    RETURN NEW;$new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN r.public_display_name_advisory
                THEN '{"publicDisplayNameAdvisory":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'ANALYSIS_V2_DISPLAY_NAME_ADVISORY_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$migration$;

DROP TRIGGER pin_original_paid_public_display_name_triage ON public.analysis_requests;
CREATE TRIGGER pin_original_paid_public_display_name_triage
    BEFORE INSERT OR UPDATE OF public_display_name_triage, public_display_name_advisory
    ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();

COMMIT;
