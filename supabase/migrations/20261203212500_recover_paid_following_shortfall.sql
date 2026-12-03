BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_relationship_evidence_recoveries
    ADD COLUMN following_completion boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.earlybird_following_recovery_provider_key(
    p_target text, p_side text, p_declared integer, p_plan text, p_variant text
) RETURNS TABLE(operation_key text, input_hash text)
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    WITH identity AS (
        SELECT ARRAY['relationship-v2',p_side,p_target,p_declared::text,p_plan,'apify-no-cookie'] AS parts
    )
    SELECT expected.* FROM identity
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('relationship-' || p_side,
        CASE WHEN p_variant IS NULL THEN identity.parts ELSE ARRAY[p_variant,(
            SELECT string_agg(octet_length(part)::text || ':' || part, E'\n' ORDER BY position)
            FROM unnest(identity.parts) WITH ORDINALITY AS source(part,position)
        )] END) expected;
$$;

CREATE FUNCTION public.earlybird_following_recovery_receipts(p_order_id uuid, p_request_id uuid, p_profile_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH expected AS (
        SELECT 'track:relationships:collect' AS job_key, scope.actor_id, binding.*
        FROM public.earlybird_orders paid
        CROSS JOIN LATERAL (VALUES
            ('followers', paid.target_followers_count, NULL::text, 'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
            ('following', paid.target_following_count, NULL::text, 'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
            ('following', paid.target_following_count, 'relationship-incomplete-replacement-v1', 'apify/instagram-followers-following-scraper')
        ) scope(side,declared,variant,actor_id)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            paid.target_instagram_id, scope.side, scope.declared, paid.plan_id, scope.variant) binding
        WHERE paid.id = p_order_id AND paid.plan_id = 'basic' AND paid.concierge_apify_credential_slot = 'secondary'
          AND paid.target_followers_count BETWEEN 1 AND 1200 AND paid.target_following_count BETWEEN 1 AND 1200
        UNION ALL
        SELECT 'track:target-evidence:collect', 'apify/instagram-profile-scraper', binding.*
        FROM public.earlybird_orders paid
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('target-profile',
            ARRAY['target-profile-fresh-v1',p_profile_hash,paid.target_instagram_id]) binding
        WHERE paid.id = p_order_id
    )
    SELECT (SELECT count(*) FROM expected
        JOIN public.analysis_v2_provider_runs run ON run.request_id = p_request_id
          AND (run.job_key,run.operation_key,run.input_hash,run.actor_id) =
              (expected.job_key,expected.operation_key,expected.input_hash,expected.actor_id)
        WHERE run.logical_provider = 'apify' AND run.credential_slot = 'secondary' AND run.status = 'succeeded'
          AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
          AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL) = 4
        AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_request_id) = 4;
$$;

REVOKE ALL ON FUNCTION public.earlybird_following_recovery_provider_key(text,text,integer,text,text),
    public.earlybird_following_recovery_receipts(uuid,uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    entry record;
    definition text;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$source.error_message = 'ANALYSIS_V2_EVIDENCE_INVALID'$old$,
         $new$source.error_message = CASE WHEN scope.following_completion
              THEN 'SCRAPING_INCOMPLETE_ERROR' ELSE 'ANALYSIS_V2_EVIDENCE_INVALID' END$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$relations.attempt_count = 1$old$,
         $new$relations.attempt_count = CASE WHEN scope.following_completion THEN 4 ELSE 1 END$new$),
        ('public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)',
         $old$AND (SELECT array_agg(split_part(run.operation_key, ':', 1) ORDER BY split_part(run.operation_key, ':', 1))
                FROM public.analysis_v2_provider_runs run
                WHERE run.request_id = source.id
                  AND run.status = 'succeeded' AND run.logical_provider = 'apify'
                  AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
                  AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                  AND (
                    (run.job_key = relations.job_key AND run.job_claim_token = failure.failed_claim_token
                     AND run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies')
                    OR (run.job_key = profile.job_key AND run.actor_id = 'apify/instagram-profile-scraper')
                  )) = ARRAY['relationship-followers','relationship-following','target-profile']
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = source.id) = 3$old$,
         $new$AND (
              scope.following_completion AND public.earlybird_following_recovery_receipts(paid.id,source.id,profile.input_hash)
              OR NOT scope.following_completion AND (SELECT array_agg(split_part(run.operation_key, ':', 1) ORDER BY split_part(run.operation_key, ':', 1))
                FROM public.analysis_v2_provider_runs run
                WHERE run.request_id = source.id
                  AND run.status = 'succeeded' AND run.logical_provider = 'apify'
                  AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
                  AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                  AND (
                    (run.job_key = relations.job_key AND run.job_claim_token = failure.failed_claim_token
                     AND run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies')
                    OR (run.job_key = profile.job_key AND run.actor_id = 'apify/instagram-profile-scraper')
                  )) = ARRAY['relationship-followers','relationship-following','target-profile']
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id = source.id) = 3
          )$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$'usageReconciledAt', original.usage_reconciled_at
    );$old$,
         $new$'usageReconciledAt', original.usage_reconciled_at
    ) || CASE WHEN p_job_key = 'track:relationships:collect'
        AND p_operation_key LIKE 'relationship-following:%'
        AND EXISTS (SELECT FROM public.earlybird_relationship_evidence_recoveries scope
            JOIN public.earlybird_paid_checkpoint_recovery_enrollments enrollment
              ON (enrollment.order_id,enrollment.source_request_id,enrollment.queued_at) =
                 (scope.order_id,scope.source_request_id,scope.queued_at)
            WHERE scope.source_request_id = p_source_request_id AND scope.following_completion)
        THEN '{"allowRelationshipIncompleteReplacement":true}'::jsonb ELSE '{}'::jsonb END;$new$),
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
        WHERE paid.result_request_id = p_request_id AND scope.following_completion
          AND (public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS DISTINCT FROM scope.source_request_id
            OR p_job_key = 'track:target-evidence:collect'
            OR (p_job_key = 'track:relationships:collect' AND NOT EXISTS (
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    paid.target_instagram_id,'following',paid.target_following_count,paid.plan_id,
                    'relationship-coregent-following-v1') binding
                WHERE (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)
                  AND p_logical_provider = 'apify' AND p_actor_id = 'coregent/instagram-followers-following-scraper'
                  AND p_credential_slot = 'secondary' AND paid.concierge_apify_credential_slot = p_credential_slot
                  AND p_max_charge_usd BETWEEN 0 AND least(1.60,0.10+paid.target_following_count*0.00125)
                  AND (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions adoption
                    JOIN public.analysis_v2_provider_runs prior
                      ON (prior.request_id,prior.job_key,prior.operation_key,prior.run_id) =
                         (adoption.source_request_id,adoption.source_job_key,adoption.source_operation_key,adoption.source_run_id)
                    WHERE adoption.request_id = p_request_id AND adoption.job_key = p_job_key
                      AND adoption.source_request_id = scope.source_request_id
                      AND adoption.operation_key LIKE 'relationship-following:%'
                      AND prior.actor_id IN ('scraping_solutions/instagram-scraper-followers-following-no-cookies',
                                             'apify/instagram-followers-following-scraper')) = 2
            )))
    ) THEN RAISE EXCEPTION 'PAID_FOLLOWING_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;
    IF EXISTS (
        SELECT FROM public.analysis_v2_provider_runs prior
        WHERE prior.request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)$new$)
    ) AS changes(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(entry.signature::regprocedure);
        IF length(definition) - length(replace(definition, entry.before_text, '')) <> length(entry.before_text)
        THEN RAISE EXCEPTION 'PAID_FOLLOWING_RECOVERY_ROUTINE_DRIFT %', entry.signature; END IF;
        EXECUTE replace(definition, entry.before_text, entry.after_text);
    END LOOP;
END;
$migration$;

CREATE FUNCTION public.enqueue_earlybird_relationship_evidence_recovery(
    p_order_id uuid, p_source_request_id uuid, p_following_completion boolean
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    v_queued_at timestamptz;
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy
    WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_CAPACITY_DISABLED'; END IF;

    INSERT INTO public.earlybird_relationship_evidence_recoveries (order_id, source_request_id, following_completion)
    SELECT paid.id, paid.result_request_id, p_following_completion FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid.id
    WHERE paid.id = p_order_id AND paid.result_request_id = p_source_request_id
      AND paid.status = 'analysis_in_progress' AND fulfillment.status = 'manual_review'
    ON CONFLICT DO NOTHING
    RETURNING queued_at INTO v_queued_at;
    IF NOT FOUND THEN RETURN false; END IF;

    IF NOT public.earlybird_relationship_evidence_recovery_ready(p_order_id, p_source_request_id) THEN
        RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_SOURCE_INELIGIBLE';
    END IF;
    PERFORM public.recover_earlybird_schema_failed_fulfillment(p_order_id);

    UPDATE public.earlybird_fulfillments fulfillment
    SET capacity_queued_at = v_queued_at, capacity_waited = true
    FROM public.earlybird_orders paid
    WHERE paid.id = p_order_id AND fulfillment.order_id = paid.id AND fulfillment.status = 'admission_pending'
      AND fulfillment.request_id IS NULL AND fulfillment.capacity_queued_at = paid.paid_at
      AND fulfillment.capacity_acquired_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_RELATIONSHIP_RECOVERY_QUEUE_NOT_READY'; END IF;
    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.enqueue_earlybird_relationship_evidence_recovery(p_order_id uuid, p_source_request_id uuid)
RETURNS boolean LANGUAGE sql SET search_path = '' AS $$
    SELECT public.enqueue_earlybird_relationship_evidence_recovery(p_order_id,p_source_request_id,false);
$$;

REVOKE ALL ON FUNCTION public.enqueue_earlybird_relationship_evidence_recovery(uuid,uuid,boolean)
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
