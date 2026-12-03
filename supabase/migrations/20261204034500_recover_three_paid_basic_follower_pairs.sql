BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Only the maintenance transaction can bind these three paid orders to their
-- existing request. Ordinary requests and other recovery cohorts cannot opt in.
CREATE TABLE public.earlybird_paid_basic_follower_pair_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    enrolled_at timestamptz NOT NULL
);
ALTER TABLE public.earlybird_paid_basic_follower_pair_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_paid_basic_follower_pair_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_paid_basic_follower_pair_recoveries FROM PUBLIC, anon, authenticated, service_role;

-- Reused by the operator and the runtime. All dates and counts refer to the
-- original paid admission. The short official run stays solely in the ledger.
CREATE FUNCTION public.earlybird_paid_basic_follower_pair_evidence(p_order uuid, p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN (VALUES
            (timestamptz '2026-12-02 17:17:15+09',298,308,306),
            (timestamptz '2026-12-02 18:50:48+09',193,343,341),
            (timestamptz '2026-12-02 22:14:31+09',31,202,201)
        ) cohort(paid_from,followers,following,retained_following)
          ON paid.paid_at >= cohort.paid_from AND paid.paid_at < cohort.paid_from + interval '1 second'
         AND (paid.target_followers_count,paid.target_following_count) = (cohort.followers,cohort.following)
        JOIN public.analysis_requests request ON request.id = paid.result_request_id AND request.user_id = paid.user_id
        JOIN public.analysis_preflights preflight ON preflight.id = request.preflight_id
          AND preflight.consumed_request_id = request.id AND preflight.user_id = paid.user_id
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id) = (paid.id,request.id)
        JOIN public.earlybird_relationship_evidence_recoveries original ON original.order_id = paid.id
          AND original.follower_completion AND NOT original.following_completion
        JOIN public.analysis_pipeline_jobs target ON target.request_id = request.id
          AND target.job_key = 'track:target-evidence:collect' AND target.status = 'completed'
        JOIN public.analysis_v2_target_evidence_manifests target_evidence
          ON (target_evidence.request_id,target_evidence.job_key) = (request.id,target.job_key)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
          lower(paid.target_instagram_id),'followers',cohort.followers,'basic',
          'relationship-official-followers-recovery-v1') official_key
        JOIN public.analysis_v2_provider_runs official ON (official.request_id,official.job_key,
          official.operation_key,official.input_hash) =
          (request.id,'track:relationships:collect',official_key.operation_key,official_key.input_hash)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
          lower(paid.target_instagram_id),'following',cohort.following,'basic',NULL) following_key
        JOIN public.analysis_v2_relationship_sides following ON (following.request_id,following.job_key,following.side,
          following.provider_operation_key,following.input_hash) =
          (request.id,'track:relationships:collect','following',following_key.operation_key,following_key.input_hash)
        JOIN public.analysis_v2_provider_runs following_run ON (following_run.request_id,following_run.job_key,
          following_run.operation_key,following_run.input_hash,following_run.run_id) =
          (original.source_request_id,following.job_key,following.provider_operation_key,following.input_hash,following.provider_run_id)
        WHERE (paid.id,request.id) = (p_order,p_request)
          AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot) =
            ('basic',3900,3900,'secondary')
          AND paid.status = 'analysis_in_progress' AND NOT paid.operator_paid_checkout_pilot
          AND paid.seller_reference_confirmed_at IS NOT NULL
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND request.idempotency_key = 'earlybird:' || paid.id::text || '.r1' AND request.pipeline_version = 'v2'
          AND request.selected_plan_id_snapshot = 'basic'
          AND preflight.status = 'consumed' AND preflight.access_mode = 'production'
          AND preflight.admission_status = 'ready' AND preflight.admission_selected_plan_id = 'basic'
          AND (preflight.admission_target_followers_count,preflight.admission_target_following_count) =
              (cohort.followers,cohort.following)
          AND (following.provider,following.provider_credential_slot,following.declared_count,following.collected_count) =
              ('apify','secondary',cohort.following,cohort.retained_following)
          AND following.coverage_bps >= 9900
          AND following_run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
          AND following_run.status = 'succeeded' AND following_run.logical_provider = 'apify'
          AND following_run.credential_slot = 'secondary' AND following_run.actual_usage_usd IS NOT NULL
          AND following_run.usage_reconciled_at IS NOT NULL
          AND official.actor_id = 'apify/instagram-followers-following-scraper'
          AND official.status = 'succeeded' AND official.logical_provider = 'apify' AND official.credential_slot = 'secondary'
          AND official.run_started_at IS NOT NULL AND official.terminalized_at IS NOT NULL
          AND official.run_id IS NOT NULL AND official.actual_usage_usd IS NOT NULL AND official.usage_reconciled_at IS NOT NULL
          AND EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.order_id = paid.id AND w.payment_id = paid.payment_id
            AND w.product_id = paid.expected_groble_product_id AND w.amount_krw = 3900
            AND w.event_type = 'payment.completed' AND w.disposition = 'accepted')
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id = paid.payment_id
            AND (w.event_type IN ('payment.refunded','payment.cancel_requested')
                OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0) > 0))
          AND NOT EXISTS (SELECT FROM public.analysis_results a WHERE a.request_id = request.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries a WHERE a.request_id = request.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox a WHERE a.order_id = paid.id)
    );
