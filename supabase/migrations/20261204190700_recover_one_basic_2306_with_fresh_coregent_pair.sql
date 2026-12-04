BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- The target profile is adopted from its exact settled receipt. Stored
-- following lists already exhaust both upstream providers, whereas followers
-- have only used the primary. Allow one new receipt per side, no merging.
CREATE FUNCTION public.earlybird_basic_2306_coregent_source_proven(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_relationship_evidence_recoveries scope
        JOIN public.earlybird_orders o ON o.id=scope.order_id
        JOIN public.users buyer ON (buyer.id,buyer.lifecycle)=(o.user_id,'active')
        JOIN public.analysis_requests r ON (r.id,r.user_id)=(scope.source_request_id,o.user_id)
        JOIN public.analysis_preflights p ON (p.id,p.user_id,p.consumed_request_id)=(r.preflight_id,o.user_id,r.id)
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status)
            =(r.id,'track:relationships:collect','failed')
        JOIN public.analysis_pipeline_jobs t ON (t.request_id,t.job_key,t.status)
            =(r.id,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_failure_receipts b ON
            (b.request_id,b.failed_job_key,b.failed_job_input_hash,b.error_code)
              =(r.id,j.job_key,j.input_hash,'SCRAPING_INCOMPLETE_ERROR')
        JOIN public.analysis_v2_provider_cleanup_intents cleanup ON
            (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
              =(b.request_id,b.failed_job_key,b.failed_job_input_hash,b.failed_claim_token,b.error_code)
        WHERE (scope.order_id,scope.source_request_id)=(p_order,p_source)
          AND NOT scope.following_completion AND NOT scope.follower_completion
          AND o.paid_at>=timestamptz '2026-12-02 23:06:03+09' AND o.paid_at<timestamptz '2026-12-02 23:06:04+09'
          AND (o.plan_id,o.actual_amount_krw,o.expected_amount_krw,o.concierge_apify_credential_slot,
               o.target_followers_count,o.target_following_count)=('basic',3900,3900,'secondary',50,50)
          AND o.seller_reference_confirmed_at IS NOT NULL AND o.payment_id IS NOT NULL
          AND o.actual_groble_product_id=o.expected_groble_product_id
          AND (o.exclusion_decision,o.status) IN (('skip','analysis_in_progress'),('skip','paid'))
          AND o.excluded_instagram_id IS NULL
          AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot,r.status,r.error_message)
              =('v2','production','basic','failed','SCRAPING_INCOMPLETE_ERROR')
          AND r.idempotency_key='earlybird:'||o.id::text
          AND r.target_instagram_id='retained.'||substr(replace(r.id::text,'-',''),1,20)
          AND r.excluded_instagram_id IS NULL AND r.processing_lease_token IS NULL AND r.processing_lease_expires_at IS NULL
          AND (p.status,p.admission_status,p.admission_selected_plan_id)=('consumed','ready','basic')
          AND (p.admission_target_followers_count,p.admission_target_following_count)=(50,50)
          AND p.pii_scrubbed_at IS NOT NULL AND p.target_input_hash IS NULL
          AND (j.dispatch_generation,j.attempt_count,j.dispatch_state,j.last_error_code)
              =(1,4,'delivered','SCRAPING_INCOMPLETE_ERROR')
          AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
          AND b.created_at>=timestamptz '2026-12-02 23:22:33+09' AND b.created_at<timestamptz '2026-12-02 23:22:34+09'
          AND cleanup.completed_at IS NOT NULL
          AND NOT o.operator_paid_checkout_pilot AND o.disclosure_version='earlybird-auto-email-v4'
          AND encode(sha256(convert_to(lower(o.target_instagram_id),'UTF8')),'hex')
              ='fc9c06005d2c5e4470000491e6c28bceca026e0a00965af244168cd8b7853af0'
          AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')
              ='33bfc89245de417fd0448125569eef926d8b323a52f4fae5189844c441cff200'
          AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
          AND p.access_mode='production' AND p.admission_refreshed_at IS NOT NULL
          AND p.policy_versions_snapshot=r.policy_versions_snapshot
          AND (p.target_followers_count,p.target_following_count)=(50,50)
          AND EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE (event.order_id,event.payment_id,event.product_id,event.amount_krw)
                  =(o.id,o.payment_id,o.expected_groble_product_id,o.actual_amount_krw)
                AND (event.event_type,event.disposition)=('payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event
              WHERE event.payment_id=o.payment_id AND (event.event_type IN ('payment.refunded','payment.cancel_requested')
                  OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders other WHERE other.payment_id=o.payment_id AND other.id<>o.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e
              WHERE e.order_id=o.id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results result WHERE result.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs work WHERE work.request_id=r.id
              AND work.job_key NOT IN ('coordinator:bootstrap','track:relationships:collect','track:target-evidence:collect'))
          AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds protected WHERE protected.order_id=o.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries other
              WHERE other.order_id=o.id OR other.source_request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x WHERE x.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id=r.id::text)
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=r.id)=5
          AND 5=(SELECT count(DISTINCT expected.witness)
              FROM public.analysis_v2_provider_runs d
              JOIN (VALUES
                  ('track:relationships:collect','c0a5af7f2cba802d57d9a3590686f0e4563215ba401b978c0b8536ffd926e9c5'),
                  ('track:relationships:collect','608817eb8fb7324ffbf9f2f023b1ba2066d211d475109c42bc3a851494504ddb'),
                  ('track:relationships:collect','ffabe552074f406fb53e9dc9d386817284925421944205f14fed6df5e87dc11f'),
                  ('track:relationships:collect','dc593a1bdd0ec276420b7e5b33fc6b5834e2b60f20853c21b199218a3d72719b'),
                  ('track:target-evidence:collect','b317454f46c16407ce18d52819ac0be82f6672a7f502b732b2dea0999efc3ef4')
              ) expected(job_key,witness) ON d.job_key=expected.job_key
                AND expected.witness=encode(sha256(convert_to(jsonb_build_array(
                    d.operation_key,d.input_hash,d.actor_id,d.logical_provider,d.credential_slot,d.run_id,
                    d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex')
              WHERE d.request_id=r.id AND d.logical_provider='apify' AND d.credential_slot='secondary'
                AND d.status='succeeded' AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL
                AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL)
    );
$$;

CREATE FUNCTION public.earlybird_basic_2306_coregent_state(p_request uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE
        WHEN NOT public.earlybird_basic_2306_coregent_source_proven(o.id,p_source)
          OR (r.target_instagram_id,r.excluded_instagram_id,r.exclusion_decision_snapshot)
              IS DISTINCT FROM (o.target_instagram_id,NULL,'skip')
          OR (r.status,o.status,f.status) IS DISTINCT FROM ('processing','analysis_in_progress','analysis_in_progress')
          OR f.capacity_acquired_at IS NULL OR f.request_id IS DISTINCT FROM r.id
          OR (p.user_id,p.consumed_request_id,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              IS DISTINCT FROM (o.user_id,r.id,'ready',50,50)
          OR (p.target_followers_count,p.target_following_count) IS DISTINCT FROM (50,50)
        THEN 'blocked'
        WHEN NOT EXISTS (
            SELECT FROM public.analysis_pipeline_jobs job
            JOIN public.analysis_v2_target_evidence_manifests manifest USING(request_id,job_key)
            JOIN public.analysis_v2_profile_fetch_outcomes profile USING(request_id,job_key)
            JOIN public.analysis_v2_recovery_provider_run_adoptions adoption USING(request_id,job_key)
            JOIN public.analysis_v2_provider_runs receipt
              ON (receipt.request_id,receipt.job_key,receipt.operation_key,receipt.run_id)
               =(adoption.source_request_id,adoption.source_job_key,adoption.source_operation_key,adoption.source_run_id)
            CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
                'target-profile',ARRAY['target-profile-fresh-v1',job.input_hash,o.target_instagram_id]) expected
            WHERE (job.request_id,job.job_key,job.status)=(p_request,'track:target-evidence:collect','completed')
              AND (adoption.operation_key,adoption.destination_input_hash,adoption.source_request_id,adoption.source_job_key)
                  =(expected.operation_key,expected.input_hash,p_source,job.job_key)
              AND split_part(receipt.operation_key,':',1)='target-profile'
              AND encode(sha256(convert_to(receipt.run_id,'UTF8')),'hex')
                  ='a35d412f10a206e60c4551303ffaea7e7fb85f9717d462ff0195a2c25b9f79a2'
              AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs replacement
                              WHERE (replacement.request_id,replacement.job_key)=(p_request,job.job_key))
              AND manifest.frozen_at IS NOT NULL AND manifest.target_username=o.target_instagram_id AND manifest.excluded_username IS NULL
              AND (manifest.comment_source->>'status',manifest.liker_source->>'status',
                   manifest.comment_count,manifest.liker_count,manifest.interactor_count)
                  =('not_applicable','not_applicable',0,0,0)
              AND (profile.status,profile.source,profile.attempt,profile.ordinal)=('success','apify','fresh_apify',1)
              AND lower(profile.profile_snapshot->>'username')=o.target_instagram_id
              AND (profile.profile_snapshot->'followersCount',profile.profile_snapshot->'followingCount',
                   profile.profile_snapshot->'isPrivate',profile.profile_snapshot->'postsCount')
                  =('50'::jsonb,'50'::jsonb,'false'::jsonb,'0'::jsonb)
        ) THEN 'waiting_target'
        ELSE 'ready' END
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id=o.result_request_id
    JOIN public.earlybird_fulfillments f ON f.order_id=o.id
    JOIN public.analysis_preflights p ON p.id=o.preflight_id
    WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request)
      AND o.paid_at>=timestamptz '2026-12-02 23:06:03+09'
      AND o.paid_at<timestamptz '2026-12-02 23:06:04+09';
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_2306_coregent_source_proven(uuid,uuid),
    public.earlybird_basic_2306_coregent_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    adoption constant text:='public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    freeze_signature constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_basic_coregent_dual_source_proven(uuid,uuid)',
         $old$    SELECT public.earlybird_basic_1952_coregent_source_proven(p_order,p_source) OR EXISTS ($old$,
         $new$    SELECT public.earlybird_basic_2306_coregent_source_proven(p_order,p_source)
        OR public.earlybird_basic_1952_coregent_source_proven(p_order,p_source) OR EXISTS ($new$),
        ('public.earlybird_basic_coregent_dual_order(uuid)',
         $old$            AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,140,159)));$old$,
         $new$            AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,140,159))
        OR (o.paid_at>=timestamptz '2026-12-02 23:06:03+09' AND o.paid_at<timestamptz '2026-12-02 23:06:04+09'
            AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,50,50)));$new$),
        ('public.earlybird_basic_coregent_dual_state(uuid)',
         $old$    SELECT CASE
        WHEN o.paid_at>=timestamptz '2026-12-02 19:52:01+09'$old$,
         $new$    SELECT CASE
        WHEN o.paid_at>=timestamptz '2026-12-02 23:06:03+09' AND o.paid_at<timestamptz '2026-12-02 23:06:04+09'
          THEN coalesce(public.earlybird_basic_2306_coregent_state(p_request,scope.source_request_id),'blocked')
        WHEN o.paid_at>=timestamptz '2026-12-02 19:52:01+09'$new$),
        ('public.earlybird_basic_coregent_dual_bindings(uuid)',
         $old$                 ('followers',137,136,0.27125,140),('following',159,158,0.29875,140))$old$,
         $new$                 ('followers',137,136,0.27125,140),('following',159,158,0.29875,140),
                 ('followers',50,50,0.1,50),('following',50,50,0.1625,50))$new$),
        ('public.earlybird_basic_coregent_dual_bindings(uuid)',
         $old$        o.target_instagram_id,spec.side,spec.declared,'basic','relationship-coregent-'||spec.side||'-v1') binding$old$,
         $new$        o.target_instagram_id,spec.side,spec.declared,'basic',
        CASE WHEN spec.checkout_followers=50 AND spec.side='followers' THEN 'relationship-official-followers-recovery-v1'
             ELSE 'relationship-coregent-'||spec.side||'-v1' END) binding$new$),
        (adoption,
         $old$       AND public.earlybird_basic_1952_coregent_state(p_request_id,p_source_request_id) IS NOT NULL$old$,
         $new$       AND (public.earlybird_basic_1952_coregent_state(p_request_id,p_source_request_id) IS NOT NULL
            OR public.earlybird_basic_2306_coregent_state(p_request_id,p_source_request_id) IS NOT NULL)$new$),
        (reserve,
         $old$              AND (p_operation_key,p_input_hash,p_max_charge_usd)
                  =(binding.operation_key,binding.input_hash,binding.charge_cap)
              AND (p_logical_provider,p_actor_id,p_credential_slot)
                  =('apify','coregent/instagram-followers-following-scraper','secondary')$old$,
         $new$              AND (p_operation_key,p_input_hash,p_max_charge_usd)
                  =(binding.operation_key,binding.input_hash,binding.charge_cap)
              AND (p_logical_provider,p_actor_id,p_credential_slot)
                  =('apify',CASE WHEN binding.declared=50 AND binding.side='followers'
                           THEN 'apify/instagram-followers-following-scraper'
                           ELSE 'coregent/instagram-followers-following-scraper' END,'secondary')$new$),
        (freeze_signature,
         $old$              AND (d.logical_provider,d.actor_id,d.credential_slot,d.status,d.max_charge_usd)
                  =('apify','coregent/instagram-followers-following-scraper','secondary','succeeded',binding.charge_cap)
              AND d.actual_usage_usd BETWEEN 0 AND binding.charge_cap AND d.usage_reconciled_at IS NOT NULL
        )$old$,
         $new$              AND (d.logical_provider,d.actor_id,d.credential_slot,d.status,d.max_charge_usd)
                  =('apify',CASE WHEN binding.declared=50 AND binding.side='followers'
                           THEN 'apify/instagram-followers-following-scraper'
                           ELSE 'coregent/instagram-followers-following-scraper' END,'secondary','succeeded',binding.charge_cap)
              AND d.actual_usage_usd BETWEEN 0 AND binding.charge_cap AND d.usage_reconciled_at IS NOT NULL
        )$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_2306_COREGENT_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
