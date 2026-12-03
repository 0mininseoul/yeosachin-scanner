BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.earlybird_basic_profile_shortfall_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    source_request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.earlybird_basic_profile_shortfall_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_basic_profile_shortfall_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_basic_profile_shortfall_recoveries FROM PUBLIC, anon, authenticated, service_role;

-- Recover the original immutable ordering without exporting candidate handles.
CREATE FUNCTION public.earlybird_basic_profile_shortfall_batches(p_source uuid)
RETURNS TABLE(batch integer, usernames text[], topology_hash text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH ordered AS (
        SELECT c.username::text, (row_number() OVER (ORDER BY c.mutual_ordinal)-1)::integer AS position
        FROM public.analysis_order_audit_candidates c
        WHERE c.request_id = p_source AND NOT c.is_private AND c.mutual_ordinal IS NOT NULL
          AND c.version = (SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id = p_source)
    ), batches AS (
        SELECT position/30 AS batch, array_agg(username ORDER BY position) AS usernames,
            string_agg((position%30+1)::text || '|' || octet_length(username)::text || ':' || username,
                chr(10) ORDER BY position) AS terms
        FROM ordered GROUP BY position/30
    )
    SELECT b.batch,b.usernames,t.input_hash::text
    FROM batches b JOIN public.analysis_v2_dag_batch_topology t
      ON t.request_id = p_source AND t.topology_kind = 'profile' AND t.batch = b.batch
     AND t.item_count = cardinality(b.usernames)
     AND t.input_hash = encode(sha256(convert_to(
        'analysis-v2-collection-topology-v1' || chr(10) || 'profiles' || chr(10)
        || cardinality(b.usernames)::text || chr(10) || b.terms,'UTF8')),'hex');
$$;

CREATE FUNCTION public.earlybird_basic_profile_shortfall_proven(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_profile_shortfall_recoveries scope
        JOIN public.earlybird_orders o ON o.id = scope.order_id
        JOIN public.users buyer ON buyer.id = o.user_id AND buyer.lifecycle = 'active'
        JOIN public.analysis_requests r ON r.id = scope.source_request_id AND r.user_id = o.user_id
        JOIN public.analysis_preflights p ON p.id = r.preflight_id AND p.user_id = o.user_id
        JOIN public.analysis_v2_failure_receipts fail ON fail.request_id = r.id
        JOIN public.analysis_v2_provider_cleanup_intents cleanup
          ON cleanup.request_id = r.id AND cleanup.completed_at IS NOT NULL
         AND (cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.error_code) =
             (fail.failed_job_key,fail.failed_job_input_hash,fail.error_code)
        JOIN public.analysis_pipeline_jobs j ON j.request_id = r.id AND j.job_key = 'track:profiles:batch:2'
          AND j.input_hash = fail.failed_job_input_hash AND j.status = 'failed' AND j.attempt_count = 1
        WHERE (scope.order_id,scope.source_request_id) = (p_order,p_source)
          AND o.paid_at >= timestamptz '2026-12-02 23:34:00+09'
          AND o.paid_at < timestamptz '2026-12-02 23:34:01+09'
          AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.concierge_apify_credential_slot) = ('basic',3900,3900,'secondary')
          AND (o.target_followers_count,o.target_following_count) = (219,191)
          AND o.status IN ('paid','analysis_in_progress') AND NOT o.operator_paid_checkout_pilot
          AND o.disclosure_version = 'earlybird-auto-email-v4'
          AND o.seller_reference_confirmed_at IS NOT NULL AND o.payment_id IS NOT NULL
          AND o.actual_groble_product_id = o.expected_groble_product_id
          AND r.idempotency_key = 'earlybird:' || o.id::text AND r.pipeline_version = 'v2'
          AND r.status = 'failed' AND r.error_message = 'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE'
          AND fail.error_code = r.error_message AND fail.failed_job_key = j.job_key
          AND fail.created_at >= timestamptz '2026-12-03 00:43:21+09'
          AND fail.created_at < timestamptz '2026-12-03 00:43:22+09'
          AND p.status = 'consumed' AND p.consumed_request_id = r.id AND p.access_mode = 'production'
          AND p.admission_status = 'ready' AND p.admission_selected_plan_id = 'basic'
          AND p.admission_refreshed_at IS NOT NULL AND p.policy_versions_snapshot = r.policy_versions_snapshot
          AND (p.admission_target_followers_count,p.admission_target_following_count) = (219,191)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.order_id = o.id AND e.payment_id = o.payment_id
              AND e.product_id = o.expected_groble_product_id AND e.amount_krw = 3900
              AND e.event_type = 'payment.completed' AND e.disposition = 'accepted')
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = o.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested')
                   OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw,0) > 0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders d WHERE d.payment_id = o.payment_id AND d.id <> o.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients x WHERE x.order_id = o.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox x WHERE x.order_id = o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results x WHERE x.request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries x WHERE x.request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE x.request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id = r.id::text)
          AND EXISTS (SELECT FROM public.analysis_pipeline_jobs first_job WHERE first_job.request_id = r.id
              AND first_job.job_key = 'track:profiles:batch:1' AND first_job.status = 'cancelled'
              AND first_job.attempt_count = 0 AND first_job.first_started_at IS NULL)
          AND (SELECT array_agg(cardinality(b.usernames) ORDER BY b.batch)
               FROM public.earlybird_basic_profile_shortfall_batches(r.id) b) = ARRAY[30,30,4]
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs x WHERE x.request_id = r.id) = 7
          AND (
              WITH expected AS (
                  SELECT 'track:relationships:collect'::text AS job_key,
                     'scraping_solutions/instagram-scraper-followers-following-no-cookies'::text AS actor, key.*
                  FROM (VALUES ('followers',219),('following',191)) side(kind,declared)
                  CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                       lower(o.target_instagram_id),side.kind,side.declared,'basic',NULL) key
                  UNION ALL
                  SELECT 'track:target-evidence:collect','apify/instagram-profile-scraper',key.*
                  FROM public.analysis_pipeline_jobs target
                  CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('target-profile',
                      ARRAY['target-profile-fresh-v1',target.input_hash,lower(o.target_instagram_id)]) key
                  WHERE target.request_id = r.id AND target.job_key = 'track:target-evidence:collect' AND target.status = 'completed'
                  UNION ALL
                  SELECT 'track:profiles:batch:' || b.batch,'apify/instagram-profile-scraper',key.*
                  FROM public.earlybird_basic_profile_shortfall_batches(r.id) b
                  CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
                      ARRAY['profile-fallback-v2'] || b.usernames) key
                  WHERE b.batch IN (0,2)
              )
              SELECT count(*) FROM public.analysis_v2_provider_runs run
              LEFT JOIN expected x ON (run.job_key,run.actor_id,run.operation_key,run.input_hash) =
                  (x.job_key,x.actor,x.operation_key,x.input_hash)
              WHERE run.request_id = r.id AND run.status = 'succeeded' AND run.logical_provider = 'apify'
                AND run.credential_slot = 'secondary' AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
                AND run.terminalized_at IS NOT NULL AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                AND (x.operation_key IS NOT NULL OR
                  (run.job_key = 'track:target-evidence:collect' AND
                    (split_part(run.operation_key,':',1),run.actor_id) IN (
                      ('target-likers','datadoping/instagram-likes-scraper'),
                      ('target-comments','apify/instagram-comment-scraper'))))
          ) = 7
          AND (SELECT count(DISTINCT split_part(operation_key,':',1)) FROM public.analysis_v2_provider_runs
              WHERE request_id = r.id AND job_key = 'track:target-evidence:collect') = 3
    );
