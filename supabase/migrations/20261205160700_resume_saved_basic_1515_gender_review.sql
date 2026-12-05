BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- This signed review uses the existing exact-order recovery contract and the
-- ordinary publication threshold. Its original profile work spans four batches.
DO $migration$
DECLARE
    change record;
    definition text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    END INTO STRICT selected FROM public.earlybird_orders o$old$,
         $new$        WHEN o.paid_at>=timestamptz '2026-12-05 15:15:25+09' AND o.paid_at<timestamptz '2026-12-05 15:15:26+09' THEN 118
    END INTO STRICT selected FROM public.earlybird_orders o$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         'expected_floor := CASE selected WHEN 88 THEN 46 WHEN 89 THEN 49 END;',
         'expected_floor := CASE selected WHEN 88 THEN 46 WHEN 89 THEN 49 WHEN 118 THEN 65 END;'),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$               AND o.paid_at < timestamp with time zone '2026-12-05 13:36:50+09'))$old$,
         $new$               AND o.paid_at < timestamp with time zone '2026-12-05 13:36:50+09')
           OR (o.paid_at >= timestamp with time zone '2026-12-05 15:15:25+09'
               AND o.paid_at < timestamp with time zone '2026-12-05 15:15:26+09'))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$    ELSE
        selected_count := 89;
        publication_floor := 49;$old$,
         $new$    ELSIF paid.paid_at < timestamp with time zone '2026-12-05 13:36:50+09' THEN
        selected_count := 89;
        publication_floor := 49;
    ELSE
        selected_count := 118;
        publication_floor := 65;$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$           WHERE c.request_id = request_row.id AND c.stage_kind = 'profile_ai_batch') <> 3$old$,
         $new$           WHERE c.request_id = request_row.id AND c.stage_kind = 'profile_ai_batch')
           <> (CASE selected_count WHEN 118 THEN 4 ELSE 3 END)$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(change.signature::regprocedure);
        IF length(definition) - length(replace(definition, change.old_text, '')) <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_BASIC_1515_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
