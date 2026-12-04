BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- Keep the original paid request and its completed target evidence. The
-- second Coregent direction requires a persisted, qualifying first result.
CREATE FUNCTION public.earlybird_basic_0512_relationship_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT paid.id FROM public.earlybird_orders paid
    JOIN public.analysis_requests request ON (request.id,request.user_id)=(paid.result_request_id,paid.user_id)
    WHERE request.id=p_request AND request.idempotency_key='earlybird:'||paid.id::text
      AND paid.paid_at>=timestamptz '2026-12-03 05:12:48+09' AND paid.paid_at<timestamptz '2026-12-03 05:12:49+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.expected_amount_krw,paid.target_followers_count,paid.target_following_count)
          =('basic',3900,3900,292,285);
$$;

CREATE FUNCTION public.earlybird_basic_0512_relationship_source_proven(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.users buyer ON (buyer.id,buyer.account_class,buyer.traffic_class,buyer.lifecycle)
            =(paid.user_id,'production','external','active')
        JOIN public.earlybird_fulfillments fulfillment ON (fulfillment.order_id,fulfillment.request_id)=(paid.id,p_request)
        JOIN public.analysis_requests request ON (request.id,request.user_id,request.preflight_id)
            =(p_request,paid.user_id,paid.preflight_id)
        JOIN public.analysis_preflights preflight ON (preflight.id,preflight.user_id,preflight.consumed_request_id)
            =(request.preflight_id,request.user_id,p_request)
        JOIN public.analysis_pipeline_jobs target ON (target.request_id,target.job_key,target.status)
            =(p_request,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_target_evidence_manifests manifest
            ON (manifest.request_id,manifest.job_key)=(target.request_id,target.job_key)
        JOIN public.analysis_v2_profile_fetch_outcomes profile ON (profile.request_id,profile.job_key,profile.status,profile.source)
            =(target.request_id,target.job_key,'success','apify')
        WHERE paid.id=public.earlybird_basic_0512_relationship_order(p_request)
          AND (paid.status,paid.concierge_apify_credential_slot,paid.exclusion_decision,paid.disclosure_version)
              =('analysis_in_progress','secondary','skip','earlybird-auto-email-v4')
          AND NOT paid.operator_paid_checkout_pilot AND paid.excluded_instagram_id IS NULL
          AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
          AND paid.actual_groble_product_id=paid.expected_groble_product_id
          AND encode(sha256(convert_to(lower(paid.target_instagram_id),'UTF8')),'hex')
              ='07d877475e734503b5a043cf644be472280c229060fce524247b40f4131f6cf7'
          AND (request.pipeline_version,request.plan_access_mode_snapshot,request.selected_plan_id_snapshot,
               request.target_instagram_id,request.exclusion_decision_snapshot)
              =('v2','production','basic',paid.target_instagram_id,'skip')
          AND request.excluded_instagram_id IS NULL
          AND (preflight.status,preflight.access_mode,preflight.admission_status,preflight.admission_selected_plan_id,
               preflight.target_instagram_id,preflight.exclusion_decision)
              =('consumed','production','ready','basic',paid.target_instagram_id,'skip')
          AND preflight.excluded_instagram_id IS NULL AND preflight.pii_scrubbed_at IS NULL
          AND preflight.policy_versions_snapshot=request.policy_versions_snapshot AND preflight.admission_refreshed_at IS NOT NULL
          AND (preflight.target_followers_count,preflight.target_following_count,
               preflight.admission_target_followers_count,preflight.admission_target_following_count)=(292,285,292,285)
          AND manifest.frozen_at IS NOT NULL AND manifest.target_username=paid.target_instagram_id AND manifest.excluded_username IS NULL
          AND (manifest.liker_source->>'status',manifest.comment_source->>'status',manifest.liker_count,manifest.comment_count,
               manifest.interactor_count,manifest.result_hash)=('not_applicable','not_applicable',0,0,0,
                 '88d3de26a6d5b26823815a7087f5210f2387ca251e94e9d509004ffe871d2e90')
          AND (SELECT count(*) FROM public.analysis_target_interactors x
               WHERE (x.request_id,x.job_key)=(target.request_id,target.job_key))=0
          AND (profile.attempt,profile.ordinal,lower(profile.profile_snapshot->>'username'))=('fresh_apify',1,paid.target_instagram_id)
          AND (profile.profile_snapshot->'followersCount',profile.profile_snapshot->'followingCount',
               profile.profile_snapshot->'isPrivate',profile.profile_snapshot->'postsCount')=('292','285','false','0')
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE (event.order_id,event.payment_id,event.product_id,event.amount_krw,event.event_type,event.disposition)
                  =(paid.id,paid.payment_id,paid.expected_groble_product_id,3900,'payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event WHERE event.payment_id=paid.payment_id
              AND (event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0
                  OR event.event_type IN ('payment.refunded','payment.cancel_requested')))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders other WHERE other.id<>paid.id AND other.payment_id=paid.payment_id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=paid.id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
          AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds x WHERE x.order_id=paid.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments x WHERE x.order_id=paid.id)
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
               AND d.job_key IN ('track:relationships:collect','track:target-evidence:collect')
               AND NOT EXISTS (SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) binding
                   WHERE (d.job_key,d.operation_key,d.input_hash)=('track:relationships:collect',binding.operation_key,binding.input_hash)))=5
          AND (SELECT encode(sha256(convert_to(string_agg(checked.sha,chr(10) ORDER BY checked.sha),'UTF8')),'hex')
               FROM (SELECT encode(sha256(convert_to(jsonb_build_array(
                   d.operation_key,d.input_hash,d.actor_id,d.logical_provider,d.credential_slot,d.run_id,
                   d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                   FROM public.analysis_v2_provider_runs d
                   WHERE d.request_id=p_request AND d.job_key IN ('track:relationships:collect','track:target-evidence:collect')
                     AND NOT EXISTS (SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) binding
                         WHERE (d.job_key,d.operation_key,d.input_hash)=('track:relationships:collect',binding.operation_key,binding.input_hash))
                     AND (d.logical_provider,d.credential_slot,d.status)=('apify','secondary','succeeded')
                     AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                     AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) checked)
              ='9a6588a3c4c512382672e07325df45d210fb3937914535ce0f098eaa90cfaad7'
    );
$$;

CREATE FUNCTION public.earlybird_basic_0512_relationship_state(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN public.earlybird_basic_0512_relationship_source_proven(p_request)
          AND (request.status,fulfillment.status)=('processing','analysis_in_progress')
          AND fulfillment.capacity_acquired_at IS NOT NULL
          AND (job.dispatch_generation,job.dispatch_workload_role,job.dispatch_contract_version)=(2,'paid',2)
          AND EXISTS (SELECT FROM public.maintenance_jobs archive WHERE archive.kind='rearm' AND archive.state='succeeded'
              AND archive.target_key_hash=encode(sha256(convert_to('basic_0512_relationship_rearm:'||p_request::text,'UTF8')),'hex')
              AND archive.payload->>'old_task_sha256'='e4fb8c0ba202756fa8a0efbcd66e69350a825901f2a88c102f08806edbedd14c')
      THEN 'ready' ELSE 'blocked' END
    FROM public.analysis_requests request
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.request_id=request.id
    JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(request.id,'track:relationships:collect')
    WHERE request.id=p_request AND fulfillment.order_id=public.earlybird_basic_0512_relationship_order(p_request);
$$;

CREATE FUNCTION public.earlybird_basic_0512_following_proven(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) binding
        JOIN public.analysis_v2_relationship_sides side
            ON (side.request_id,side.job_key,side.side,side.provider_operation_key,side.input_hash)
               =(p_request,'track:relationships:collect','following',binding.operation_key,binding.input_hash)
        JOIN public.analysis_v2_provider_runs run
            ON (run.request_id,run.job_key,run.operation_key,run.input_hash,run.run_id)
               =(side.request_id,side.job_key,side.provider_operation_key,side.input_hash,side.provider_run_id)
        WHERE binding.side='following'
          AND (binding.declared,binding.minimum,binding.charge_cap)=(285,283,0.45625)
          AND (side.provider,side.provider_credential_slot,side.declared_count,side.source_status)
              =('apify','secondary',binding.declared,'collected')
          AND side.collected_count BETWEEN binding.minimum AND binding.declared
          AND side.completed_at IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows row_data
               WHERE (row_data.request_id,row_data.job_key,row_data.side)=(side.request_id,side.job_key,side.side))
              =side.collected_count
          AND (run.logical_provider,run.actor_id,run.credential_slot,run.status,run.max_charge_usd)
              =('apify','coregent/instagram-followers-following-scraper','secondary','succeeded',binding.charge_cap)
          AND run.actual_usage_usd BETWEEN 0 AND binding.charge_cap AND run.usage_reconciled_at IS NOT NULL
          AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_0512_relationship_order(uuid),
    public.earlybird_basic_0512_relationship_source_proven(uuid),public.earlybird_basic_0512_relationship_state(uuid),
    public.earlybird_basic_0512_following_proven(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_basic_coregent_dual_order(uuid)',
         $old$    SELECT coalesce(public.earlybird_basic_0251_relationship_order(p_request),(SELECT o.id$old$,
         $new$    SELECT coalesce(public.earlybird_basic_0512_relationship_order(p_request),
        public.earlybird_basic_0251_relationship_order(p_request),(SELECT o.id$new$),
        ('public.earlybird_basic_coregent_dual_state(uuid)',
         $old$    SELECT CASE WHEN public.earlybird_basic_0251_relationship_order(p_request) IS NOT NULL$old$,
         $new$    SELECT CASE WHEN public.earlybird_basic_0512_relationship_order(p_request) IS NOT NULL
        THEN coalesce(public.earlybird_basic_0512_relationship_state(p_request),'blocked')
        WHEN public.earlybird_basic_0251_relationship_order(p_request) IS NOT NULL$new$),
        ('public.earlybird_basic_coregent_dual_bindings(uuid)',
         $old$('followers',380,377,0.76000,380),('following',357,354,0.54625,380))$old$,
         $new$('followers',380,377,0.76000,380),('following',357,354,0.54625,380),
                 ('followers',292,290,0.46500,292),('following',285,283,0.45625,292))$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$            WHERE public.earlybird_basic_coregent_dual_state(p_request_id)='ready'
              AND p_job_key='track:relationships:collect'$old$,
         $new$            WHERE public.earlybird_basic_coregent_dual_state(p_request_id)='ready'
              AND p_job_key='track:relationships:collect'
              AND (binding.side='following' OR public.earlybird_basic_0512_relationship_order(p_request_id) IS NULL
                   OR public.earlybird_basic_0512_following_proven(p_request_id))$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_0512_RELATIONSHIP_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(body,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
