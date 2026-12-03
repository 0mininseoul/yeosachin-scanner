BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_paid_standard_coregent_followers_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
        JOIN public.analysis_requests r ON (r.id,r.user_id)=(paid.result_request_id,paid.user_id)
        JOIN public.analysis_preflights p ON (p.id,p.user_id,p.consumed_request_id)=(r.preflight_id,paid.user_id,r.id)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'following',448,'standard',NULL) following_key
        JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash)
            =(r.id,'track:relationships:collect','following',following_key.operation_key,following_key.input_hash)
        JOIN public.analysis_v2_provider_runs following_run ON
            (following_run.request_id,following_run.job_key,following_run.operation_key,following_run.run_id,following_run.input_hash)
            =(r.id,s.job_key,s.provider_operation_key,s.provider_run_id,s.input_hash)
        JOIN public.analysis_pipeline_jobs target ON (target.request_id,target.job_key,target.status)
            =(r.id,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_target_evidence_manifests target_receipt
            ON (target_receipt.request_id,target_receipt.job_key)=(target.request_id,target.job_key)
        WHERE r.id=p_request
          AND paid.paid_at>=timestamptz '2026-12-03 11:34:54+09'
          AND paid.paid_at<timestamptz '2026-12-03 11:34:55+09'
          AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
              =('standard',6900,301,448)
          AND paid.status='analysis_in_progress' AND paid.concierge_apify_credential_slot='secondary'
          AND NOT paid.operator_paid_checkout_pilot AND paid.seller_reference_confirmed_at IS NOT NULL
          AND paid.actual_groble_product_id=paid.expected_groble_product_id AND paid.preflight_id=r.preflight_id
          AND r.idempotency_key='earlybird:'||paid.id::text
          AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','standard')
          AND (p.status,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              =('consumed','ready',302,448)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e
              WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
                =(paid.id,paid.payment_id,paid.expected_groble_product_id,6900,'payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                   OR coalesce(e.refund_amount_krw,0)>0))
          AND (s.source_status,s.provider,s.provider_credential_slot,s.declared_count,s.collected_count)
              =('collected','apify','secondary',448,444)
          AND s.coverage_bps>=9900 AND s.completed_at IS NOT NULL
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows row_data
              WHERE (row_data.request_id,row_data.job_key,row_data.side)=(s.request_id,s.job_key,s.side))=444
          AND (following_run.actor_id,following_run.status,following_run.logical_provider,following_run.credential_slot)
              =('scraping_solutions/instagram-scraper-followers-following-no-cookies','succeeded','apify','secondary')
          AND following_run.actual_usage_usd=0.2886 AND following_run.usage_reconciled_at IS NOT NULL
          AND target_receipt.frozen_at IS NOT NULL
          AND EXISTS (SELECT FROM public.analysis_v2_profile_fetch_outcomes profile
              WHERE (profile.request_id,profile.job_key,profile.status,profile.source)=(r.id,target.job_key,'success','apify')
                AND profile.profile_snapshot->'followersCount'='302'::jsonb
                AND profile.profile_snapshot->'followingCount'='448'::jsonb
                AND profile.profile_snapshot->'isPrivate'='false'::jsonb)
          AND (SELECT count(*) FROM (VALUES
                  (NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies',0.2567,0.1911),
                  ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper',0.604,0.4116)
              ) expected(variant,actor,cap,actual)
              CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
                    lower(paid.target_instagram_id),'followers',302,'standard',expected.variant) binding
              JOIN public.analysis_v2_provider_runs old ON (old.request_id,old.job_key,old.operation_key,old.input_hash)
                  =(r.id,s.job_key,binding.operation_key,binding.input_hash)
              WHERE (old.logical_provider,old.credential_slot,old.actor_id,old.status,old.max_charge_usd,old.actual_usage_usd)
                  =('apify','secondary',expected.actor,'succeeded',expected.cap,expected.actual)
                AND old.run_id IS NOT NULL AND old.terminalized_at IS NOT NULL AND old.usage_reconciled_at IS NOT NULL)=2
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs old
              WHERE old.request_id=r.id AND old.job_key=target.job_key
                AND split_part(old.operation_key,':',1) IN ('target-profile','target-comments','target-likers')
                AND (old.logical_provider,old.credential_slot,old.status)=('apify','secondary','succeeded')
                AND old.run_id IS NOT NULL AND old.terminalized_at IS NOT NULL
                AND old.actual_usage_usd IS NOT NULL AND old.usage_reconciled_at IS NOT NULL)=3
    );
