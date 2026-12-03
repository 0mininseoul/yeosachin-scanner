BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.earlybird_basic_final_profile_repairs (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    job_input_hash text NOT NULL CHECK (job_input_hash ~ '^[0-9a-f]{64}$'),
    primary_payload_hash text NOT NULL CHECK (primary_payload_hash ~ '^[0-9a-f]{64}$'),
    fallback_payload_hash text NOT NULL CHECK (fallback_payload_hash ~ '^[0-9a-f]{64}$'),
    enrolled_at timestamptz NOT NULL
);
ALTER TABLE public.earlybird_basic_final_profile_repairs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_basic_final_profile_repairs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_basic_final_profile_repairs FROM PUBLIC, anon, authenticated, service_role;

-- The original four requests and two fallback outcomes are immutable. Only the
-- still-failed member of that exact input may be sent to the details actor.
CREATE FUNCTION public.earlybird_basic_final_profile_missing(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT missing.username::text
    FROM public.analysis_v2_profile_fetch_batches b
    JOIN public.analysis_v2_profile_fetch_outcomes missing ON (missing.request_id,missing.job_key)=(b.request_id,b.job_key)
        AND missing.attempt='fallback' AND missing.source='apify' AND missing.status='failed'
        AND missing.failure_category='incomplete' AND missing.username=b.frozen_unresolved_usernames[missing.ordinal]
    WHERE b.request_id=p_request AND b.job_key='track:profiles:batch:2' AND cardinality(b.requested_usernames)=4
      AND b.frozen_unresolved_usernames=b.requested_usernames[1:2] AND b.fallback_completed_at IS NOT NULL
      AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes x WHERE (x.request_id,x.job_key)=(b.request_id,b.job_key)
            AND x.attempt='fresh_apify' AND x.source='apify' AND x.username=b.requested_usernames[x.ordinal]
            AND (x.ordinal IN (1,2) AND x.status='failed' AND x.failure_category='incomplete'
                OR x.ordinal IN (3,4) AND x.status='success' AND x.profile_snapshot IS NOT NULL))=4
      AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes x WHERE (x.request_id,x.job_key)=(b.request_id,b.job_key)
            AND x.attempt='fallback' AND x.source='apify' AND x.username=b.frozen_unresolved_usernames[x.ordinal])=2
      AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes x WHERE (x.request_id,x.job_key)=(b.request_id,b.job_key)
            AND x.attempt='fallback' AND x.source='apify' AND x.username=b.frozen_unresolved_usernames[x.ordinal]
            AND x.status='success' AND x.profile_snapshot IS NOT NULL)=1;
$$;

CREATE FUNCTION public.earlybird_basic_final_profile_allows_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_final_profile_repairs s
        JOIN public.earlybird_orders o ON o.id=s.order_id AND o.result_request_id=s.request_id
        JOIN public.earlybird_basic_profile_shortfall_recoveries prior ON prior.order_id=o.id
        JOIN public.earlybird_fulfillments f ON f.order_id=o.id AND f.request_id=s.request_id
        JOIN public.analysis_requests r ON r.id=s.request_id AND r.user_id=o.user_id
        JOIN public.analysis_pipeline_jobs j ON j.request_id=r.id AND j.job_key=p_job AND j.input_hash=s.job_input_hash
        JOIN public.analysis_v2_profile_fetch_batches b ON b.request_id=r.id AND b.job_key=p_job
            AND b.primary_payload_hash=s.primary_payload_hash AND b.fallback_payload_hash=s.fallback_payload_hash
        CROSS JOIN LATERAL (SELECT public.earlybird_basic_final_profile_missing(r.id) AS username) candidate
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-repair',ARRAY[
            'profile-repair-v1','apify/instagram-scraper','0.0.692',candidate.username]) key
        WHERE s.request_id=p_request AND p_job='track:profiles:batch:2' AND candidate.username IS NOT NULL
          AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)=(key.operation_key,key.input_hash,'apify','apify/instagram-scraper','secondary',0.0027)
          AND o.paid_at>=timestamptz '2026-12-02 23:34:00+09' AND o.paid_at<timestamptz '2026-12-02 23:34:01+09'
          AND o.status='analysis_in_progress' AND o.plan_id='basic' AND o.actual_amount_krw=3900
          AND o.actual_groble_product_id=o.expected_groble_product_id AND o.concierge_apify_credential_slot='secondary'
          AND f.status='analysis_in_progress' AND f.capacity_acquired_at>=s.enrolled_at
          AND r.status='processing' AND r.pipeline_version='v2' AND r.plan_access_mode_snapshot='production'
          AND r.selected_plan_id_snapshot='basic' AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
          AND public.earlybird_vertex_incident_checkpoint_source(r.id)=prior.source_request_id
          AND j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid' AND j.claim_contract_version=2
          AND j.lease_token=p_claim AND j.lease_expires_at>statement_timestamp() AND b.repair_completed_at IS NULL
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=o.payment_id
            AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                OR coalesce(e.refund_amount_krw,0)>0))
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_final_profile_missing(uuid),
    public.earlybird_basic_final_profile_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidBasicProfileShortfall":true}'::JSONB ELSE '{}'::JSONB END;$old$,
         $new$THEN '{"paidBasicProfileShortfall":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN p_job_key='track:profiles:batch:2' AND EXISTS (
            SELECT FROM public.earlybird_basic_final_profile_repairs scope
            WHERE scope.request_id=p_request_id AND scope.job_input_hash=p_job_input_hash)
            THEN '{"paidBasicProfileFinalRepair":true}'::JSONB ELSE '{}'::JSONB END;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_SHORTFALL_CHARGE_FORBIDDEN'; END IF;$old$,
         $new$p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
        AND NOT public.earlybird_basic_final_profile_allows_charge(p_request_id,p_job_key,p_claim_token,
            p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_SHORTFALL_CHARGE_FORBIDDEN'; END IF;$new$),
        ('public.analysis_v2_profile_repair_username_set(uuid,text)',
         $old$AND primary_outcome.attempt    = 'primary'$old$,
         $new$AND primary_outcome.attempt = CASE WHEN p_job_key='track:profiles:batch:2' AND EXISTS (
              SELECT FROM public.earlybird_basic_final_profile_repairs scope WHERE scope.request_id=p_request_id)
              THEN 'fresh_apify' ELSE 'primary' END$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_FINAL_PROFILE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
