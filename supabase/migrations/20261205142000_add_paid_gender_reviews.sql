BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- Preserve original audit rows and paid AI receipts. Each operator save has an
-- immutable revision for a specific analysis attempt.
CREATE TABLE public.analysis_v2_paid_gender_reviews (
    request_id uuid NOT NULL REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    revision integer NOT NULL CHECK (revision > 0),
    bundle_version integer NOT NULL CHECK (bundle_version > 0),
    decisions jsonb NOT NULL CHECK (jsonb_typeof(decisions) = 'object'),
    operator_hash text NOT NULL CHECK (operator_hash ~ '^[a-f0-9]{64}$'),
    saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (request_id, revision)
);
ALTER TABLE public.analysis_v2_paid_gender_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analysis_v2_paid_gender_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.analysis_v2_paid_gender_reviews FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.admin_paid_gender_review_eligible_v1(p_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT
        FROM public.analysis_requests r
        JOIN public.earlybird_orders o ON (o.result_request_id, o.user_id) = (r.id, r.user_id)
        JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id) = (o.id, r.id)
        JOIN public.users buyer ON buyer.id = o.user_id AND buyer.lifecycle = 'active'
        WHERE r.id = p_request_id AND r.status = 'failed' AND r.pipeline_version = 'v2'
          AND r.plan_access_mode_snapshot = 'production' AND f.status = 'manual_review'
          AND o.status IN ('paid', 'analysis_in_progress') AND NOT o.operator_paid_checkout_pilot
          AND o.seller_reference_confirmed_at IS NOT NULL
          AND o.actual_amount_krw BETWEEN 0 AND o.expected_amount_krw
          AND o.actual_groble_product_id = o.expected_groble_product_id
          AND EXISTS (
              SELECT FROM public.earlybird_webhook_events e
              WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
                  = (o.id,o.payment_id,o.expected_groble_product_id,o.actual_amount_krw,'payment.completed','accepted')
          )
          AND NOT EXISTS (
              SELECT FROM public.earlybird_webhook_events e
              WHERE e.payment_id = o.payment_id AND (
                  e.event_type IN ('payment.cancel_requested','payment.refunded')
                  OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw,0) > 0
              )
          )
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id = o.id)
    );
$$;

-- Use the detailed public roster when its working set survives. A retained
-- audit row needs the canonical feature-candidate identity, not its username fallback.
CREATE FUNCTION public.admin_paid_gender_review_candidates_v1(p_request_id uuid, p_version integer)
RETURNS TABLE(candidate_id text) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT c.candidate_id FROM public.analysis_order_audit_candidates c
    WHERE (c.request_id,c.version) = (p_request_id,p_version)
      AND NOT c.is_private AND c.candidate_id = public.analysis_v2_result_candidate_id(c.username)
      AND (
          EXISTS (SELECT FROM public.analysis_v2_mutual_rows m
              WHERE (m.request_id,m.username) = (p_request_id,c.username)
                AND NOT m.is_private AND m.detailed_ordinal IS NOT NULL)
          OR NOT EXISTS (SELECT FROM public.analysis_v2_mutual_rows m WHERE m.request_id = p_request_id)
      );
$$;

