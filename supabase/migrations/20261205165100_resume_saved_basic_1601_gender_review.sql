BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Reuse the signed-review recovery flow for one Basic order at the standard
-- publication threshold. The source has 107 candidates across four batches.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    END INTO STRICT selected FROM public.earlybird_orders o$old$,
         $new$        WHEN o.paid_at>=timestamptz '2026-12-05 16:01:10+09' AND o.paid_at<timestamptz '2026-12-05 16:01:11+09' THEN 107
    END INTO STRICT selected FROM public.earlybird_orders o$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         'WHEN 118 THEN 65 END;',
         'WHEN 118 THEN 65 WHEN 107 THEN 59 END;'),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$               AND o.paid_at < timestamp with time zone '2026-12-05 15:15:26+09'))$old$,
         $new$               AND o.paid_at < timestamp with time zone '2026-12-05 15:15:26+09')
           OR (o.paid_at >= timestamp with time zone '2026-12-05 16:01:10+09'
               AND o.paid_at < timestamp with time zone '2026-12-05 16:01:11+09'))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$    ELSE
        selected_count := 118;
        publication_floor := 65;$old$,
         $new$    ELSIF paid.paid_at < timestamp with time zone '2026-12-05 15:15:26+09' THEN
        selected_count := 118;
        publication_floor := 65;
    ELSE
        selected_count := 107;
        publication_floor := 59;$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         '<> (CASE selected_count WHEN 118 THEN 4 ELSE 3 END)',
         '<> (CASE WHEN selected_count IN (118, 107) THEN 4 ELSE 3 END)')
    ) AS patches(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF length(definition) - length(replace(definition, patch.old_text, '')) <> length(patch.old_text) THEN
            RAISE EXCEPTION 'PAID_BASIC_1601_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.old_text, patch.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
