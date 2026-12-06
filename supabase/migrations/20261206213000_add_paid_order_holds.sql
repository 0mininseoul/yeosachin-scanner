-- Operator holds for paid orders that stopped in manual review and should not be
-- worked on for now (for example, the buyer withdrew). A hold is only a marker: it
-- leaves the order, its fulfillment and its payment untouched, never refunds, keeps
-- the order in revenue, and can be released to put it back in the precision-review list.
-- A hold only counts while the order is still stopped in the same manual-review episode
-- it was placed in: once the fulfillment leaves manual review (a resume) or stops again
-- later, the order shows and alerts as usual and needs a new hold.

BEGIN;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.paid_order_holds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    reason text NOT NULL CHECK (reason IN ('buyer_withdrawn', 'awaiting_customer', 'other')),
    held_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    held_by_hash text NOT NULL CHECK (held_by_hash ~ '^[0-9a-f]{64}$'),
    released_at timestamptz,
    released_by_hash text CHECK (released_by_hash IS NULL OR released_by_hash ~ '^[0-9a-f]{64}$'),
    CHECK ((released_at IS NULL) = (released_by_hash IS NULL)),
    CHECK (released_at IS NULL OR released_at >= held_at)
);

-- At most one active hold per order; released holds stay as history.
CREATE UNIQUE INDEX paid_order_holds_active_key
    ON public.paid_order_holds (order_id)
    WHERE released_at IS NULL;

ALTER TABLE public.paid_order_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_order_holds FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_order_holds FROM PUBLIC, anon, authenticated, service_role;

-- Holds or releases one order for the console operator. Only an order whose
-- fulfillment stopped in manual review can be held, so a hold never sits on a
-- running analysis. Returns the active hold, or {"hold": null} after a release.
CREATE FUNCTION public.set_admin_order_hold_v1(
    p_order_id uuid,
    p_operator_id uuid,
    p_action text,
    p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_order public.earlybird_orders%ROWTYPE;
    v_fulfillment_status text;
    v_manual_review_at timestamptz;
    v_operator_hash text;
    v_hold public.paid_order_holds%ROWTYPE;
BEGIN
    IF p_order_id IS NULL OR p_operator_id IS NULL OR p_action IS NULL
       OR p_action NOT IN ('hold', 'release')
       OR (p_action = 'hold' AND (p_reason IS NULL
           OR p_reason NOT IN ('buyer_withdrawn', 'awaiting_customer', 'other')))
       OR (p_action = 'release' AND p_reason IS NOT NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'ADMIN_ORDER_HOLD_INVALID';
    END IF;
    v_operator_hash := encode(sha256(convert_to(
        'paid-order-hold-operator:v1' || chr(10) || p_operator_id::text, 'UTF8')), 'hex');

    SELECT * INTO v_order FROM public.earlybird_orders o WHERE o.id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'ADMIN_ORDER_HOLD_INVALID';
    END IF;

    IF p_action = 'hold' THEN
        SELECT f.status, f.manual_review_at INTO v_fulfillment_status, v_manual_review_at
        FROM public.earlybird_fulfillments f WHERE f.order_id = p_order_id FOR UPDATE;
        IF v_order.paid_at IS NULL OR v_order.status NOT IN ('paid', 'analysis_in_progress')
           OR v_fulfillment_status IS DISTINCT FROM 'manual_review' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ADMIN_ORDER_HOLD_NOT_HOLDABLE';
        END IF;
        -- A hold from an earlier manual-review episode no longer counts; close it.
        UPDATE public.paid_order_holds h
        SET released_at = greatest(clock_timestamp(), h.held_at), released_by_hash = v_operator_hash
        WHERE h.order_id = p_order_id AND h.released_at IS NULL
          AND h.held_at < v_manual_review_at;
        IF EXISTS (SELECT FROM public.paid_order_holds h
                   WHERE h.order_id = p_order_id AND h.released_at IS NULL) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ADMIN_ORDER_HOLD_ALREADY_HELD';
        END IF;
        INSERT INTO public.paid_order_holds (order_id, reason, held_by_hash)
        VALUES (p_order_id, p_reason, v_operator_hash)
        RETURNING * INTO v_hold;
        RETURN pg_catalog.jsonb_build_object('hold', pg_catalog.jsonb_build_object(
            'reason', v_hold.reason, 'heldAt', v_hold.held_at));
    END IF;

    UPDATE public.paid_order_holds h
    SET released_at = greatest(clock_timestamp(), h.held_at), released_by_hash = v_operator_hash
    WHERE h.order_id = p_order_id AND h.released_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ADMIN_ORDER_HOLD_NOT_HELD';
    END IF;
    RETURN pg_catalog.jsonb_build_object('hold', NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.set_admin_order_hold_v1(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_admin_order_hold_v1(uuid, uuid, text, text) TO service_role;

-- The console order list: show the hold that still counts on paid and in-progress orders,
-- say whether the order can be held now ('holdable'), add an 'analysis_on_hold' filter,
-- and keep held orders out of the paid / in-progress /
-- precision-review filters. The detail loader reads through this function too.
DO $hold$
DECLARE
    routine constant regprocedure := 'public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)'::regprocedure;
    definition text := pg_catalog.pg_get_functiondef(routine);
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (1, $a$'cancelled', 'refund_pending', 'refunded'
       )) THEN$a$,
            $b$'cancelled', 'refund_pending', 'refunded', 'analysis_on_hold'
       )) THEN$b$),
        (2, $a$) ELSE FALSE END AS precision_review
