BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_relationship_coverage_rollout (
    singleton boolean PRIMARY KEY CHECK (singleton),
    starts_at timestamptz
);
ALTER TABLE public.paid_relationship_coverage_rollout ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_relationship_coverage_rollout FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_relationship_coverage_rollout FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public.paid_relationship_coverage_rollout VALUES (true, NULL);

ALTER TABLE public.analysis_requests
    ADD COLUMN relationship_coverage_policy text,
    ADD CONSTRAINT analysis_requests_relationship_coverage_policy_check
        CHECK (relationship_coverage_policy = 'allow_missing_10_v1') NOT VALID;
ALTER TABLE public.analysis_v2_relationship_sides
    ADD COLUMN relationship_coverage_policy text,
    ADD CONSTRAINT analysis_v2_relationship_sides_policy_check
        CHECK (relationship_coverage_policy = 'allow_missing_10_v1') NOT VALID;
ALTER TABLE public.analysis_v2_result_summaries
    ADD COLUMN relationship_coverage_policy text,
    ADD CONSTRAINT analysis_v2_result_summaries_relationship_policy_check
        CHECK (relationship_coverage_policy = 'allow_missing_10_v1') NOT VALID;

-- The signed order and activation time are only consulted on original admission.
-- Existing requests, successor generations and operator pilots keep the legacy rule.
CREATE FUNCTION public.pin_original_paid_relationship_coverage_policy()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.relationship_coverage_policy IS DISTINCT FROM OLD.relationship_coverage_policy THEN
            RAISE EXCEPTION 'ANALYSIS_V2_RELATIONSHIP_COVERAGE_POLICY_IMMUTABLE';
        END IF;
        RETURN NEW;
    END IF;

    NEW.relationship_coverage_policy := NULL;
    IF NEW.pipeline_version = 'v2'
       AND NEW.plan_access_mode_snapshot = 'production'
       AND NEW.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
        IF EXISTS (
           SELECT 1
           FROM public.paid_relationship_coverage_rollout AS rollout
           JOIN public.earlybird_orders AS paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid
           WHERE rollout.singleton
             AND rollout.starts_at <= statement_timestamp()
             AND paid.paid_at >= rollout.starts_at
             AND (paid.user_id, paid.preflight_id, paid.plan_id)
                  = (NEW.user_id, NEW.preflight_id, NEW.selected_plan_id_snapshot)
             AND paid.status = 'paid'
             AND paid.result_request_id IS NULL
             AND paid.seller_reference_confirmed_at IS NOT NULL
             AND NOT paid.operator_paid_checkout_pilot
             AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw
             AND paid.actual_groble_product_id = paid.expected_groble_product_id
             AND EXISTS (
                 SELECT 1 FROM public.earlybird_webhook_events AS event
                 WHERE (event.order_id, event.payment_id, event.product_id, event.amount_krw)
                       = (paid.id, paid.payment_id, paid.expected_groble_product_id, paid.actual_amount_krw)
                   AND (event.event_type, event.disposition) = ('payment.completed', 'accepted')
             )
             AND NOT EXISTS (
                 SELECT 1 FROM public.earlybird_webhook_events AS event
                 WHERE event.payment_id = paid.payment_id
                   AND (event.event_type IN ('payment.refunded', 'payment.cancel_requested')
                        OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw, 0) > 0)
             )
        ) THEN
            NEW.relationship_coverage_policy := 'allow_missing_10_v1';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.pin_original_paid_relationship_coverage_policy()
    FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER pin_original_paid_relationship_coverage_policy
    BEFORE INSERT OR UPDATE OF relationship_coverage_policy ON public.analysis_requests
    FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_relationship_coverage_policy();

CREATE FUNCTION public.analysis_v2_relationship_coverage_met(
    p_policy text, p_declared integer, p_collected integer
)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
    SELECT coalesce(p_declared >= 0 AND p_collected BETWEEN 0 AND p_declared AND CASE
        WHEN p_policy IS NULL THEN p_collected::bigint * 100 >= p_declared::bigint * 99
        WHEN p_policy = 'allow_missing_10_v1' THEN p_collected >= p_declared - least(p_declared / 10, 10)
        ELSE false
    END, false);
$$;

CREATE FUNCTION public.analysis_v2_relationship_coverage_policy_json(p_policy text)
RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
    SELECT CASE WHEN p_policy IS NULL THEN '{}'::jsonb
                ELSE pg_catalog.jsonb_build_object('relationshipCoveragePolicy', p_policy) END;
