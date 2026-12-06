BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='15s';

-- Exact already-paid order with its current signed review.
CREATE FUNCTION public.paid_basic_1700_signed_review_order(p_request uuid,p_revision integer,p_bundle integer)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON
          (r.id,r.user_id,r.preflight_id,r.idempotency_key)=(p_request,o.user_id,o.preflight_id,'earlybird:'||o.id::text||'.r1')
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,r.id)
    JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id,g.revision,g.bundle_version)=(r.id,p_revision,p_bundle)
    WHERE (o.result_request_id,o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.paid_at) =
       (p_request,'basic',3900,3900,timestamptz '2026-12-02 17:00:53.955225+09')
      AND (p_revision,p_bundle)=(1,6)
      AND (SELECT count(*) FROM jsonb_object_keys(g.decisions))=80
      AND o.seller_reference_confirmed_at IS NOT NULL AND NOT o.operator_paid_checkout_pilot
      AND o.actual_groble_product_id=o.expected_groble_product_id
      AND (r.pipeline_version,r.plan_access_mode_snapshot)=('v2','production')
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w
          WHERE (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.event_type,w.disposition)=
              (o.id,o.payment_id,o.expected_groble_product_id,3900,'payment.completed','accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id AND
         (w.event_type IN ('payment.refunded','payment.cancel_requested') OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0));
$$;

DO $migration$
DECLARE p record; body text;
    resume constant text:='public.resume_saved_paid_gender_review(uuid,integer,integer,text)';
    apply_review constant text:='public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)';
BEGIN
    FOR p IN SELECT * FROM (VALUES
      (resume,$old$AND (o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'$old$,
              $new$AND (o.id=public.paid_basic_1700_signed_review_order(p_request_id,p_revision,p_bundle_version)
           OR o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'$new$),
      (resume,$old$AND (o.paid_at < timestamp with time zone '2026-12-02 20:47:49+09'$old$,
              $new$AND (o.id=public.paid_basic_1700_signed_review_order(p_request_id,p_revision,p_bundle_version)
           OR o.paid_at < timestamp with time zone '2026-12-02 20:47:49+09'$new$),
      (resume,'IF paid.id=public.earlybird_basic_1920_following_order(p_request_id) THEN',
              $new$IF paid.id=public.paid_basic_1700_signed_review_order(p_request_id,p_revision,p_bundle_version) THEN
        selected_count := 148;
        publication_floor := 82;
    ELSIF paid.id=public.earlybird_basic_1920_following_order(p_request_id) THEN$new$),
      (resume,'WHEN selected_count IN (121,130) THEN 5','WHEN selected_count IN (121,130,148) THEN 5'),
      (resume,'    IF selected_count=121 AND (',
              $new$    IF selected_count=148 AND (job.dispatch_generation,job.attempt_count) IS DISTINCT FROM (1,1)
    THEN RETURN 'blocked'; END IF;
    IF selected_count=121 AND ($new$),
      (apply_review,'    SELECT CASE'||chr(10)||'        WHEN o.paid_at',
              $new$    SELECT CASE
        WHEN o.id=public.paid_basic_1700_signed_review_order(p_request_id,p_revision,p_bundle_version) THEN 148
        WHEN o.paid_at$new$),
      (apply_review,'WHEN 130 THEN 72 END','WHEN 130 THEN 72 WHEN 148 THEN 82 END')
    ) patch(signature,anchor,replacement) LOOP
        body:=pg_get_functiondef(p.signature::regprocedure);
        IF cardinality(string_to_array(body,p.anchor))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1700_SIGNED_REVIEW_ROUTINE_DRIFT %',p.signature; END IF;
        EXECUTE replace(body,p.anchor,p.replacement);
    END LOOP;
END;
$migration$;
REVOKE ALL ON FUNCTION public.paid_basic_1700_signed_review_order(uuid,integer,integer) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
