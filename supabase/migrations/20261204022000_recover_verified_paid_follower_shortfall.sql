BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.earlybird_relationship_evidence_recoveries
    ADD COLUMN follower_completion boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.earlybird_follower_recovery_receipts(p_order_id uuid, p_request_id uuid, p_profile_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH expected AS (
        SELECT 'track:relationships:collect' AS job_key, 'scraping_solutions/instagram-scraper-followers-following-no-cookies' AS actor_id,
               binding.operation_key, binding.input_hash
        FROM public.earlybird_orders paid
        CROSS JOIN LATERAL (VALUES
            ('followers', paid.target_followers_count, NULL::text),
            ('followers', paid.target_followers_count, 'relationship-incomplete-replacement-v1'),
            ('following', paid.target_following_count, NULL::text)
        ) scope(side,declared,variant)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            paid.target_instagram_id, scope.side, scope.declared, paid.plan_id, scope.variant) binding
        WHERE paid.id = p_order_id AND paid.plan_id = 'basic' AND paid.concierge_apify_credential_slot = 'secondary'
          AND (paid.target_followers_count,paid.target_following_count) = (392,224)
        UNION ALL
        SELECT 'track:target-evidence:collect','apify/instagram-profile-scraper',binding.operation_key,binding.input_hash
        FROM public.earlybird_orders paid
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('target-profile',
            ARRAY['target-profile-fresh-v1',p_profile_hash,paid.target_instagram_id]) binding
        WHERE paid.id = p_order_id
    ), settled AS (
        SELECT run.* FROM public.analysis_v2_provider_runs run
        WHERE run.request_id = p_request_id AND run.logical_provider = 'apify'
          AND run.credential_slot = 'secondary' AND run.status = 'succeeded'
          AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
          AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
    )
    SELECT (SELECT count(*) FROM expected JOIN settled run
        ON (run.job_key,run.actor_id,run.operation_key,run.input_hash) =
           (expected.job_key,expected.actor_id,expected.operation_key,expected.input_hash)) = 4
       AND (SELECT count(*) FROM settled run WHERE run.job_key = 'track:target-evidence:collect'
           AND run.operation_key LIKE 'target-comments:%' AND run.actor_id = 'apify/instagram-comment-scraper') = 1
       AND (SELECT count(*) FROM settled run WHERE run.job_key = 'track:target-evidence:collect'
           AND run.operation_key LIKE 'target-likers:%' AND run.actor_id = 'datadoping/instagram-likes-scraper') = 1
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_request_id) = 6;
$$;

