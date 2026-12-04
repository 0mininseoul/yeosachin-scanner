BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- The only eligible request is the existing paid replay. Identify it even if
-- any evidence needed to authorize the new charge has disappeared.
CREATE FUNCTION public.earlybird_exhausted_basic_follower_pair_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(o.result_request_id,o.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
      AND o.paid_at>=timestamptz '2026-12-02 18:50:48+09'
      AND o.paid_at<timestamptz '2026-12-02 18:50:49+09'
      AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,193,343);
$$;

CREATE FUNCTION public.earlybird_exhausted_basic_follower_pair_sources(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text,actor_id text,max_charge_usd numeric,actual_usage_usd numeric)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT binding.operation_key,binding.input_hash,expected.actor,expected.cap,expected.cost
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
      ('relationship-official-followers-recovery-v1','apify/instagram-followers-following-scraper',0.38600,0.26740),
      ('relationship-paid-follower-pair-primary-v1','scraping_solutions/instagram-scraper-followers-following-no-cookies',0.16405,0.12415),
      ('relationship-paid-follower-pair-supplement-v1','nologin/instagram-followers-scraper',0.25390,0.16390)
    ) expected(variant,actor,cap,cost)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        lower(o.target_instagram_id),'followers',193,'basic',expected.variant) binding
    WHERE o.id=public.earlybird_exhausted_basic_follower_pair_order(p_request);
$$;

CREATE FUNCTION public.earlybird_exhausted_basic_follower_pair_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.users buyer ON buyer.id=o.user_id AND buyer.lifecycle='active'
        JOIN public.earlybird_paid_basic_follower_pair_recoveries pair ON (pair.order_id,pair.request_id)=(o.id,p_request)
        JOIN public.analysis_v2_relationship_sides following
          ON (following.request_id,following.job_key,following.side)=(p_request,'track:relationships:collect','following')
        JOIN public.analysis_v2_target_evidence_manifests evidence
          ON (evidence.request_id,evidence.job_key)=(p_request,'track:target-evidence:collect')
        WHERE o.id=public.earlybird_exhausted_basic_follower_pair_order(p_request)
          AND public.earlybird_paid_basic_follower_pair_evidence(o.id,p_request)
          AND evidence.frozen_at IS NOT NULL
          AND (following.source_status,following.declared_count,following.collected_count)=('collected',343,341)
          AND following.completed_at IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows rows
              WHERE (rows.request_id,rows.job_key,rows.side)=(following.request_id,following.job_key,following.side))=341
          AND (SELECT count(*) FROM public.earlybird_exhausted_basic_follower_pair_sources(p_request) expected
              JOIN public.analysis_v2_provider_runs old ON (old.request_id,old.job_key,old.operation_key,old.input_hash)
                =(p_request,following.job_key,expected.operation_key,expected.input_hash)
              WHERE (old.status,old.logical_provider,old.credential_slot,old.actor_id,old.max_charge_usd,old.actual_usage_usd)
                  =('succeeded','apify','secondary',expected.actor_id,expected.max_charge_usd,expected.actual_usage_usd)
                AND old.run_id IS NOT NULL AND old.run_started_at IS NOT NULL
                AND old.terminalized_at IS NOT NULL AND old.usage_reconciled_at IS NOT NULL)=3
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_exhausted_basic_follower_pair_order(uuid),
    public.earlybird_exhausted_basic_follower_pair_sources(uuid),
    public.earlybird_exhausted_basic_follower_pair_ready(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    context constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    charge constant text := 'public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)';
    reserve constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context,$old$|| CASE WHEN p_job_key = 'track:relationships:collect' AND EXISTS (
            SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope$old$,
          $new$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_exhausted_basic_follower_pair_order(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidBasicCoregentExhaustedFollowerPair',
                CASE WHEN public.earlybird_exhausted_basic_follower_pair_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key = 'track:relationships:collect' AND EXISTS (
            SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope$new$),
        (charge,$old$OR public.earlybird_paid_basic_coregent_retained_ready(p_request))$old$,
          $new$OR public.earlybird_paid_basic_coregent_retained_ready(p_request)
            OR public.earlybird_exhausted_basic_follower_pair_ready(p_request))$new$),
        (reserve,$old$DECLARE v_standard_retained_replay BOOLEAN := FALSE;$old$,
          $new$DECLARE v_standard_retained_replay BOOLEAN := FALSE;
DECLARE v_exhausted_follower_pair_replay BOOLEAN := FALSE;$new$),
        (reserve,$old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
          $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND NOT v_coregent_follower_allowed
       AND public.earlybird_exhausted_basic_follower_pair_order(p_request_id) IS NOT NULL THEN
        -- Bind only an existing, exact, settled receipt to the current lease.
        PERFORM FROM public.earlybird_exhausted_basic_follower_pair_sources(p_request_id) expected
        JOIN public.analysis_v2_provider_runs old ON (old.request_id,old.job_key,old.operation_key,old.input_hash)
            =(p_request_id,p_job_key,expected.operation_key,expected.input_hash)
        WHERE p_job_key='track:relationships:collect'
          AND (p_operation_key,p_input_hash,p_actor_id,p_max_charge_usd)
            =(expected.operation_key,expected.input_hash,expected.actor_id,expected.max_charge_usd)
          AND (p_logical_provider,p_credential_slot)=('apify','secondary')
          AND public.earlybird_exhausted_basic_follower_pair_ready(p_request_id)
        FOR UPDATE OF old;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAID_EXHAUSTED_FOLLOWER_PAIR_NEW_CALL_FORBIDDEN'; END IF;
        v_exhausted_follower_pair_replay := TRUE;
    END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$),
        (reserve,$old$              AND NOT v_coregent_follower_allowed
              AND NOT EXISTS ($old$,
          $new$              AND NOT v_coregent_follower_allowed
              AND NOT v_exhausted_follower_pair_replay
              AND NOT EXISTS ($new$),
        (reserve,$old$    IF v_standard_retained_replay THEN$old$,
          $new$    IF v_standard_retained_replay OR v_exhausted_follower_pair_replay THEN$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_EXHAUSTED_FOLLOWER_PAIR_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
