BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_follower_recovery_scope_attempts(timestamptz,text,integer,integer,integer,timestamptz,boolean)',
         $old$(timestamptz '2026-12-03 00:25:43+09','basic',3900,206,195,4,timestamptz '2026-12-03 01:38:02+09',false)$old$,
         $new$(timestamptz '2026-12-03 00:25:43+09','basic',3900,206,195,4,timestamptz '2026-12-03 01:38:02+09',false),
        (timestamptz '2026-12-03 02:51:55+09','basic',3900,297,306,4,timestamptz '2026-12-03 11:53:19+09',true),
        (timestamptz '2026-12-03 05:07:38+09','plus',10900,864,497,4,timestamptz '2026-12-03 18:35:14+09',false),
        (timestamptz '2026-12-03 13:05:10+09','basic',3900,150,183,3,timestamptz '2026-12-03 22:03:56+09',true),
        (timestamptz '2026-12-03 13:39:48+09','basic',3900,321,241,3,timestamptz '2026-12-03 22:48:27+09',false)$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND paid.plan_id IN ('basic', 'standard') AND NOT paid.operator_paid_checkout_pilot$old$,
         $new$AND (paid.plan_id IN ('basic', 'standard') OR (scope.follower_completion AND paid.plan_id = 'plus'))
          AND NOT paid.operator_paid_checkout_pilot$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND failure.created_at < timestamptz '2026-12-03 01:51:31+09'$old$,
         $new$AND (scope.follower_completion OR failure.created_at < timestamptz '2026-12-03 01:51:31+09')$new$),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$SELECT 'track:relationships:collect' AS job_key, 'scraping_solutions/instagram-scraper-followers-following-no-cookies' AS actor_id,
               binding.operation_key, binding.input_hash$old$,
         $new$SELECT 'track:relationships:collect' AS job_key,
               CASE WHEN scope.variant IS NOT NULL AND paid.paid_at >= timestamptz '2026-12-03 02:51:55+09'
                    THEN 'nologin/instagram-followers-scraper'
                    ELSE 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
               END AS actor_id,
               binding.operation_key, binding.input_hash$new$)
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_NOLOGIN_FOLLOWER_RECOVERY_ROUTINE_DRIFT %', patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
