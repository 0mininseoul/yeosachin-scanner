BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- The original audit retains only a pseudonym and exactly five settled receipts.
-- The verified target receipt is read once through normal adoption; both
-- relationships start independently on the new request, never against the scrubbed source.
CREATE FUNCTION public.earlybird_basic_1952_coregent_source_proven(p_order uuid,p_source uuid)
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
          AND o.paid_at>=timestamptz '2026-12-02 19:52:01+09' AND o.paid_at<timestamptz '2026-12-02 19:52:02+09'
          AND (o.plan_id,o.actual_amount_krw,o.expected_amount_krw,o.concierge_apify_credential_slot,
               o.target_followers_count,o.target_following_count)=('basic',3900,3900,'secondary',140,159)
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
          AND (p.admission_target_followers_count,p.admission_target_following_count)=(137,159)
          AND p.pii_scrubbed_at IS NOT NULL AND p.target_input_hash IS NULL
          AND (j.dispatch_generation,j.attempt_count,j.dispatch_state,j.last_error_code)
              =(1,4,'delivered','SCRAPING_INCOMPLETE_ERROR')
          AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
          AND b.created_at>=timestamptz '2026-12-02 20:42:55+09' AND b.created_at<timestamptz '2026-12-02 20:42:56+09'
          AND cleanup.completed_at IS NOT NULL
          AND NOT o.operator_paid_checkout_pilot AND o.disclosure_version='earlybird-auto-email-v4'
          AND encode(sha256(convert_to(lower(o.target_instagram_id),'UTF8')),'hex')
              ='9b9a3e0dc84ee4e4ae01e84b2e112ebbe248e9cbcce0cfef93a255e736d32793'
          AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')
              ='ba23e85bf4130b711c988e29fdbbe6ebe0841bd7bf60de36cc3e7701712045ed'
          AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
          AND p.access_mode='production' AND p.admission_refreshed_at IS NOT NULL
          AND p.policy_versions_snapshot=r.policy_versions_snapshot
          AND (p.target_followers_count,p.target_following_count)=(137,159)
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
                  ('track:relationships:collect','86372a57790a33851c4fdddaad86fdc9ffd4b82be2f5aeea9d68ba0b793b4acd'),
                  ('track:relationships:collect','628312f34c6741fc71f659829fdc66b7d088f9e30ed35d46bb72b6220155da79'),
                  ('track:relationships:collect','711ad343c8a4bb702efdf3ddceda23c56c35b5a210ff5fb71b87c1f24872ea4f'),
                  ('track:relationships:collect','32710a36bff0da032f69ff0f8773168021d6dcf294d8b540f975ad472f436318'),
                  ('track:target-evidence:collect','dc5f3ae78e02c35c566bfbe950864d2518d1ef8666aa3f0455953c004d845b2b')
              ) expected(job_key,witness) ON d.job_key=expected.job_key
                AND expected.witness=encode(sha256(convert_to(jsonb_build_array(
                    d.operation_key,d.input_hash,d.actor_id,d.logical_provider,d.credential_slot,d.run_id,
                    d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex')
              WHERE d.request_id=r.id AND d.logical_provider='apify' AND d.credential_slot='secondary'
                AND d.status='succeeded' AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL
                AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL)
    );
$$;

CREATE FUNCTION public.earlybird_basic_1952_coregent_state(p_request uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE
        WHEN NOT public.earlybird_basic_1952_coregent_source_proven(o.id,p_source)
          OR (r.target_instagram_id,r.excluded_instagram_id,r.exclusion_decision_snapshot)
              IS DISTINCT FROM (o.target_instagram_id,NULL,'skip')
          OR (r.status,o.status,f.status) IS DISTINCT FROM ('processing','analysis_in_progress','analysis_in_progress')
          OR f.capacity_acquired_at IS NULL OR f.request_id IS DISTINCT FROM r.id
          OR (p.user_id,p.consumed_request_id,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              IS DISTINCT FROM (o.user_id,r.id,'ready',137,159)
          OR (p.target_followers_count,p.target_following_count) IS DISTINCT FROM (137,159)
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
                  ='77d7a61be2e1a193639235698c3c66006c25dc024339294f090d241dbd262c45'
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
                  =('137'::jsonb,'159'::jsonb,'false'::jsonb,'0'::jsonb)
        ) THEN 'waiting_target'
        ELSE 'ready' END
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id=o.result_request_id
    JOIN public.earlybird_fulfillments f ON f.order_id=o.id
    JOIN public.analysis_preflights p ON p.id=o.preflight_id
    WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request)
      AND o.paid_at>=timestamptz '2026-12-02 19:52:01+09'
      AND o.paid_at<timestamptz '2026-12-02 19:52:02+09';
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_1952_coregent_source_proven(uuid,uuid),
    public.earlybird_basic_1952_coregent_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    adoption constant text:='public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)';
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_basic_coregent_dual_source_proven(uuid,uuid)',
         $old$    SELECT EXISTS ($old$,
         $new$    SELECT public.earlybird_basic_1952_coregent_source_proven(p_order,p_source) OR EXISTS ($new$),
        ('public.earlybird_basic_coregent_dual_order(uuid)',
         $old$      AND o.paid_at>=timestamptz '2026-12-02 17:46:48+09' AND o.paid_at<timestamptz '2026-12-02 17:46:49+09'
      AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,113,295);$old$,
         $new$      AND ((o.paid_at>=timestamptz '2026-12-02 17:46:48+09' AND o.paid_at<timestamptz '2026-12-02 17:46:49+09'
            AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,113,295))
        OR (o.paid_at>=timestamptz '2026-12-02 19:52:01+09' AND o.paid_at<timestamptz '2026-12-02 19:52:02+09'
            AND (o.plan_id,o.actual_amount_krw,o.target_followers_count,o.target_following_count)=('basic',3900,140,159)));$new$),
        ('public.earlybird_basic_coregent_dual_state(uuid)',
         $old$    SELECT CASE
        WHEN NOT public.earlybird_basic_coregent_dual_source_proven$old$,
         $new$    SELECT CASE
        WHEN o.paid_at>=timestamptz '2026-12-02 19:52:01+09' AND o.paid_at<timestamptz '2026-12-02 19:52:02+09'
          THEN coalesce(public.earlybird_basic_1952_coregent_state(p_request,scope.source_request_id),'blocked')
        WHEN NOT public.earlybird_basic_coregent_dual_source_proven$new$),
        ('public.earlybird_basic_coregent_dual_bindings(uuid)',
         $old$    SELECT spec.*, binding.operation_key,binding.input_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES ('followers',113,112,0.24125),('following',295,293,0.46875))
        spec(side,declared,minimum,charge_cap)$old$,
         $new$    SELECT spec.side,spec.declared,spec.minimum,spec.charge_cap,binding.operation_key,binding.input_hash
    FROM public.earlybird_orders o
    JOIN (VALUES ('followers',113,112,0.24125,113),('following',295,293,0.46875,113),
                 ('followers',137,136,0.27125,140),('following',159,158,0.29875,140))
        spec(side,declared,minimum,charge_cap,checkout_followers)
      ON spec.checkout_followers=o.target_followers_count$new$),
        (adoption,$old$    -- Target-profile operation hashes include the request-specific job input.$old$,
         $new$    IF p_job_key='track:target-evidence:collect' AND split_part(p_operation_key,':',1)<>'target-profile'
       AND public.earlybird_basic_1952_coregent_state(p_request_id,p_source_request_id) IS NOT NULL
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;

    -- Target-profile operation hashes include the request-specific job input.$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1952_COREGENT_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
