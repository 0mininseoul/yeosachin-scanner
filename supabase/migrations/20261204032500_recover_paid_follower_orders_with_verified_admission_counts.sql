BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Checkout and the consumed admission are separate observations. These two
-- orders keep the checkout snapshot and use the exact original admission count
-- that bounded the already-settled following collection.
CREATE FUNCTION public.earlybird_follower_recovery_admitted_following(
    p_paid_at timestamptz, p_plan text, p_checkout_following integer
) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE
        WHEN p_plan = 'basic' AND p_checkout_following = 296
         AND p_paid_at >= timestamptz '2026-12-03 00:30:07+09'
         AND p_paid_at < timestamptz '2026-12-03 00:30:08+09' THEN 297
        WHEN p_plan = 'basic' AND p_checkout_following = 214
         AND p_paid_at >= timestamptz '2026-12-03 04:43:22+09'
         AND p_paid_at < timestamptz '2026-12-03 04:43:23+09' THEN 213
        ELSE p_checkout_following
    END;
$$;
REVOKE ALL ON FUNCTION public.earlybird_follower_recovery_admitted_following(timestamptz,text,integer)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_follower_recovery_scope_attempts(timestamptz,text,integer,integer,integer,timestamptz,boolean)',
         $old$(timestamptz '2026-12-03 13:39:48+09','basic',3900,321,241,3,timestamptz '2026-12-03 22:48:27+09',false)$old$,
         $new$(timestamptz '2026-12-03 13:39:48+09','basic',3900,321,241,3,timestamptz '2026-12-03 22:48:27+09',false),
        (timestamptz '2026-12-03 00:30:07+09','basic',3900,283,296,3,timestamptz '2026-12-03 01:48:27+09',false),
        (timestamptz '2026-12-03 04:43:22+09','basic',3900,384,214,3,timestamptz '2026-12-03 18:23:18+09',true)$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND preflight.admission_target_following_count = paid.target_following_count$old$,
         $new$AND preflight.admission_target_following_count =
              CASE WHEN scope.follower_completion THEN public.earlybird_follower_recovery_admitted_following(
                paid.paid_at,paid.plan_id,paid.target_following_count
              ) ELSE paid.target_following_count END
          AND (preflight.admission_target_following_count = paid.target_following_count
               OR preflight.target_following_count = preflight.admission_target_following_count)$new$),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$('following', paid.target_following_count, NULL::text)$old$,
         $new$('following',
                public.earlybird_follower_recovery_admitted_following(paid.paid_at,paid.plan_id,paid.target_following_count),
                NULL::text)$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_FOLLOWER_ADMITTED_COUNT_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