$a$,
            $b$) ELSE FALSE END AS precision_review,
            (orders.status IN ('paid', 'analysis_in_progress') AND EXISTS (
                SELECT 1 FROM public.paid_order_holds AS hold
                JOIN public.earlybird_fulfillments AS hold_fulfillment ON hold_fulfillment.order_id = hold.order_id
                WHERE hold.order_id = orders.id AND hold.released_at IS NULL
                  AND hold_fulfillment.status = 'manual_review'
                  AND hold.held_at >= COALESCE(hold_fulfillment.manual_review_at, '-infinity'::timestamptz)
            )) AS held,
            (orders.status IN ('paid', 'analysis_in_progress') AND orders.paid_at IS NOT NULL AND EXISTS (
                SELECT 1 FROM public.earlybird_fulfillments AS hold_fulfillment
                WHERE hold_fulfillment.order_id = orders.id AND hold_fulfillment.status = 'manual_review'
            )) AS hold_eligible
$b$),
        (3, $a$WHEN 'precision_review' THEN 'analysis_in_progress'
              ELSE p_status END)$a$,
            $b$WHEN 'precision_review' THEN 'analysis_in_progress'
              WHEN 'analysis_on_hold' THEN orders.status
              ELSE p_status END)$b$),
        (4, $a$WHEN 'precision_review' THEN candidate.precision_review
            ELSE TRUE END$a$,
            $b$WHEN 'precision_review' THEN candidate.precision_review
            WHEN 'analysis_on_hold' THEN candidate.held
            ELSE TRUE END
          AND (NOT candidate.held OR p_status IS NULL OR p_status NOT IN (
              'paid', 'recovery_waiting', 'analysis_in_progress', 'analysis_delayed', 'precision_review'))$b$),
        (5, $a$'recoveryWaiting', page.recovery_waiting,
$a$,
            $b$'recoveryWaiting', page.recovery_waiting,
        'hold', CASE WHEN page.held THEN (
            SELECT pg_catalog.jsonb_build_object('reason', hold.reason, 'heldAt', hold.held_at)
            FROM public.paid_order_holds AS hold
            WHERE hold.order_id = page.id AND hold.released_at IS NULL
        ) END,
        'holdable', page.hold_eligible AND NOT page.held,
$b$)
    ) AS p(n, anchor, replacement) ORDER BY n
    LOOP
        IF (length(definition) - length(replace(definition, patch.anchor, ''))) / length(patch.anchor) <> 1 THEN
            RAISE EXCEPTION 'ADMIN_ORDERS_HOLD_ROUTINE_DRIFT %', patch.n;
        END IF;
        definition := replace(definition, patch.anchor, patch.replacement);
    END LOOP;
    EXECUTE definition;
END;
$hold$;

-- Held orders do not alert. A pending alert for an order that gets held is superseded
-- by the next claim, because the order is no longer a candidate.
CREATE OR REPLACE FUNCTION public.paid_analysis_alert_candidates_v1()
RETURNS TABLE (order_id uuid, kind text, episode_at timestamptz)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT o.id,
           CASE WHEN f.status = 'manual_review' THEN 'manual_review' ELSE 'slow' END,
           CASE WHEN f.status = 'manual_review' THEN f.manual_review_at ELSE o.paid_at END
    FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON f.order_id = o.id
    WHERE o.status IN ('paid', 'analysis_in_progress')
      -- Paid orders, and fully discounted coupon orders that run the same automatic path.
      AND (o.actual_amount_krw > 0
           OR (o.actual_amount_krw = 0 AND o.disclosure_version = 'earlybird-auto-email-v4'))
      AND NOT (f.status = 'manual_review' AND EXISTS (
          SELECT FROM public.paid_order_holds h
          WHERE h.order_id = o.id AND h.released_at IS NULL
            AND h.held_at >= COALESCE(f.manual_review_at, '-infinity'::timestamptz)))
      AND (
          -- Stopped in the last two days, however old the payment, so a resumed order
          -- that stops again alerts again. Old backlogs never flood the channel.
          (f.status = 'manual_review' AND f.manual_review_at > clock_timestamp() - interval '2 days')
          -- Still not done 30 minutes after a payment from the last two days. An automatic
          -- order can also wait in awaiting_operator when its admission call failed.
          OR (o.paid_at > clock_timestamp() - interval '2 days'
              AND o.paid_at < clock_timestamp() - interval '30 minutes'
              AND (f.status IN ('admission_pending', 'analysis_in_progress', 'retryable_failure')
                   OR (f.status = 'awaiting_operator'
                       AND o.disclosure_version = 'earlybird-auto-email-v4')))
      )
$$;

REVOKE ALL ON FUNCTION public.paid_analysis_alert_candidates_v1() FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