$$;

CREATE OR REPLACE VIEW public.earlybird_paid_checkpoint_recovery_enrollments AS
    SELECT order_id,source_request_id,media_manifest,NULL::timestamptz AS queued_at
    FROM public.earlybird_vertex_incident_checkpoint_recoveries
    UNION ALL
    SELECT scoped.order_id,scoped.source_request_id,'[]'::jsonb,scoped.queued_at
    FROM public.earlybird_relationship_evidence_recoveries scoped
    WHERE NOT EXISTS (
        SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries legacy
        WHERE legacy.order_id = scoped.order_id OR legacy.source_request_id = scoped.source_request_id
    )
    UNION ALL
    SELECT order_id,source_request_id,'[]'::jsonb,queued_at
    FROM public.earlybird_standard_narrative_replays
    UNION ALL
    SELECT order_id,source_request_id,'[]'::jsonb,queued_at
    FROM public.earlybird_basic_profile_shortfall_recoveries;

CREATE OR REPLACE FUNCTION public.earlybird_checkpoint_recovery_proven(uuid,uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_vertex_daily_incident_source_v1($1,$2)
        OR public.earlybird_relationship_evidence_recovery_ready($1,$2)
        OR public.earlybird_standard_narrative_replay_proven($1,$2)
        OR public.earlybird_basic_profile_shortfall_proven($1,$2);
$$;

CREATE FUNCTION public.enqueue_earlybird_basic_profile_shortfall(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE queued timestamptz;
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO public.earlybird_basic_profile_shortfall_recoveries(order_id,source_request_id)
    SELECT o.id,o.result_request_id
    FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON f.order_id = o.id
    WHERE o.id = p_order AND o.result_request_id = p_source AND o.status = 'analysis_in_progress'
      AND f.request_id = p_source AND f.status = 'manual_review' AND f.lease_token IS NULL
      AND NOT EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments x
          WHERE x.order_id = o.id OR x.source_request_id = p_source)
      AND NOT EXISTS (SELECT FROM public.paid_narrative_recoveries x WHERE x.order_id = o.id)
    ON CONFLICT DO NOTHING RETURNING queued_at INTO queued;
    IF NOT FOUND THEN RETURN false; END IF;
    IF NOT public.earlybird_basic_profile_shortfall_proven(p_order,p_source)
    THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_SHORTFALL_SOURCE_INELIGIBLE'; END IF;

    PERFORM public.recover_earlybird_schema_failed_fulfillment(p_order);
    UPDATE public.earlybird_fulfillments f
    SET capacity_queued_at = queued,capacity_waited = true
    FROM public.earlybird_orders o
    WHERE o.id = p_order AND f.order_id = o.id AND f.status = 'admission_pending'
      AND f.request_id IS NULL AND f.capacity_queued_at = o.paid_at AND f.capacity_acquired_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_SHORTFALL_QUEUE_NOT_READY'; END IF;
    RETURN true;
END;
$$;

-- Called inside the ordinary reserve RPC after it has acquired the parent and job locks.
-- Same exact keys are allowed on redelivery, so the provider ledger resumes the existing run.
CREATE FUNCTION public.earlybird_basic_profile_shortfall_allows_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_profile_shortfall_recoveries scope
        JOIN public.earlybird_orders o ON o.id = scope.order_id AND o.result_request_id = p_request
        JOIN public.analysis_requests r ON r.id = p_request AND r.user_id = o.user_id
        JOIN public.earlybird_fulfillments f ON f.order_id = o.id AND f.request_id = r.id
        JOIN public.analysis_pipeline_jobs j ON j.request_id = p_request AND j.job_key = p_job
         AND j.status = 'processing' AND j.lease_token = p_claim AND j.lease_expires_at > statement_timestamp()
         AND j.claim_workload_role = 'paid' AND j.claim_contract_version = 2
        JOIN public.earlybird_basic_profile_shortfall_batches(scope.source_request_id) b
          ON p_job = 'track:profiles:batch:' || b.batch AND b.batch IN (1,2)
        JOIN public.analysis_v2_dag_batch_topology topo ON topo.request_id = p_request
          AND topo.topology_kind = 'profile' AND topo.batch = b.batch AND topo.input_hash = b.topology_hash
          AND topo.item_count = cardinality(b.usernames)
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',ARRAY['profile-fallback-v2'] ||
             CASE WHEN b.batch = 1 THEN b.usernames ELSE b.usernames[1:2] END) key
        WHERE (p_key,p_hash) = (key.operation_key,key.input_hash)
          AND (p_provider,p_actor,p_slot) = ('apify','apify/instagram-profile-scraper','secondary')
          AND p_usd = CASE WHEN b.batch = 1 THEN 0.078 ELSE 0.0052 END
          AND r.idempotency_key = 'earlybird:' || o.id::text || '.r1' AND r.pipeline_version = 'v2'
          AND r.plan_access_mode_snapshot = 'production' AND r.selected_plan_id_snapshot = 'basic'
          AND r.status = 'processing' AND r.target_instagram_id = o.target_instagram_id
          AND o.status = 'analysis_in_progress' AND f.status = 'analysis_in_progress'
          AND f.capacity_acquired_at >= scope.queued_at
          AND public.earlybird_vertex_incident_checkpoint_source(p_request) = scope.source_request_id
          AND (
              b.batch = 1 AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs old
                  WHERE old.request_id = scope.source_request_id AND old.job_key = p_job)
              OR b.batch = 2 AND EXISTS (
                  SELECT FROM public.analysis_v2_profile_fetch_batches stored
                  JOIN public.analysis_v2_recovery_provider_run_adoptions adoption ON adoption.request_id = r.id
                    AND adoption.job_key = p_job AND adoption.source_request_id = scope.source_request_id
                  JOIN public.analysis_v2_provider_runs old ON (old.request_id,old.job_key,old.operation_key,old.run_id) =
                        (adoption.source_request_id,adoption.source_job_key,adoption.source_operation_key,adoption.source_run_id)
                  CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
                       ARRAY['profile-fallback-v2'] || b.usernames) primary_key
                  WHERE stored.request_id = r.id AND stored.job_key = p_job
                    AND stored.requested_usernames = b.usernames AND stored.frozen_unresolved_usernames = b.usernames[1:2]
                    AND (adoption.operation_key,adoption.destination_input_hash) = (primary_key.operation_key,primary_key.input_hash)
                    AND (old.job_key,old.operation_key,old.input_hash) = (p_job,primary_key.operation_key,primary_key.input_hash)
                    AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes row
                      WHERE row.request_id = r.id AND row.job_key = p_job AND row.attempt = 'fresh_apify'
                        AND row.source = 'apify' AND row.username = b.usernames[row.ordinal]
                        AND (row.ordinal IN (1,2) AND row.status = 'failed' AND row.failure_category = 'incomplete'
                            OR row.ordinal IN (3,4) AND row.status = 'success')) = 4
              )
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_profile_shortfall_batches(uuid),
    public.earlybird_basic_profile_shortfall_proven(uuid,uuid),
    public.enqueue_earlybird_basic_profile_shortfall(uuid,uuid),
    public.earlybird_basic_profile_shortfall_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END;$old$,
         $new$THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_profile_shortfall_recoveries scope
            JOIN public.earlybird_orders o ON o.id = scope.order_id AND o.result_request_id = p_request_id)
            THEN '{"paidBasicProfileShortfall":true}'::JSONB ELSE '{}'::JSONB END;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$old$,
         $new$    IF (p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
                OR p_job_key LIKE 'track:profiles:batch:%')
        AND EXISTS (SELECT FROM public.earlybird_basic_profile_shortfall_recoveries scope
            JOIN public.earlybird_orders o ON o.id = scope.order_id AND o.result_request_id = p_request_id)
        AND NOT public.earlybird_basic_profile_shortfall_allows_charge(
            p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
            p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_SHORTFALL_CHARGE_FORBIDDEN'; END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_SHORTFALL_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
