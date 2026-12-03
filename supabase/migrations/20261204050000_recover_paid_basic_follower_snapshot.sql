BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- This order's original paid admission saw 339 followers and 338 following.
-- Checkout counters are historical and the 99% coverage gate is unchanged.
CREATE FUNCTION public.earlybird_paid_basic_standalone_follower_recovery(
    p_paid_at timestamptz, p_plan text, p_checkout_followers integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT p_plan = 'basic' AND p_checkout_followers = 338
      AND p_paid_at >= timestamptz '2026-12-03 00:41:23+09'
      AND p_paid_at < timestamptz '2026-12-03 00:41:24+09';
$$;
REVOKE ALL ON FUNCTION public.earlybird_paid_basic_standalone_follower_recovery(timestamptz,text,integer)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_follower_recovery_scope_attempts(timestamptz,text,integer,integer,integer,timestamptz,boolean)',
         $old$(timestamptz '2026-12-03 04:43:22+09','basic',3900,384,214,3,timestamptz '2026-12-03 18:23:18+09',true)$old$,
         $new$(timestamptz '2026-12-03 04:43:22+09','basic',3900,384,214,3,timestamptz '2026-12-03 18:23:18+09',true),
        (timestamptz '2026-12-03 00:41:23+09','basic',3900,338,337,4,timestamptz '2026-12-03 02:13:02+09',false)$new$),
        ('public.earlybird_follower_recovery_admitted_following(timestamptz,text,integer)',
         $old$ELSE p_checkout_following$old$,
         $new$WHEN p_checkout_following = 337
         AND public.earlybird_paid_basic_standalone_follower_recovery(p_paid_at,p_plan,338) THEN 338
        ELSE p_checkout_following$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND preflight.admission_target_followers_count = paid.target_followers_count$old$,
         $new$AND (
            scope.follower_completion AND public.earlybird_paid_basic_standalone_follower_recovery(
              paid.paid_at,paid.plan_id,paid.target_followers_count)
              AND (preflight.target_followers_count,preflight.admission_target_followers_count) = (339,339)
            OR preflight.admission_target_followers_count = paid.target_followers_count
              AND NOT public.earlybird_paid_basic_standalone_follower_recovery(
                paid.paid_at,paid.plan_id,paid.target_followers_count)
          )$new$),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$CASE WHEN scope.variant IS NOT NULL AND paid.paid_at >= timestamptz '2026-12-03 02:51:55+09'$old$,
         $new$CASE WHEN scope.variant IS NOT NULL
                    AND public.earlybird_paid_basic_standalone_follower_recovery(
                      paid.paid_at,paid.plan_id,paid.target_followers_count)
                    THEN 'apify/instagram-followers-following-scraper'
                    WHEN scope.variant IS NOT NULL AND paid.paid_at >= timestamptz '2026-12-03 02:51:55+09'$new$),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$('followers', paid.target_followers_count, NULL::text),
            ('followers', paid.target_followers_count, 'relationship-incomplete-replacement-v1'),$old$,
         $new$('followers', CASE WHEN public.earlybird_paid_basic_standalone_follower_recovery(
              paid.paid_at,paid.plan_id,paid.target_followers_count) THEN 339 ELSE paid.target_followers_count END, NULL::text),
            ('followers', CASE WHEN public.earlybird_paid_basic_standalone_follower_recovery(
              paid.paid_at,paid.plan_id,paid.target_followers_count) THEN 339 ELSE paid.target_followers_count END,
              'relationship-incomplete-replacement-v1'),$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$THEN '{"allowRelationshipIncompleteReplacement":true}'::jsonb ELSE '{}'::jsonb END;$old$,
         $new$THEN '{"allowRelationshipIncompleteReplacement":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN p_job_key = 'track:relationships:collect' AND p_operation_key LIKE 'relationship-followers:%'
        AND EXISTS (
            SELECT FROM public.earlybird_relationship_evidence_recoveries scope
            JOIN public.earlybird_paid_checkpoint_recovery_enrollments enrollment
              ON (enrollment.order_id,enrollment.source_request_id,enrollment.queued_at) =
                 (scope.order_id,scope.source_request_id,scope.queued_at)
            JOIN public.earlybird_orders paid ON paid.id = scope.order_id
            WHERE scope.source_request_id = p_source_request_id AND scope.follower_completion
              AND public.earlybird_paid_basic_standalone_follower_recovery(
                paid.paid_at,paid.plan_id,paid.target_followers_count)
        ) THEN '{"allowStandaloneFollowerSupplement":true}'::jsonb ELSE '{}'::jsonb END;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$WHERE pair.request_id = p_request_id
                ) AND (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)$old$,
         $new$WHERE pair.request_id = p_request_id
                ) AND NOT public.earlybird_paid_basic_standalone_follower_recovery(
                    paid.paid_at,paid.plan_id,paid.target_followers_count)
                  AND (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$AND prior.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                  )
            )))
    ) THEN RAISE EXCEPTION 'PAID_FOLLOWER_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;$old$,
         $new$AND prior.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                  )
                UNION ALL
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    lower(paid.target_instagram_id),'followers',339,'basic',
                    'relationship-paid-follower-standalone-v1') binding
                WHERE public.earlybird_paid_basic_standalone_follower_recovery(
                        paid.paid_at,paid.plan_id,paid.target_followers_count)
                  AND (paid.target_following_count,paid.actual_amount_krw) = (337,3900)
                  AND (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)
                  AND (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) =
                      ('apify','nologin/instagram-followers-scraper','secondary',0.4437)
                  AND paid.concierge_apify_credential_slot = p_credential_slot
                  AND 2 = (
                    SELECT count(*) FROM (VALUES
                      (NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
                      ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper')
                    ) expected(variant,actor)
                    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                      lower(paid.target_instagram_id),'followers',339,'basic',expected.variant) source_key
                    JOIN public.analysis_v2_recovery_provider_run_adoptions adoption
                      ON (adoption.request_id,adoption.job_key,adoption.operation_key,adoption.destination_input_hash) =
                         (p_request_id,p_job_key,source_key.operation_key,source_key.input_hash)
                    JOIN public.analysis_v2_provider_runs prior
                      ON (prior.request_id,prior.job_key,prior.operation_key,prior.run_id) =
                         (adoption.source_request_id,adoption.source_job_key,adoption.source_operation_key,adoption.source_run_id)
                    WHERE adoption.source_request_id = scope.source_request_id
                      AND (prior.logical_provider,prior.actor_id,prior.credential_slot,prior.status) =
                          ('apify',expected.actor,'secondary','succeeded')
                      AND prior.actual_usage_usd IS NOT NULL AND prior.usage_reconciled_at IS NOT NULL
                  )
            )))
    ) THEN RAISE EXCEPTION 'PAID_FOLLOWER_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_BASIC_STANDALONE_FOLLOWER_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
