BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_standard_0416_coregent_scope(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT paid.id FROM public.earlybird_orders paid
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(paid.result_request_id,paid.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||paid.id::text
      AND paid.paid_at>=timestamptz '2026-12-03 04:16:57+09'
      AND paid.paid_at<timestamptz '2026-12-03 04:16:58+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.expected_amount_krw,paid.target_followers_count,paid.target_following_count)
          =('standard',6900,6900,428,357);
$$;

CREATE FUNCTION public.earlybird_standard_0416_coregent_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
        JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(p_request,paid.user_id,paid.preflight_id)
        JOIN public.analysis_preflights pre ON (pre.id,pre.user_id,pre.consumed_request_id)=(r.preflight_id,r.user_id,p_request)
        JOIN public.analysis_pipeline_jobs target ON (target.request_id,target.job_key,target.status)
            =(p_request,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_target_evidence_manifests manifest
          ON (manifest.request_id,manifest.job_key)=(target.request_id,target.job_key)
        JOIN public.analysis_v2_profile_fetch_outcomes profile
          ON (profile.request_id,profile.job_key,profile.status,profile.source)=(target.request_id,target.job_key,'success','apify')
        WHERE paid.id=public.earlybird_standard_0416_coregent_scope(p_request)
          AND (paid.status,paid.concierge_apify_credential_slot,paid.exclusion_decision)
              =('analysis_in_progress','secondary','skip')
          AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
          AND paid.actual_groble_product_id=paid.expected_groble_product_id AND NOT paid.operator_paid_checkout_pilot
          AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','standard')
          AND r.target_instagram_id=paid.target_instagram_id AND r.excluded_instagram_id IS NULL
          AND (pre.status,pre.admission_status,pre.admission_selected_plan_id,
               pre.admission_target_followers_count,pre.admission_target_following_count)=('consumed','ready','standard',428,357)
          AND pre.pii_scrubbed_at IS NULL
          AND manifest.frozen_at IS NOT NULL AND manifest.target_username=paid.target_instagram_id AND manifest.excluded_username IS NULL
          AND lower(profile.profile_snapshot->>'username')=paid.target_instagram_id
          AND (profile.profile_snapshot->'followersCount',profile.profile_snapshot->'followingCount',profile.profile_snapshot->'isPrivate')
               =('428'::jsonb,'357'::jsonb,'false'::jsonb)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE (event.order_id,event.payment_id,event.product_id,event.amount_krw,event.event_type,event.disposition)
                  =(paid.id,paid.payment_id,paid.expected_groble_product_id,6900,'payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event WHERE event.payment_id=paid.payment_id
              AND (event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0
                  OR event.event_type IN ('payment.refunded','payment.cancel_requested')))
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d
             WHERE d.request_id=p_request AND d.job_key IN ('track:relationships:collect','track:target-evidence:collect')
               AND d.actor_id<>'coregent/instagram-followers-following-scraper')=7
          AND (SELECT encode(sha256(convert_to(string_agg(checked.sha,chr(10) ORDER BY checked.sha),'UTF8')),'hex')
               FROM (SELECT encode(sha256(convert_to(jsonb_build_array(
                   d.operation_key,d.input_hash,d.actor_id,d.logical_provider,d.credential_slot,d.run_id,
                   d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                   FROM public.analysis_v2_provider_runs d
                   WHERE d.request_id=p_request AND d.job_key IN ('track:relationships:collect','track:target-evidence:collect')
                     AND (d.logical_provider,d.credential_slot,d.status)=('apify','secondary','succeeded')
                     AND d.actor_id<>'coregent/instagram-followers-following-scraper'
                     AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                     AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) checked)
              ='b83906f1b58d829bde17e6709aa2193389c99a7015874a24874ec5a8394bf0e9'
    );
$$;

CREATE FUNCTION public.earlybird_standard_0416_coregent_bindings(p_request uuid)
RETURNS TABLE(side text,declared integer,minimum integer,charge_cap numeric,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT spec.*,binding.operation_key,binding.input_hash
    FROM public.earlybird_orders paid
    CROSS JOIN (VALUES ('followers',428,424,0.63500),('following',357,354,0.54625)) spec(side,declared,minimum,charge_cap)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        paid.target_instagram_id,spec.side,spec.declared,'standard','relationship-coregent-'||spec.side||'-v1') binding
    WHERE paid.id=public.earlybird_standard_0416_coregent_scope(p_request);
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_0416_coregent_scope(uuid),
    public.earlybird_standard_0416_coregent_ready(uuid),public.earlybird_standard_0416_coregent_bindings(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    context constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    freeze_call constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context,$old$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL$old$,
         $new$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidStandardCoregentDual',CASE WHEN public.earlybird_standard_0416_coregent_ready(p_request_id)
                THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL$new$),
        (reserve,$old$DECLARE v_basic_coregent_dual_allowed BOOLEAN := FALSE;$old$,
         $new$DECLARE v_basic_coregent_dual_allowed BOOLEAN := FALSE;
DECLARE v_standard_0416_coregent_allowed BOOLEAN := FALSE;$new$),
        (reserve,$old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL THEN
        SELECT EXISTS (
            SELECT FROM public.earlybird_standard_0416_coregent_bindings(p_request_id) binding
            JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(public.earlybird_standard_0416_coregent_scope(p_request_id),p_request_id)
            JOIN public.analysis_requests request ON request.id=p_request_id
            JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)=(p_request_id,p_job_key,p_claim_token)
            WHERE public.earlybird_standard_0416_coregent_ready(p_request_id)
              AND request.status='processing' AND f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
              AND p_job_key='track:relationships:collect'
              AND (p_operation_key,p_input_hash,p_max_charge_usd)=(binding.operation_key,binding.input_hash,binding.charge_cap)
              AND (p_logical_provider,p_actor_id,p_credential_slot)=('apify','coregent/instagram-followers-following-scraper','secondary')
              AND (job.status,job.claim_workload_role,job.claim_contract_version,job.dispatch_generation)=('processing','paid',2,2)
              AND job.lease_expires_at>clock_timestamp()
        ) INTO v_standard_0416_coregent_allowed;
        IF NOT v_standard_0416_coregent_allowed
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_RESERVATION_FORBIDDEN'; END IF;
    END IF;
    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$new$),
        (reserve,$old$v_coregent_follower_allowed := v_basic_coregent_dual_allowed OR coalesce($old$,
         $new$v_coregent_follower_allowed := v_standard_0416_coregent_allowed OR v_basic_coregent_dual_allowed OR coalesce($new$),
        (freeze_call,$old$    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND ($old$,
         $new$    IF public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL AND (
        NOT public.earlybird_standard_0416_coregent_ready(p_request_id)
        OR 2<>(SELECT count(*)
            FROM public.earlybird_standard_0416_coregent_bindings(p_request_id) binding
            JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash)
                =(p_request_id,p_job_key,binding.side,binding.operation_key,binding.input_hash)
            JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.input_hash,d.run_id)
                =(s.request_id,s.job_key,s.provider_operation_key,s.input_hash,s.provider_run_id)
            WHERE s.declared_count=binding.declared AND s.collected_count>=binding.minimum
              AND s.source_status='collected' AND s.completed_at IS NOT NULL
              AND (d.logical_provider,d.actor_id,d.credential_slot,d.status,d.max_charge_usd)
                  =('apify','coregent/instagram-followers-following-scraper','secondary','succeeded',binding.charge_cap)
              AND d.actual_usage_usd BETWEEN 0 AND binding.charge_cap AND d.usage_reconciled_at IS NOT NULL)
    ) THEN RAISE EXCEPTION 'PAID_STANDARD_0416_PAIR_NOT_VERIFIED'; END IF;
    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND ($new$)
    ) AS patches(signature,anchor,replacement) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.anchor))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(body,patch.anchor,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