REVOKE ALL ON FUNCTION public.earlybird_follower_recovery_receipts(uuid,uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.enqueue_earlybird_relationship_evidence_recovery(uuid,uuid,boolean)',
         $old$INSERT INTO public.earlybird_relationship_evidence_recoveries (order_id, source_request_id, following_completion)
    SELECT paid.id, paid.result_request_id, p_following_completion$old$,
         $new$INSERT INTO public.earlybird_relationship_evidence_recoveries (order_id, source_request_id, following_completion, follower_completion)
    SELECT paid.id, paid.result_request_id, p_following_completion,
        NOT p_following_completion AND paid.plan_id = 'basic' AND paid.actual_amount_krw = 3900
        AND paid.paid_at >= timestamptz '2026-12-03 00:27:29+09'
        AND paid.paid_at < timestamptz '2026-12-03 00:27:30+09'$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND paid.paid_at >= timestamptz '2026-12-02 00:00:00+09'
          AND paid.paid_at < timestamptz '2026-12-03 00:00:00+09'$old$,
         $new$AND (
            NOT scope.follower_completion
            AND paid.paid_at >= timestamptz '2026-12-02 00:00:00+09'
            AND paid.paid_at < timestamptz '2026-12-03 00:00:00+09'
            OR scope.follower_completion AND NOT scope.following_completion
            AND paid.plan_id = 'basic' AND paid.actual_amount_krw = 3900
            AND paid.paid_at >= timestamptz '2026-12-03 00:27:29+09'
            AND paid.paid_at < timestamptz '2026-12-03 00:27:30+09'
            AND failure.created_at >= timestamptz '2026-12-03 01:38:44+09'
            AND failure.created_at < timestamptz '2026-12-03 01:38:46+09'
          )$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND source.error_message = CASE WHEN scope.following_completion$old$,
         $new$AND source.error_message = CASE WHEN scope.following_completion OR scope.follower_completion$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND relations.attempt_count = CASE WHEN scope.following_completion$old$,
         $new$AND relations.attempt_count = CASE WHEN scope.following_completion OR scope.follower_completion$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$              scope.following_completion AND public.earlybird_following_recovery_receipts(paid.id,source.id,profile.input_hash)
              OR NOT scope.following_completion AND$old$,
         $new$              scope.following_completion AND public.earlybird_following_recovery_receipts(paid.id,source.id,profile.input_hash)
              OR scope.follower_completion AND public.earlybird_follower_recovery_receipts(paid.id,source.id,profile.input_hash)
              OR NOT scope.following_completion AND NOT scope.follower_completion AND$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$        AND p_operation_key LIKE 'relationship-following:%'
        AND EXISTS (SELECT FROM public.earlybird_relationship_evidence_recoveries scope$old$,
         $new$        AND EXISTS (SELECT FROM public.earlybird_relationship_evidence_recoveries scope$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$WHERE scope.source_request_id = p_source_request_id AND scope.following_completion)$old$,
         $new$WHERE scope.source_request_id = p_source_request_id AND (
                scope.following_completion AND p_operation_key LIKE 'relationship-following:%'
                OR scope.follower_completion AND p_operation_key LIKE 'relationship-followers:%'
            ))$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    IF EXISTS (
        SELECT FROM public.analysis_v2_provider_runs prior
        WHERE prior.request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)$old$,
         $new$    IF EXISTS (
        SELECT FROM public.earlybird_relationship_evidence_recoveries scope
        JOIN public.earlybird_paid_checkpoint_recovery_enrollments enrollment
          ON (enrollment.order_id,enrollment.source_request_id,enrollment.queued_at) =
             (scope.order_id,scope.source_request_id,scope.queued_at)
        JOIN public.earlybird_orders paid ON paid.id = scope.order_id
        WHERE paid.result_request_id = p_request_id AND scope.follower_completion
          AND (public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS DISTINCT FROM scope.source_request_id
            OR p_job_key = 'track:target-evidence:collect'
            OR (p_job_key = 'track:relationships:collect' AND NOT EXISTS (
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    paid.target_instagram_id,'followers',paid.target_followers_count,paid.plan_id,
                    'relationship-official-followers-recovery-v1') binding
                WHERE (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)
                  AND p_logical_provider = 'apify' AND p_actor_id = 'apify/instagram-followers-following-scraper'
                  AND p_credential_slot = 'secondary' AND paid.concierge_apify_credential_slot = p_credential_slot
                  AND p_max_charge_usd > 0 AND p_max_charge_usd <= 0.784
                  AND EXISTS (
                    SELECT FROM public.analysis_v2_recovery_provider_run_adoptions adoption
                    JOIN public.analysis_v2_provider_runs prior
                      ON (prior.request_id,prior.job_key,prior.operation_key,prior.run_id) =
                         (adoption.source_request_id,adoption.source_job_key,adoption.source_operation_key,adoption.source_run_id)
                    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                        paid.target_instagram_id,'followers',paid.target_followers_count,paid.plan_id,NULL) primary_binding
                    WHERE adoption.request_id = p_request_id AND adoption.job_key = p_job_key
                      AND adoption.source_request_id = scope.source_request_id
                      AND (adoption.operation_key,adoption.destination_input_hash) =
                          (primary_binding.operation_key,primary_binding.input_hash)
                      AND prior.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                  )
            )))
    ) THEN RAISE EXCEPTION 'PAID_FOLLOWER_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;
    IF EXISTS (
        SELECT FROM public.analysis_v2_provider_runs prior
        WHERE prior.request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)$new$)
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF length(definition) - length(replace(definition,patch.before_text,'')) <>
           length(patch.before_text)
        THEN RAISE EXCEPTION 'PAID_FOLLOWER_RECOVERY_ROUTINE_DRIFT %', patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
