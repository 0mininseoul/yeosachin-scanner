BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- Only the signed paid admission and its linked live request can share a buyer.
-- Neither the order-key shape nor the product plan alone is payment proof.
CREATE FUNCTION public.analysis_v2_parallel_paid_order(
    p_user_id uuid, p_preflight_id uuid, p_target text, p_order_key text,
    p_request_id uuid, p_allow_unlinked boolean
)
RETURNS TABLE (order_id uuid, payment_id text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT o.id, o.payment_id::text
    FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON f.order_id = o.id
    JOIN public.analysis_preflights p ON p.id = o.preflight_id AND p.user_id = o.user_id
    JOIN public.users u ON u.id = o.user_id
    WHERE (o.user_id, o.preflight_id, lower(o.target_instagram_id))
        = (p_user_id, p_preflight_id, lower(p_target))
      AND p_order_key = 'earlybird:' || o.id::text
      AND lower(p.target_instagram_id) = lower(o.target_instagram_id)
      AND (p.access_mode, p.admission_status, p.admission_dispatch_workload_role, p.admission_dispatch_contract_version)
          = ('production','ready','paid',2)
      AND p.admission_entitlement_jti_hash = encode(
          sha256(convert_to('earlybird-fulfillment-admission-v1' || chr(10) || o.id::text, 'UTF8')), 'hex')
      AND p.admission_selected_plan_id = o.plan_id
      AND o.plan_id IN ('basic', 'standard', 'plus')
      AND (u.account_class, u.traffic_class, u.lifecycle) = ('production','external','active')
      AND o.seller_reference_confirmed_at IS NOT NULL AND o.paid_at IS NOT NULL AND o.payment_id IS NOT NULL
      AND (o.actual_amount_krw > 0 OR (o.actual_amount_krw = 0 AND o.disclosure_version = 'earlybird-auto-email-v4'))
      AND o.actual_amount_krw <= o.expected_amount_krw
      AND o.actual_groble_product_id = o.expected_groble_product_id
      AND f.operator_admitted_at IS NOT NULL AND f.capacity_queued_at IS NOT NULL AND f.capacity_acquired_at IS NOT NULL
      AND (
          (p_allow_unlinked AND o.status = 'paid' AND f.status IN ('admission_pending', 'retryable_failure')
              AND p.status = 'ready' AND p.consumed_request_id IS NULL
              AND f.request_id IS NULL AND o.result_request_id IS NULL)
          OR
          ((o.status,f.status,p.status) = ('analysis_in_progress','analysis_in_progress','consumed')
              AND (o.result_request_id,f.request_id,p.consumed_request_id) = (p_request_id,p_request_id,p_request_id))
      )
      AND EXISTS (
          SELECT FROM public.earlybird_webhook_events e
          WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
              = (o.id,o.payment_id,o.actual_groble_product_id,o.actual_amount_krw,'payment.completed','accepted')
      )
      AND NOT EXISTS (
          SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = o.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested')
                  OR e.refunded_at IS NOT NULL OR COALESCE(e.refund_amount_krw,0)>0)
      );
$$;

CREATE FUNCTION public.analysis_v2_buyer_active_request_conflict(
    p_user_id uuid, p_preflight_id uuid, p_target text, p_order_key text,
    p_pipeline text, p_access_mode text, p_request_id uuid, p_allow_unlinked boolean
)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH incoming AS MATERIALIZED (
        SELECT candidate.* FROM public.analysis_v2_parallel_paid_order(
            p_user_id,p_preflight_id,p_target,p_order_key,p_request_id,p_allow_unlinked) candidate
        WHERE (p_pipeline,p_access_mode) = ('v2','production')
    )
    SELECT EXISTS (
        SELECT FROM public.analysis_requests active
        WHERE active.user_id = p_user_id AND active.status IN ('pending','processing')
          AND active.id IS DISTINCT FROM p_request_id
          AND NOT EXISTS (
              SELECT FROM incoming
              JOIN LATERAL public.analysis_v2_parallel_paid_order(
                  active.user_id,active.preflight_id,active.target_instagram_id,active.idempotency_key,active.id,false
              ) existing
                ON existing.order_id <> incoming.order_id AND existing.payment_id <> incoming.payment_id
              WHERE active.preflight_id <> p_preflight_id
                AND lower(active.target_instagram_id) <> lower(p_target)
                AND (active.pipeline_version,active.plan_access_mode_snapshot) = ('v2','production')
          )
    );
