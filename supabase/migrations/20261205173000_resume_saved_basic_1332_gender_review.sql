BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Reuse the signed review for the one verified Basic order with 53 detailed
-- candidates, two completed profile batches and the ordinary 55% floor.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    END INTO STRICT selected FROM public.earlybird_orders o$old$,
         $new$        WHEN o.paid_at>=timestamptz '2026-12-03 13:32:32+09' AND o.paid_at<timestamptz '2026-12-03 13:32:33+09'
             AND (p_revision,p_bundle_version)=(1,3) THEN 53
    END INTO STRICT selected FROM public.earlybird_orders o$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         'WHEN 118 THEN 65 WHEN 107 THEN 59 END;',
         'WHEN 118 THEN 65 WHEN 107 THEN 59 WHEN 53 THEN 30 END;'),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$               AND o.paid_at < timestamp with time zone '2026-12-05 16:01:11+09'))$old$,
         $new$               AND o.paid_at < timestamp with time zone '2026-12-05 16:01:11+09')
           OR (o.paid_at >= timestamp with time zone '2026-12-03 13:32:32+09'
               AND o.paid_at < timestamp with time zone '2026-12-03 13:32:33+09'
               AND (p_revision,p_bundle_version)=(1,3)))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$    ELSIF paid.paid_at < timestamp with time zone '2026-12-05 13:36:50+09' THEN$old$,
         $new$    ELSIF paid.paid_at>=timestamptz '2026-12-03 13:32:32+09' AND paid.paid_at<timestamptz '2026-12-03 13:32:33+09' THEN
        selected_count := 53;
        publication_floor := 30;
    ELSIF paid.paid_at < timestamp with time zone '2026-12-05 13:36:50+09' THEN$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         '<> (CASE WHEN selected_count IN (118, 107) THEN 4 ELSE 3 END)',
         '<> (CASE WHEN selected_count IN (118, 107) THEN 4 WHEN selected_count=53 THEN 2 ELSE 3 END)')
    ) AS patches(signature, old_text, new_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.old_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1332_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.old_text,patch.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
