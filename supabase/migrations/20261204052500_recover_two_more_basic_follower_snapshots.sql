BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- The original 00:41 recovery used the admission count rather than checkout.
-- The two added orders have matching checkout and admission counts.
CREATE FUNCTION public.earlybird_paid_basic_standalone_admitted_followers(
    p_paid_at timestamptz, p_plan text, p_checkout_followers integer
) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT scoped.admitted_followers
    FROM (VALUES
        (timestamptz '2026-12-03 00:41:23+09',338,339),
        (timestamptz '2026-12-03 00:43:42+09',363,363),
        (timestamptz '2026-12-03 00:49:08+09',358,358)
    ) AS scoped(paid_from,checkout_followers,admitted_followers)
    WHERE p_plan = 'basic' AND p_checkout_followers = scoped.checkout_followers
      AND p_paid_at >= scoped.paid_from AND p_paid_at < scoped.paid_from + interval '1 second';
$$;
REVOKE ALL ON FUNCTION public.earlybird_paid_basic_standalone_admitted_followers(timestamptz,text,integer)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.earlybird_paid_basic_standalone_follower_recovery(
    p_paid_at timestamptz, p_plan text, p_checkout_followers integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT public.earlybird_paid_basic_standalone_admitted_followers(p_paid_at,p_plan,p_checkout_followers) IS NOT NULL;
$$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_follower_recovery_scope_attempts(timestamptz,text,integer,integer,integer,timestamptz,boolean)',
         $old$(timestamptz '2026-12-03 00:41:23+09','basic',3900,338,337,4,timestamptz '2026-12-03 02:13:02+09',false)$old$,
         $new$(timestamptz '2026-12-03 00:41:23+09','basic',3900,338,337,4,timestamptz '2026-12-03 02:13:02+09',false),
        (timestamptz '2026-12-03 00:43:42+09','basic',3900,363,263,3,timestamptz '2026-12-03 02:23:02+09',true),
        (timestamptz '2026-12-03 00:49:08+09','basic',3900,358,331,4,timestamptz '2026-12-03 02:42:53+09',true)$new$, 1),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND (preflight.target_followers_count,preflight.admission_target_followers_count) = (339,339)$old$,
         $new$AND preflight.target_followers_count = preflight.admission_target_followers_count
              AND preflight.admission_target_followers_count =
                  public.earlybird_paid_basic_standalone_admitted_followers(
                    paid.paid_at,paid.plan_id,paid.target_followers_count)$new$, 1),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$CASE WHEN public.earlybird_paid_basic_standalone_follower_recovery(
              paid.paid_at,paid.plan_id,paid.target_followers_count) THEN 339 ELSE paid.target_followers_count END$old$,
         $new$COALESCE(public.earlybird_paid_basic_standalone_admitted_followers(
              paid.paid_at,paid.plan_id,paid.target_followers_count),paid.target_followers_count)$new$, 2),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$SELECT FROM public.earlybird_following_recovery_provider_key(
                    lower(paid.target_instagram_id),'followers',339,'basic',
                    'relationship-paid-follower-standalone-v1') binding$old$,
         $new$SELECT FROM public.earlybird_paid_basic_standalone_admitted_followers(
                    paid.paid_at,paid.plan_id,paid.target_followers_count) AS admitted(followers)
                CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                    lower(paid.target_instagram_id),'followers',admitted.followers,'basic',
                    'relationship-paid-follower-standalone-v1') binding$new$, 1),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$AND (paid.target_following_count,paid.actual_amount_krw) = (337,3900)
                  AND (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)
                  AND (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) =
                      ('apify','nologin/instagram-followers-scraper','secondary',0.4437)$old$,
         $new$AND paid.actual_amount_krw = 3900
                  AND (paid.target_followers_count,paid.target_following_count) IN ((338,337),(363,263),(358,331))
                  AND (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)
                  AND (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) =
                      ('apify','nologin/instagram-followers-scraper','secondary',admitted.followers * 0.0013 + 0.003)$new$, 1),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$lower(paid.target_instagram_id),'followers',339,'basic',expected.variant) source_key$old$,
         $new$lower(paid.target_instagram_id),'followers',admitted.followers,'basic',expected.variant) source_key$new$, 1)
    ) AS patches(signature,before_text,after_text,expected_count) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> patch.expected_count + 1
        THEN RAISE EXCEPTION 'PAID_TWO_BASIC_FOLLOWER_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