CREATE FUNCTION public.load_admin_paid_gender_review_v1(p_request_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    WITH latest AS (
        SELECT max(b.version) AS version FROM public.analysis_order_audit_bundles b WHERE b.request_id = p_request_id
    ), review AS (
        SELECT v.revision, v.saved_at, v.decisions FROM public.analysis_v2_paid_gender_reviews v
        WHERE v.request_id = p_request_id ORDER BY v.revision DESC LIMIT 1
    ), candidates AS MATERIALIZED (
        SELECT c.candidate_id FROM latest
        CROSS JOIN LATERAL public.admin_paid_gender_review_candidates_v1(p_request_id,latest.version) c
    ), state AS (
        SELECT public.admin_paid_gender_review_eligible_v1(p_request_id)
           AND EXISTS (SELECT FROM candidates) AS editable
    )
    SELECT jsonb_build_object(
        'editable', state.editable,
        'editableCandidateIds', CASE WHEN state.editable THEN (SELECT jsonb_agg(c.candidate_id ORDER BY c.candidate_id) FROM candidates c)
                                    ELSE '[]'::jsonb END,
        'bundleVersion', latest.version,
        'revision', coalesce(review.revision, 0),
        'savedAt', review.saved_at,
        'decisions', coalesce((
            SELECT jsonb_agg(jsonb_build_object('candidateId', item.key, 'decision', item.value) ORDER BY item.key)
            FROM jsonb_each_text(review.decisions) item
            JOIN candidates c ON c.candidate_id = item.key
        ), '[]'::jsonb)
    )
    FROM latest CROSS JOIN state LEFT JOIN review ON true;
$$;

CREATE FUNCTION public.save_admin_paid_gender_review_v1(
    p_request_id uuid, p_bundle_version integer, p_expected_revision integer,
    p_operator_id uuid, p_changes jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    latest_version integer;
    prior_revision integer := 0;
    prior_decisions jsonb := '{}'::jsonb;
    new_decisions jsonb;
BEGIN
    IF p_request_id IS NULL OR p_operator_id IS NULL OR p_bundle_version IS NULL
       OR p_expected_revision IS NULL OR p_expected_revision NOT BETWEEN 0 AND 2147483646
       OR jsonb_typeof(p_changes) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'ADMIN_GENDER_REVIEW_INVALID';
    END IF;
    IF jsonb_array_length(p_changes) NOT BETWEEN 1 AND 900 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'ADMIN_GENDER_REVIEW_INVALID';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
    PERFORM o.id FROM public.earlybird_orders o WHERE o.result_request_id = p_request_id FOR UPDATE;
    IF NOT FOUND OR NOT public.admin_paid_gender_review_eligible_v1(p_request_id) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ADMIN_GENDER_REVIEW_NOT_EDITABLE';
    END IF;

    SELECT max(b.version) INTO latest_version FROM public.analysis_order_audit_bundles b
    WHERE b.request_id = p_request_id;
    SELECT v.revision, v.decisions INTO prior_revision, prior_decisions
    FROM public.analysis_v2_paid_gender_reviews v
    WHERE v.request_id = p_request_id ORDER BY v.revision DESC LIMIT 1;

    IF latest_version IS DISTINCT FROM p_bundle_version
       OR coalesce(prior_revision,0) <> p_expected_revision THEN
        RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'ADMIN_GENDER_REVIEW_STALE';
    END IF;

    IF EXISTS (
        SELECT FROM jsonb_array_elements(p_changes) item
        WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
           OR jsonb_typeof(item->'candidateId') IS DISTINCT FROM 'string'
           OR coalesce(item->>'decision','') NOT IN ('male','female','unknown')
           OR NOT EXISTS (
                SELECT FROM public.admin_paid_gender_review_candidates_v1(p_request_id,latest_version) c
                WHERE c.candidate_id = item->>'candidateId'
           )
    ) OR (SELECT count(DISTINCT item->>'candidateId') FROM jsonb_array_elements(p_changes) item)
        <> jsonb_array_length(p_changes) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'ADMIN_GENDER_REVIEW_INVALID_CANDIDATES';
    END IF;

    SELECT jsonb_object_agg(item->>'candidateId',item->>'decision') INTO new_decisions
    FROM jsonb_array_elements(p_changes) item;

    SELECT coalesce(jsonb_object_agg(item.key,item.value),'{}'::jsonb) INTO prior_decisions
    FROM jsonb_each(coalesce(prior_decisions,'{}'::jsonb)) item
    JOIN public.admin_paid_gender_review_candidates_v1(p_request_id,latest_version) c ON c.candidate_id = item.key;

    new_decisions := prior_decisions || new_decisions;
    IF (SELECT count(*) FROM jsonb_object_keys(new_decisions)) > 900 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'ADMIN_GENDER_REVIEW_TOO_MANY_CANDIDATES';
    END IF;

    INSERT INTO public.analysis_v2_paid_gender_reviews(request_id,revision,bundle_version,decisions,operator_hash)
    VALUES (p_request_id,p_expected_revision+1,latest_version,new_decisions,
            encode(sha256(convert_to('paid-gender-review-operator:v1'||chr(10)||p_operator_id::text,'UTF8')),'hex'));

    RETURN public.load_admin_paid_gender_review_v1(p_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_paid_gender_review_eligible_v1(uuid),
    public.admin_paid_gender_review_candidates_v1(uuid,integer),
    public.load_admin_paid_gender_review_v1(uuid),public.save_admin_paid_gender_review_v1(uuid,integer,integer,uuid,jsonb)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_admin_paid_gender_review_v1(uuid),
    public.save_admin_paid_gender_review_v1(uuid,integer,integer,uuid,jsonb) TO service_role;
COMMIT;