$$;
REVOKE ALL ON FUNCTION public.analysis_v2_relationship_coverage_met(text, integer, integer),
    public.analysis_v2_relationship_coverage_policy_json(text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.analysis_v2_relationship_coverage_met(text, integer, integer),
    public.analysis_v2_relationship_coverage_policy_json(text) TO service_role;

ALTER TABLE public.analysis_v2_relationship_sides
    DROP CONSTRAINT analysis_v2_relationship_sides_count_check,
    ADD CONSTRAINT analysis_v2_relationship_sides_count_check CHECK (
        declared_count BETWEEN 0 AND 1200
        AND collected_count BETWEEN 0 AND declared_count
        AND (
            (declared_count = 0 AND collected_count = 0 AND coverage_bps = 10000)
            OR (
                declared_count > 0
                AND (
                    public.analysis_v2_relationship_coverage_met(
                        relationship_coverage_policy, declared_count, collected_count)
                    OR (relationship_coverage_policy IS NULL AND (
                        public.analysis_v2_basic_0251_coverage_exception(
                            request_id, side, provider, provider_run_id, declared_count, collected_count)
                        OR public.analysis_v2_basic_1850_coverage_exception(
                            request_id, side, provider, provider_run_id, declared_count, collected_count)
                    ))
                )
                AND coverage_bps = (collected_count::integer * 10000) / declared_count
            )
        )
    ) NOT VALID;

ALTER TABLE public.analysis_v2_result_summaries
    DROP CONSTRAINT analysis_v2_result_summary_coverage_check,
    ADD CONSTRAINT analysis_v2_result_summary_coverage_check CHECK (
        followers_declared BETWEEN 0 AND 1200
        AND followers_collected BETWEEN 0 AND followers_declared
        AND following_declared BETWEEN 0 AND 1200
        AND following_collected BETWEEN 0 AND following_declared
        AND (
            public.analysis_v2_relationship_coverage_met(
                relationship_coverage_policy, followers_declared, followers_collected)
            OR (relationship_coverage_policy IS NULL AND (
                ((plan_id, following_declared, following_collected) = ('basic', 357, 356)
                    AND public.analysis_v2_basic_0251_shortfall_request(
                        request_id, followers_declared, followers_collected))
                OR ((plan_id, following_declared, following_collected) = ('basic', 343, 341)
                    AND public.analysis_v2_basic_1850_shortfall_request(
                        request_id, followers_declared, followers_collected))
            ))
        )
        AND public.analysis_v2_relationship_coverage_met(
            relationship_coverage_policy, following_declared, following_collected)
    ) NOT VALID;

-- Keep existing RPC signatures and order-specific guards. Fail if an anchor changed.
DO $migration$
DECLARE
    patch record;
    definition text;
    collected_call constant regprocedure :=
        'public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)'::regprocedure;
    gate_start constant text := $anchor$    IF v_collected_count > p_declared_count
       OR (
           v_collected_count * 100 < p_declared_count * 99$anchor$;
    gate_end constant text := $anchor$    v_coverage_bps := CASE$anchor$;
    request_guard constant text := $anchor$       )::INTEGER THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_EVIDENCE_NOT_ACTIVE',
            ERRCODE = 'P0001';
    END IF;$anchor$;
    gate_start_pos integer;
    gate_end_pos integer;
    coverage_gate text;
BEGIN
    definition := pg_get_functiondef(collected_call);
    IF cardinality(string_to_array(definition, gate_start)) <> 2
       OR cardinality(string_to_array(definition, gate_end)) <> 2
       OR cardinality(string_to_array(definition, request_guard)) <> 2 THEN
        RAISE EXCEPTION 'RELATIONSHIP_COVERAGE_CHECKPOINT_GATE_DRIFT';
    END IF;
    gate_start_pos := strpos(definition,gate_start);
    gate_end_pos := strpos(definition,gate_end);
    IF gate_end_pos <= gate_start_pos THEN
        RAISE EXCEPTION 'RELATIONSHIP_COVERAGE_CHECKPOINT_GATE_DRIFT';
    END IF;
    coverage_gate := substr(definition,gate_start_pos,gate_end_pos-gate_start_pos);
    definition := replace(definition,coverage_gate,'');
    coverage_gate := replace(coverage_gate,
        'v_collected_count * 100 < p_declared_count * 99',
        'NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)');
    definition := replace(definition,request_guard,request_guard || chr(10) || coverage_gate);
    EXECUTE definition;

    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        )) || CASE WHEN public.paid_coupon_profile_replay_source$old$,
         $new$        )) || CASE WHEN p_job_key='track:relationships:collect' THEN
            public.analysis_v2_relationship_coverage_policy_json(v_request.relationship_coverage_policy)
            ELSE '{}'::jsonb END
        || CASE WHEN public.paid_coupon_profile_replay_source$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$           OR v_side.result_hash IS DISTINCT FROM $old$,
         $new$           OR v_side.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy
           OR v_side.result_hash IS DISTINCT FROM $new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$        coverage_bps,
        input_hash,$old$,
         $new$        coverage_bps,
        relationship_coverage_policy,
        input_hash,$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$        v_coverage_bps,
        p_input_hash,$old$,
         $new$        v_coverage_bps,
        v_request.relationship_coverage_policy,
        p_input_hash,$new$),
        ('public.checkpoint_analysis_v2_relationship_side_not_applicable(uuid,text,uuid,text,text)',
         $old$           OR v_side.result_hash IS DISTINCT FROM $old$,
         $new$           OR v_side.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy
           OR v_side.result_hash IS DISTINCT FROM $new$),
        ('public.checkpoint_analysis_v2_relationship_side_not_applicable(uuid,text,uuid,text,text)',
         $old$        coverage_bps,
        input_hash,$old$,
         $new$        coverage_bps,
        relationship_coverage_policy,
        input_hash,$new$),
        ('public.checkpoint_analysis_v2_relationship_side_not_applicable(uuid,text,uuid,text,text)',
         $old$        10000,
        v_input_hash,$old$,
         $new$        10000,
        v_request.relationship_coverage_policy,
        v_input_hash,$new$),
        ('public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)',
         $old$    IF public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL AND ($old$,
         $new$    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy
       OR v_following.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_RELATIONSHIP_POLICY_MISMATCH', ERRCODE = 'P0001';
    END IF;

    IF public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL AND ($new$),
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$    ) || CASE WHEN public.analysis_v2_basic_0251_coverage_exception($old$,
         $new$    ) || public.analysis_v2_relationship_coverage_policy_json(p_side.relationship_coverage_policy)
      || CASE WHEN public.analysis_v2_basic_0251_coverage_exception($new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR (v_followers.collected_count * 100 < v_followers.declared_count * 99$old$,
         $new$       OR v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy
       OR v_following.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy
       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR v_following.collected_count * 100 < v_following.declared_count * 99$old$,
         $new$       OR NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$        followers_declared, followers_collected, following_declared, following_collected,$old$,
         $new$        followers_declared, followers_collected, following_declared, following_collected,
        relationship_coverage_policy,$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$        v_following.declared_count, v_following.collected_count,$old$,
         $new$        v_following.declared_count, v_following.collected_count,
        v_request.relationship_coverage_policy,$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$            'meetsCoverageGate', p_summary.followers_declared = 0
                OR p_summary.followers_collected * 100 >= p_summary.followers_declared * 99,$old$,
         $new$            'meetsCoverageGate', public.analysis_v2_relationship_coverage_met(p_summary.relationship_coverage_policy,p_summary.followers_declared,p_summary.followers_collected),$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$            'meetsCoverageGate', p_summary.following_declared = 0
                OR p_summary.following_collected * 100 >= p_summary.following_declared * 99,$old$,
         $new$            'meetsCoverageGate', public.analysis_v2_relationship_coverage_met(p_summary.relationship_coverage_policy,p_summary.following_declared,p_summary.following_collected),$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$        ) || CASE WHEN ($old$,
         $new$        ) || public.analysis_v2_relationship_coverage_policy_json(p_summary.relationship_coverage_policy) || CASE WHEN ($new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$        ),
        'detectedMutuals'$old$,
         $new$        ) || public.analysis_v2_relationship_coverage_policy_json(p_summary.relationship_coverage_policy),
        'detectedMutuals'$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND bundle.followers_collected::BIGINT * 100 >= bundle.followers_declared::BIGINT * 99
                    AND bundle.following_collected::BIGINT * 100 >= bundle.following_declared::BIGINT * 99$old$,
         $new$                    AND public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                    AND public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$    ) AS bundle ON TRUE
    LEFT JOIN public.analysis_order_audit_assembly_queue$old$,
         $new$    ) AS bundle ON TRUE
    LEFT JOIN public.analysis_v2_result_summaries AS published_summary
        ON published_summary.request_id = page.result_request_id
    LEFT JOIN public.analysis_order_audit_assembly_queue$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'RELATIONSHIP_COVERAGE_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