$$;

CREATE FUNCTION public.lock_analysis_v2_active_buyer(p_user_id uuid)
RETURNS void LANGUAGE sql STRICT SET search_path = '' AS $$
    SELECT pg_advisory_xact_lock(hashtextextended('analysis-v2-active-buyer:' || p_user_id::text,0));
$$;

CREATE OR REPLACE FUNCTION public.reject_concurrent_analysis_request()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NEW.status NOT IN ('pending','processing') THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status IN ('pending','processing')
       AND (OLD.user_id,OLD.preflight_id,OLD.target_instagram_id,OLD.idempotency_key,
            OLD.pipeline_version,OLD.plan_access_mode_snapshot)
           IS NOT DISTINCT FROM
           (NEW.user_id,NEW.preflight_id,NEW.target_instagram_id,NEW.idempotency_key,
            NEW.pipeline_version,NEW.plan_access_mode_snapshot) THEN RETURN NEW; END IF;

    -- Run the predicate in a separate statement after acquiring the buyer lock.
    PERFORM public.lock_analysis_v2_active_buyer(NEW.user_id);
    IF public.analysis_v2_buyer_active_request_conflict(
        NEW.user_id,NEW.preflight_id,NEW.target_instagram_id,NEW.idempotency_key,
        NEW.pipeline_version,NEW.plan_access_mode_snapshot,NEW.id,TG_OP = 'INSERT'
    ) THEN RAISE EXCEPTION 'ANALYSIS_ALREADY_IN_PROGRESS'; END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER reject_concurrent_analysis_request ON public.analysis_requests;
CREATE TRIGGER reject_concurrent_analysis_request
    BEFORE INSERT OR UPDATE OF status,user_id,preflight_id,target_instagram_id,idempotency_key,
        pipeline_version,plan_access_mode_snapshot ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.reject_concurrent_analysis_request();

-- Keep declarative duplicate-target and legacy admission protection. The shared
-- trigger enforces the paid proof and mutually excludes legacy and paid work.
CREATE UNIQUE INDEX idx_analysis_requests_one_active_per_buyer_target
    ON public.analysis_requests(user_id,lower(target_instagram_id))
    WHERE status IN ('pending','processing');
CREATE UNIQUE INDEX idx_analysis_requests_one_active_legacy_per_buyer
    ON public.analysis_requests(user_id)
    WHERE status IN ('pending','processing') AND (
        pipeline_version IS DISTINCT FROM 'v2' OR plan_access_mode_snapshot IS DISTINCT FROM 'production'
        OR COALESCE(idempotency_key,'') !~ '^earlybird:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    );
DROP INDEX public.idx_analysis_requests_one_active_per_user;

DO $patch$
DECLARE
    body text := pg_get_functiondef('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)'::regprocedure);
    old_guard text := $old$    IF EXISTS (SELECT 1 FROM public.analysis_requests AS active_request WHERE active_request.user_id = v_order.user_id
        AND active_request.status IN ('pending', 'processing')) THEN$old$;
    new_guard text := $new$    PERFORM public.lock_analysis_v2_active_buyer(v_order.user_id);
    IF public.analysis_v2_buyer_active_request_conflict(
        v_order.user_id,v_order.preflight_id,v_order.target_instagram_id,
        CASE WHEN EXISTS (
            SELECT FROM public.analysis_requests prior
            WHERE prior.user_id = v_order.user_id AND prior.idempotency_key = 'earlybird:'||v_order.id::text
        ) THEN NULL ELSE 'earlybird:'||v_order.id::text END,
        'v2','production',NULL,true
    ) THEN$new$;
BEGIN
    IF cardinality(string_to_array(body,old_guard)) <> 2 THEN
        RAISE EXCEPTION 'PAID_BUYER_ACTIVE_REQUEST_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(body,old_guard,new_guard);
END;
$patch$;

REVOKE ALL ON FUNCTION public.analysis_v2_parallel_paid_order(uuid,uuid,text,text,uuid,boolean),
    public.analysis_v2_buyer_active_request_conflict(uuid,uuid,text,text,text,text,uuid,boolean),
    public.lock_analysis_v2_active_buyer(uuid)
    FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