$$;

CREATE FUNCTION public.earlybird_paid_basic_follower_pair_allows_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql VOLATILE SET search_path = '' AS $$
    SELECT p_job = 'track:relationships:collect' AND p_provider = 'apify' AND p_slot = 'secondary' AND EXISTS (
        SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope
        JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id) = (scope.order_id,scope.request_id)
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id) = (paid.id,scope.request_id)
          AND f.status = 'analysis_in_progress' AND f.capacity_acquired_at >= scope.enrolled_at
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token) =
          (scope.request_id,p_job,p_claim) AND (job.status,job.claim_workload_role,job.claim_contract_version) = ('processing','paid',2)
          AND job.dispatch_generation >= 2 AND job.lease_expires_at > clock_timestamp()
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
          lower(paid.target_instagram_id),'followers',paid.target_followers_count,'basic',
          'relationship-paid-follower-pair-primary-v1') primary_key
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
          lower(paid.target_instagram_id),'followers',paid.target_followers_count,'basic',
          'relationship-paid-follower-pair-supplement-v1') supplement_key
        WHERE scope.request_id = p_request
          AND public.earlybird_paid_basic_follower_pair_evidence(paid.id,p_request)
          AND (
            (p_key,p_hash,p_actor,p_usd) = (primary_key.operation_key,primary_key.input_hash,
              'scraping_solutions/instagram-scraper-followers-following-no-cookies',paid.target_followers_count * 0.00085)
            OR (p_key,p_hash,p_actor,p_usd) = (supplement_key.operation_key,supplement_key.input_hash,
              'nologin/instagram-followers-scraper',paid.target_followers_count * 0.0013 + 0.003)
            AND EXISTS (
              SELECT FROM public.analysis_v2_provider_runs primary_run
              LEFT JOIN public.analysis_v2_provider_runs supplement_run
                ON (supplement_run.request_id,supplement_run.job_key,supplement_run.operation_key) =
                  (p_request,p_job,p_key)
              WHERE (primary_run.request_id,primary_run.job_key,primary_run.operation_key,primary_run.input_hash) =
                (p_request,p_job,primary_key.operation_key,primary_key.input_hash)
                AND primary_run.job_claim_token = p_claim AND primary_run.status = 'succeeded'
                AND primary_run.logical_provider = 'apify' AND primary_run.credential_slot = p_slot
                AND primary_run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                AND primary_run.run_id IS NOT NULL AND primary_run.terminalized_at IS NOT NULL
                AND primary_run.actual_usage_usd IS NOT NULL AND primary_run.usage_reconciled_at IS NOT NULL
                AND coalesce(supplement_run.run_started_at,clock_timestamp()) BETWEEN primary_run.run_started_at
                    AND primary_run.run_started_at + interval '6 minutes'
            )
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_paid_basic_follower_pair_evidence(uuid,uuid),
    public.earlybird_paid_basic_follower_pair_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END$old$,
         $new$THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN p_job_key = 'track:relationships:collect' AND EXISTS (
            SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope
            WHERE scope.request_id = p_request_id
              AND public.earlybird_paid_basic_follower_pair_evidence(scope.order_id,p_request_id)
        ) THEN '{"paidBasicFollowerPair":true}'::JSONB ELSE '{}'::JSONB END$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$OR (p_job_key = 'track:relationships:collect' AND NOT EXISTS (
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    paid.target_instagram_id,'followers',paid.target_followers_count,paid.plan_id,
                    'relationship-official-followers-recovery-v1') binding
                WHERE (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)$old$,
         $new$OR (p_job_key = 'track:relationships:collect'
              AND NOT public.earlybird_paid_basic_follower_pair_allows_charge(
                  p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
                  p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
              AND NOT EXISTS (
                SELECT FROM public.earlybird_following_recovery_provider_key(
                    paid.target_instagram_id,'followers',paid.target_followers_count,paid.plan_id,
                    'relationship-official-followers-recovery-v1') binding
                WHERE NOT EXISTS (
                    SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries pair
                    WHERE pair.request_id = p_request_id
                ) AND (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_BASIC_FOLLOWER_PAIR_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