$$;
REVOKE ALL ON FUNCTION public.earlybird_paid_standard_coregent_followers_ready(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidBasicCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN '{"paidBasicCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_standard_coregent_followers_ready(p_request_id)
          THEN '{"paidStandardCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END$new$),
        ('public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$AND public.earlybird_paid_basic_coregent_followers_ready(p_request)$old$,
         $new$AND (public.earlybird_paid_basic_coregent_followers_ready(p_request)
           OR public.earlybird_paid_standard_coregent_followers_ready(p_request))$new$),
        ('public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$'followers',paid.target_followers_count,'basic','relationship-coregent-followers-v1'$old$,
         $new$'followers',CASE WHEN paid.plan_id='standard' THEN 302 ELSE paid.target_followers_count END,
               paid.plan_id,'relationship-coregent-followers-v1'$new$),
        ('public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$0.10+paid.target_followers_count*0.00125)$old$,
         $new$CASE WHEN paid.plan_id='standard' THEN 0.47750 ELSE 0.10+paid.target_followers_count*0.00125 END)$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$DECLARE v_coregent_follower_allowed BOOLEAN := FALSE;$old$,
         $new$DECLARE v_coregent_follower_allowed BOOLEAN := FALSE;
DECLARE v_standard_retained_replay BOOLEAN := FALSE;
DECLARE v_standard_replay_result JSONB;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
         $new$    IF p_job_key='track:relationships:collect' AND v_request.selected_plan_id_snapshot='standard'
       AND NOT v_coregent_follower_allowed AND EXISTS (
           SELECT FROM public.earlybird_orders paid WHERE paid.result_request_id=p_request_id
             AND paid.paid_at>=timestamptz '2026-12-03 11:34:54+09'
             AND paid.paid_at<timestamptz '2026-12-03 11:34:55+09'
             AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
                 =('standard',6900,301,448)
             AND v_request.idempotency_key='earlybird:'||paid.id::text
       ) THEN
        -- The adapter re-reserves loaded rows to adopt the current job lease.
        -- Lock only a matched settled receipt, so the native path cannot fall
        -- through to inserting a provider reservation after validation.
        PERFORM FROM public.earlybird_orders paid
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)
            =(p_request_id,p_job_key,p_claim_token)
        CROSS JOIN (VALUES
            (NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies',0.2567),
            ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper',0.604)
        ) expected(variant,actor,cap)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'followers',302,'standard',expected.variant) binding
        JOIN public.analysis_v2_provider_runs old
            ON (old.request_id,old.job_key,old.operation_key,old.input_hash)
              =(p_request_id,p_job_key,binding.operation_key,binding.input_hash)
        WHERE paid.result_request_id=p_request_id
          AND public.earlybird_paid_standard_coregent_followers_ready(p_request_id)
          AND (job.status,job.claim_workload_role,job.claim_contract_version)=('processing','paid',2)
          AND job.dispatch_generation>=2 AND job.lease_expires_at>clock_timestamp()
          AND (p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
              =(binding.operation_key,binding.input_hash,'apify',expected.actor,'secondary',expected.cap)
          AND (old.status,old.logical_provider,old.actor_id,old.credential_slot,old.max_charge_usd)
              =('succeeded','apify',expected.actor,'secondary',expected.cap)
          AND old.run_id IS NOT NULL AND old.terminalized_at IS NOT NULL
          AND old.actual_usage_usd IS NOT NULL AND old.usage_reconciled_at IS NOT NULL
        FOR UPDATE OF old;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_COREGENT_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;
        v_standard_retained_replay := TRUE;
    END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$old$,
         $new$    IF v_standard_retained_replay THEN
        v_standard_replay_result := public.analysis_v2_reserve_provider_run_internal(
            p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
            p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);
        IF v_standard_replay_result->'created' IS DISTINCT FROM 'false'::jsonb
        THEN RAISE EXCEPTION 'PAID_STANDARD_COREGENT_REPLAY_CREATED_RESERVATION'; END IF;
        RETURN v_standard_replay_result;
    END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_COREGENT_FOLLOWERS_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
