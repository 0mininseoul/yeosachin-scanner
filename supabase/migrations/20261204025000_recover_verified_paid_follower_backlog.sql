BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_follower_recovery_scope_attempts(
    p_paid_at timestamptz, p_plan text, p_amount integer, p_followers integer, p_following integer,
    p_failed_at timestamptz DEFAULT NULL, p_no_posts boolean DEFAULT NULL
) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT scope.attempts FROM (VALUES
        (timestamptz '2026-12-03 00:27:29+09','basic',3900,392,224,4,timestamptz '2026-12-03 01:38:44+09',false),
        (timestamptz '2026-12-02 17:17:15+09','basic',3900,298,308,3,timestamptz '2026-12-02 18:25:26+09',false),
        (timestamptz '2026-12-02 18:50:48+09','basic',3900,193,343,4,timestamptz '2026-12-02 19:59:30+09',true),
        (timestamptz '2026-12-02 19:50:00+09','basic',3900,83,87,4,timestamptz '2026-12-02 20:37:58+09',true),
        (timestamptz '2026-12-02 22:14:31+09','basic',3900,31,202,4,timestamptz '2026-12-02 22:43:10+09',true),
        (timestamptz '2026-12-02 23:48:58+09','standard',6900,628,621,4,timestamptz '2026-12-03 01:09:21+09',false),
        (timestamptz '2026-12-03 00:25:43+09','basic',3900,206,195,4,timestamptz '2026-12-03 01:38:02+09',false)
    ) AS scope(paid_from,plan,amount,followers,following,attempts,failed_from,no_posts)
    WHERE p_paid_at >= scope.paid_from AND p_paid_at < scope.paid_from + interval '1 second'
      AND (p_plan,p_amount,p_followers,p_following) =
          (scope.plan,scope.amount,scope.followers,scope.following)
      AND (p_failed_at IS NULL OR (p_failed_at >= scope.failed_from
          AND p_failed_at < scope.failed_from + interval '2 seconds'))
      AND (p_no_posts IS NULL OR p_no_posts = scope.no_posts);
$$;

REVOKE ALL ON FUNCTION public.earlybird_follower_recovery_scope_attempts(timestamptz,text,integer,integer,integer,timestamptz,boolean)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.enqueue_earlybird_relationship_evidence_recovery(uuid,uuid,boolean)',
         $old$NOT p_following_completion AND paid.plan_id = 'basic' AND paid.actual_amount_krw = 3900
        AND paid.paid_at >= timestamptz '2026-12-03 00:27:29+09'
        AND paid.paid_at < timestamptz '2026-12-03 00:27:30+09'$old$,
         $new$NOT p_following_completion AND public.earlybird_follower_recovery_scope_attempts(
            paid.paid_at,paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count
        ) IS NOT NULL$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND paid.plan_id = 'basic' AND paid.actual_amount_krw = 3900
            AND paid.paid_at >= timestamptz '2026-12-03 00:27:29+09'
            AND paid.paid_at < timestamptz '2026-12-03 00:27:30+09'
            AND failure.created_at >= timestamptz '2026-12-03 01:38:44+09'
            AND failure.created_at < timestamptz '2026-12-03 01:38:46+09'$old$,
         $new$AND public.earlybird_follower_recovery_scope_attempts(
                paid.paid_at,paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count,
                failure.created_at
            ) IS NOT NULL$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         'relations.attempt_count = CASE WHEN scope.following_completion OR scope.follower_completion THEN 4 ELSE 1 END',
         $new$relations.attempt_count = CASE WHEN scope.follower_completion
              THEN public.earlybird_follower_recovery_scope_attempts(
                paid.paid_at,paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count
              )
              WHEN scope.following_completion THEN 4 ELSE 1 END$new$),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$WHERE paid.id = p_order_id AND paid.plan_id = 'basic' AND paid.concierge_apify_credential_slot = 'secondary'
          AND (paid.target_followers_count,paid.target_following_count) = (392,224)$old$,
         $new$WHERE paid.id = p_order_id AND paid.concierge_apify_credential_slot = 'secondary'
          AND public.earlybird_follower_recovery_scope_attempts(
            paid.paid_at,paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count
          ) IS NOT NULL$new$),
        ('public.earlybird_follower_recovery_receipts(uuid,uuid,text)',
         $old$       AND (SELECT count(*) FROM settled run WHERE run.job_key = 'track:target-evidence:collect'
           AND run.operation_key LIKE 'target-comments:%' AND run.actor_id = 'apify/instagram-comment-scraper') = 1
       AND (SELECT count(*) FROM settled run WHERE run.job_key = 'track:target-evidence:collect'
           AND run.operation_key LIKE 'target-likers:%' AND run.actor_id = 'datadoping/instagram-likes-scraper') = 1
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_request_id) = 6$old$,
         $new$       AND CASE WHEN EXISTS (
           SELECT FROM public.earlybird_orders paid
           WHERE paid.id = p_order_id AND public.earlybird_follower_recovery_scope_attempts(
             paid.paid_at,paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count,
             NULL,true
           ) IS NOT NULL
       ) THEN (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_request_id) = 4
       ELSE (SELECT count(*) FROM settled run WHERE run.job_key = 'track:target-evidence:collect'
           AND run.operation_key LIKE 'target-comments:%' AND run.actor_id = 'apify/instagram-comment-scraper') = 1
       AND (SELECT count(*) FROM settled run WHERE run.job_key = 'track:target-evidence:collect'
           AND run.operation_key LIKE 'target-likers:%' AND run.actor_id = 'datadoping/instagram-likes-scraper') = 1
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_request_id) = 6
       END$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         'p_max_charge_usd > 0 AND p_max_charge_usd <= 0.784',
         'p_max_charge_usd > 0 AND p_max_charge_usd <= least(2.4,paid.target_followers_count * 0.002)')
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_FOLLOWER_BACKLOG_ROUTINE_DRIFT %', patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
