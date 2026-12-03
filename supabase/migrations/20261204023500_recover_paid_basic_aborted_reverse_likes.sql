BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_basic_reverse_like_recoveries (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    operation_key text NOT NULL CHECK (operation_key ~ '^candidate-likers:[a-f0-9]{64}$'),
    input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
    enrolled_at timestamptz NOT NULL
);
ALTER TABLE public.paid_basic_reverse_like_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_reverse_like_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_basic_reverse_like_recoveries FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.can_retry_paid_basic_reverse_likes(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_operation_key text, p_input_hash text
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_reverse_like_recoveries scope
        JOIN public.earlybird_orders paid ON paid.id = scope.order_id AND paid.result_request_id = scope.request_id
        JOIN public.earlybird_fulfillments f ON f.order_id = paid.id AND f.request_id = scope.request_id
        JOIN public.analysis_pipeline_jobs job ON job.request_id = scope.request_id AND job.job_key = p_job_key
        JOIN public.analysis_v2_provider_runs prior ON (prior.request_id,prior.job_key,prior.operation_key,prior.input_hash) =
            (scope.request_id,job.job_key,scope.operation_key,scope.input_hash)
        WHERE scope.request_id = p_request_id AND p_job_key = 'track:reverse-likes:collect'
          AND (scope.operation_key,scope.input_hash) = (p_operation_key,p_input_hash)
          AND paid.paid_at >= timestamptz '2026-12-04 01:04:50+09'
          AND paid.paid_at < timestamptz '2026-12-04 01:04:51+09'
          AND paid.plan_id = 'basic' AND paid.actual_amount_krw = 3900
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND paid.status = 'analysis_in_progress' AND f.status = 'analysis_in_progress'
          AND f.capacity_acquired_at >= scope.enrolled_at
          AND job.dispatch_generation >= 2
          AND (job.status,job.claim_workload_role,job.claim_contract_version) = ('processing','paid',2)
          AND job.lease_token = p_claim_token AND job.lease_expires_at > statement_timestamp()
          AND prior.status = 'aborted' AND prior.logical_provider = 'apify'
          AND prior.actor_id = 'datadoping/instagram-likes-scraper' AND prior.credential_slot = 'secondary'
          AND prior.max_charge_usd = 1.55 AND prior.actual_usage_usd = 0.67730
          AND prior.run_id IS NOT NULL AND prior.run_started_at IS NOT NULL AND prior.terminalized_at IS NOT NULL
          AND prior.usage_reconciled_at IS NOT NULL
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = paid.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested')
                OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw,0) > 0))
    );
$$;

REVOKE ALL ON FUNCTION public.can_retry_paid_basic_reverse_likes(uuid,text,uuid,text,text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_retry_paid_basic_reverse_likes(uuid,text,uuid,text,text) TO service_role;

DO $migration$
DECLARE
    routine constant regprocedure :=
        'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    definition text := pg_get_functiondef(routine);
    before_text constant text :=
        '    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);';
    after_text constant text := $patch$    IF p_job_key = 'track:reverse-likes:collect' AND EXISTS (
        SELECT FROM public.paid_basic_reverse_like_recoveries scope
        WHERE scope.request_id = p_request_id AND p_operation_key IS DISTINCT FROM scope.operation_key
          AND NOT EXISTS (
            SELECT FROM public.paid_coupon_profile_replay_provider_key(
                'candidate-likers',ARRAY['paid-basic-reverse-like-retry-v1',scope.input_hash]) binding
            WHERE (p_operation_key,p_input_hash) = (binding.operation_key,binding.input_hash)
              AND p_logical_provider = 'apify' AND p_actor_id = 'datadoping/instagram-likes-scraper'
              AND p_credential_slot = 'secondary' AND p_max_charge_usd = 1.55
              AND public.can_retry_paid_basic_reverse_likes(
                p_request_id,p_job_key,p_claim_token,scope.operation_key,scope.input_hash)
          )
    ) THEN RAISE EXCEPTION 'PAID_BASIC_REVERSE_LIKE_RESCUE_NOT_AUTHORIZED'; END IF;
$patch$ || before_text;
BEGIN
    IF cardinality(string_to_array(definition,before_text)) <> 2
    THEN RAISE EXCEPTION 'PAID_BASIC_REVERSE_LIKE_RESERVE_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(definition,before_text,after_text);
END;
$migration$;

COMMIT;
