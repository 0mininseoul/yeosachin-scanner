BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- The archived GET proof binds this signed order's ten receipts and both
-- original private-name inputs. The original request and cost rows stay intact.
CREATE FUNCTION public.earlybird_standard_005408_private_hashes()
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT ARRAY[
        '64896115242f168d4816a753cbb672d185b4d667a497901946b46d6378a17803',
        '3b7176710a3d60b4f0a772f9e48a46ab33b773b7c173111ac8da79d963a09147'
    ]::text[];
$$;

CREATE FUNCTION public.earlybird_standard_005408_source_key(p_order uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT names.operation_key::text
    FROM public.earlybird_orders paid
    JOIN public.users buyer ON buyer.id=paid.user_id AND (buyer.account_class,buyer.traffic_class,buyer.lifecycle)=('production','external','active')
    JOIN public.analysis_requests source ON source.id=p_source AND source.user_id=paid.user_id
    JOIN public.analysis_preflights preflight ON preflight.id=source.preflight_id AND preflight.user_id=paid.user_id
    JOIN public.analysis_v2_failure_receipts failure ON failure.request_id=source.id
    JOIN public.analysis_v2_provider_cleanup_intents cleanup
      ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
        =(failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
    JOIN public.analysis_pipeline_jobs failed_job ON failed_job.request_id=source.id
      AND (failed_job.job_key,failed_job.input_hash,failed_job.status,failed_job.attempt_count)
        =(failure.failed_job_key,failure.failed_job_input_hash,'failed',1)
    JOIN public.analysis_v2_scheduler_operations names ON names.request_id=source.id
      AND names.job_key='track:private-names:batch:0' AND names.stage='privateAccountName'
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 00:54:08+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:54:09+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
        =('standard',6900,6900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(420,368)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND (source.pipeline_version,source.plan_access_mode_snapshot,source.selected_plan_id_snapshot)=('v2','production','standard')
      AND (source.policy_versions_snapshot->>'aiStage',source.policy_versions_snapshot->>'scheduler')
        =('ai-stage-policy-v2.11','ai-scheduler-v1')
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='standard' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(420,368)
      AND preflight.pii_scrubbed_at IS NOT NULL AND preflight.target_input_hash IS NULL
      AND preflight.target_instagram_id='retained.'||substr(replace(preflight.id::text,'-',''),1,20)
      AND (failure.failed_job_key,failure.error_code,source.error_message)
        =('track:profile-ai:batch:6','AI_GENERATION_REQUEST_ERROR','AI_GENERATION_REQUEST_ERROR')
      AND failure.created_at>=timestamptz '2026-12-03 03:10:22+09'
      AND failure.created_at<timestamptz '2026-12-03 03:10:23+09'
      AND cleanup.completed_at IS NOT NULL
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.order_id=paid.id AND w.payment_id=paid.payment_id
        AND (w.product_id,w.amount_krw,w.event_type,w.disposition)
          =(paid.expected_groble_product_id,6900,'payment.completed','accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
        AND (w.event_type IN ('payment.refunded','payment.cancel_requested') OR w.refunded_at IS NOT NULL
          OR coalesce(w.refund_amount_krw,0)>0))
      AND NOT EXISTS (SELECT FROM public.earlybird_orders d WHERE d.id<>paid.id AND
        (d.payment_id=paid.payment_id OR (d.user_id=paid.user_id AND d.status='payment_pending')))
      AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds h WHERE h.order_id=paid.id)
      AND EXISTS (SELECT FROM public.paid_result_email_recipients m WHERE m.order_id=paid.id AND m.expires_at>statement_timestamp())
      AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox m WHERE m.order_id=paid.id)
      AND NOT EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=source.id)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints r WHERE r.request_id=source.id)
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id)=19
      AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
        AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
          OR j.job_key='track:reverse-likes:collect' OR j.status NOT IN ('completed','failed','cancelled')))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_selfhosted_auth_runs r WHERE r.request_id=source.id
        AND r.job_key='track:reverse-likes:collect')
      AND NOT EXISTS (SELECT FROM public.analysis_revenue_cost_operations r WHERE r.request_id=source.id
        AND r.source_job_key='track:reverse-likes:collect')
      AND NOT EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions r
        WHERE (r.request_id=source.id OR r.source_request_id=source.id) AND r.job_key='track:reverse-likes:collect')
      AND NOT EXISTS (SELECT FROM public.analysis_v2_reverse_like_manifests r WHERE r.request_id=source.id)
      AND (SELECT array_agg(j.job_key::text ORDER BY j.job_key) FROM public.analysis_pipeline_jobs j
        WHERE j.request_id=source.id AND j.job_key LIKE 'track:profile-ai:batch:%'
          AND (j.status,j.attempt_count,j.first_started_at IS NULL)=('cancelled',0,true))
         =ARRAY['track:profile-ai:batch:0','track:profile-ai:batch:1','track:profile-ai:batch:2',
                    'track:profile-ai:batch:3','track:profile-ai:batch:4']
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND (j.job_key,j.status,j.attempt_count)=('track:profile-ai:batch:5','cancelled',1))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations x WHERE x.request_id=source.id AND x.job_key='track:profile-ai:batch:5')
      AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_gender_plans x WHERE x.request_id=source.id AND x.job_key='track:profile-ai:batch:5')
      AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_media_inputs x WHERE x.request_id=source.id AND x.job_key='track:profile-ai:batch:5')
      AND NOT EXISTS (SELECT FROM public.analysis_revenue_cost_operations x WHERE x.request_id=source.id AND x.source_job_key='track:profile-ai:batch:5')
      AND (SELECT array_agg(cardinality(batch.usernames) ORDER BY batch.batch)
        FROM public.earlybird_basic_profile_shortfall_batches(source.id) batch)=ARRAY[30,30,30,30,30,30,4]
      AND (SELECT encode(sha256(convert_to(string_agg(t.topology_kind||'|'||t.batch||'|'||t.item_count||'|'||t.input_hash,
        chr(10) ORDER BY t.topology_kind,t.batch),'UTF8')),'hex')
        FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id=source.id)
        ='22aecf162bc1218ada97092a19df973dc92b230a024a45ab2fee7ad41d345db3'
      AND EXISTS (SELECT FROM public.analysis_order_audit_bundles audit WHERE audit.request_id=source.id
        AND audit.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id)
        AND (audit.followers_collected,audit.followers_declared,audit.following_collected,audit.following_declared,
            audit.public_total,audit.private_total,audit.target_post_count)=(419,420,367,368,184,163,0))
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id=source.id)=10
      AND (SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(r.job_key,r.operation_key,r.input_hash,
        r.actor_id,r.logical_provider,r.credential_slot,r.run_id,r.max_charge_usd,r.actual_usage_usd)
        ORDER BY r.job_key,r.operation_key)::text,'UTF8')),'hex')
        FROM public.analysis_v2_provider_runs r WHERE r.request_id=source.id AND r.status='succeeded'
          AND r.logical_provider='apify' AND r.credential_slot='secondary' AND r.usage_reconciled_at IS NOT NULL)
        ='10e991b0883633377aad6b7f5327ae30fa487d200804e45085b3c60e7af4a982'
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=source.id
        AND a.job_key IN ('track:private-names:batch:0','track:private-names:batch:1','track:profile-ai:batch:6')
        AND (a.status,a.finish_reason,a.usage_complete)=('rejected','REQUEST_HTTP_403',false))=8
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=source.id
        AND (a.job_key,a.stage,a.status,a.usage_complete)=('track:profile-ai:batch:6','genderResolution','cutoff',false)
        AND a.finish_reason IS NULL)=2
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=source.id)=10
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id=source.id::text)=10
      AND (SELECT encode(sha256(convert_to(string_agg(b.operation_key,chr(10) ORDER BY b.operation_key),'UTF8')),'hex')
        FROM public.vertex_ai_budget_reservations b WHERE b.run_id=source.id::text
          AND b.state IN ('settled','cancelled') AND b.usage_unknown AND b.actual_cost_usd IS NULL)
        ='0efe5593ebca090e68d05edd97c313bcefcf545254ff92d4ee70acdc9570a863'
      AND (SELECT encode(sha256(convert_to(string_agg(a.operation_key,chr(10) ORDER BY a.operation_key),'UTF8')),'hex')
        FROM public.analysis_v2_ai_attempts a WHERE a.request_id=source.id)
        ='0efe5593ebca090e68d05edd97c313bcefcf545254ff92d4ee70acdc9570a863'
      AND (SELECT array_agg(encode(sha256(convert_to(n.operation_key,'UTF8')),'hex') ORDER BY n.job_key)
        FROM public.analysis_v2_scheduler_operations n WHERE n.request_id=source.id AND n.stage='privateAccountName'
          AND n.job_key IN ('track:private-names:batch:0','track:private-names:batch:1') AND n.status='ready'
          AND n.result_json->>'source'='safe_fallback' AND n.result_json->>'operationKey'=n.operation_key
          AND n.result_json->'resultHash'='null'::jsonb
          AND jsonb_array_length(n.result_json->'results')=CASE WHEN n.job_key LIKE '%:0' THEN 100 ELSE 63 END)
        =public.earlybird_standard_005408_private_hashes();
$$;

CREATE FUNCTION public.earlybird_standard_005408_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT scope.order_id,scope.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) scope
    JOIN public.earlybird_orders paid ON paid.id=scope.order_id
    WHERE paid.paid_at>=timestamptz '2026-12-03 00:54:08+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:54:09+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)=('standard',6900,420,368);
$$;

CREATE FUNCTION public.earlybird_standard_005408_private_payload(p_request uuid,p_job text,p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT n.result_json FROM public.earlybird_standard_005408_scope(p_request) scope
    JOIN public.analysis_v2_scheduler_operations n ON n.request_id=scope.source_request_id
      AND (n.job_key,n.operation_key,n.stage,n.status)=(p_job,p_operation,'privateAccountName','ready')
    WHERE p_job IN ('track:private-names:batch:0','track:private-names:batch:1')
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scope.source_request_id
      AND encode(sha256(convert_to(n.operation_key,'UTF8')),'hex')=
        (public.earlybird_standard_005408_private_hashes())[split_part(p_job,':',4)::integer+1]
      AND n.result_json->>'source'='safe_fallback' AND n.result_json->>'operationKey'=p_operation
      AND n.result_json->'resultHash'='null'::jsonb
      AND jsonb_array_length(n.result_json->'results')=CASE WHEN p_job LIKE '%:0' THEN 100 ELSE 63 END;
$$;

CREATE FUNCTION public.load_paid_standard_profile_005408_recovery(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
    scoped record;
    batch_index integer;
    candidates jsonb;
BEGIN
    SELECT * INTO scoped FROM public.earlybird_standard_005408_scope(p_request_id);
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF p_job_key IS NULL OR p_job_key!~'^track:profile-ai:batch:[0-6]$'
       OR NOT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments f ON f.order_id=paid.id AND f.request_id=p_request_id
        JOIN public.analysis_requests r ON r.id=f.request_id AND r.user_id=paid.user_id
        JOIN public.analysis_pipeline_jobs j ON j.request_id=r.id AND j.job_key=p_job_key
        WHERE paid.id=scoped.order_id AND paid.result_request_id=r.id AND paid.status='analysis_in_progress'
          AND f.status='analysis_in_progress' AND r.status='processing'
          AND (r.pipeline_version,r.plan_access_mode_snapshot)=('v2','production')
          AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
          AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
          AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
          AND (j.lease_token,j.input_hash)=(p_claim_token,p_job_input_hash)
          AND j.lease_expires_at>statement_timestamp()
          AND public.earlybird_vertex_incident_checkpoint_source(p_request_id)=scoped.source_request_id
       ) THEN RAISE EXCEPTION 'PAID_STANDARD_005408_PROFILE_FENCE_INVALID'; END IF;
    batch_index:=split_part(p_job_key,':',4)::integer;
    SELECT coalesce(jsonb_agg('candidate:'||substr(encode(sha256(convert_to(
        'analysis-v2-candidate-id-v1'||chr(10)||outcome.username,'UTF8')),'hex'),1,40) ORDER BY outcome.ordinal),'[]')
    INTO candidates
    FROM public.earlybird_basic_profile_shortfall_batches(scoped.source_request_id) saved
    JOIN public.analysis_v2_dag_batch_topology current_topology
      ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch,
          current_topology.input_hash,current_topology.item_count)
        =(p_request_id,'profile',saved.batch,saved.topology_hash,cardinality(saved.usernames))
    JOIN public.analysis_v2_profile_fetch_batches normalized
      ON (normalized.request_id,normalized.job_key,normalized.requested_usernames)
        =(p_request_id,'track:profiles:batch:'||saved.batch,saved.usernames)
    JOIN public.analysis_v2_profile_fetch_outcomes outcome
      ON (outcome.request_id,outcome.job_key,outcome.attempt,outcome.status)
        =(normalized.request_id,normalized.job_key,'fresh_apify','success')
    WHERE saved.batch=batch_index AND outcome.username=ANY(saved.usernames)
      AND outcome.profile_snapshot->>'isPrivate'='false'
      AND EXISTS (
        SELECT FROM public.analysis_v2_recovery_provider_run_adoptions adopted
        JOIN public.analysis_v2_provider_runs prior
          ON (prior.request_id,prior.job_key,prior.operation_key,prior.run_id)
           =(adopted.source_request_id,adopted.source_job_key,adopted.source_operation_key,adopted.source_run_id)
        WHERE adopted.request_id=p_request_id AND adopted.job_key=normalized.job_key
          AND adopted.source_request_id=scoped.source_request_id
          AND prior.job_key=normalized.job_key AND prior.status='succeeded' AND prior.usage_reconciled_at IS NOT NULL
      );
    IF jsonb_array_length(candidates)<>(ARRAY[30,30,30,30,29,30,4])[batch_index+1]
    THEN RAISE EXCEPTION 'PAID_STANDARD_005408_PROFILE_HISTORY_DRIFT'; END IF;
    RETURN jsonb_build_object('continuation',true,'scope','paid-standard-005408','revisions','[]'::jsonb,
        'triage','[]'::jsonb,'featureOperations','[]'::jsonb,'resolverOperations','[]'::jsonb,
        'virginCandidates',CASE WHEN batch_index=6 THEN '[]'::jsonb ELSE candidates END,
        'unavailableCandidates',CASE WHEN batch_index=6 THEN candidates ELSE '[]'::jsonb END);
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_005408_private_hashes(),
    public.earlybird_standard_005408_source_key(uuid,uuid),public.earlybird_standard_005408_scope(uuid),
    public.earlybird_standard_005408_private_payload(uuid,text,text),
    public.load_paid_standard_profile_005408_recovery(uuid,text,uuid,text)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
         $old$public.earlybird_basic_010351_source_key(p_order,p_source));$old$,
         $new$public.earlybird_basic_010351_source_key(p_order,p_source),
              public.earlybird_standard_005408_source_key(p_order,p_source));$new$),
        ('public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid)',
         $old$          AND (o.target_followers_count,o.target_following_count)=(329,355)
      )) OR NOT EXISTS ($old$,
         $new$          AND (o.target_followers_count,o.target_following_count)=(329,355)
          OR o.plan_id='standard' AND o.paid_at>=timestamptz '2026-12-03 00:54:08+09'
          AND o.paid_at<timestamptz '2026-12-03 00:54:09+09'
          AND (o.target_followers_count,o.target_following_count)=(420,368)
      )) OR NOT EXISTS ($new$),
        ('public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    WHEN EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request)) THEN false$old$,
         $new$    WHEN EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request)) THEN false
    WHEN EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request)) THEN false$new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$              AND NOT EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))$old$,
         $new$              AND NOT EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
              AND NOT EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))$new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$          THEN jsonb_build_object('paidBasic010351PrivateNameDigests',public.earlybird_basic_010351_private_hashes())
          ELSE '{}'::jsonb END$old$,
         $new$          THEN jsonb_build_object('paidBasic010351PrivateNameDigests',public.earlybird_basic_010351_private_hashes())
          ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
          THEN jsonb_build_object('paidStandard005408PrivateNameDigests',public.earlybird_standard_005408_private_hashes())
          ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:reverse-likes:collect'
            AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
          THEN '{"paidStandardProfileReverseLikes":true}'::jsonb ELSE '{}'::jsonb END$new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
        THEN '{"continuedBasicProfileRecovery":true,"paidStandard005408Successor":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
        ('public.load_paid_basic_profile_010351_recovery(uuid,text,uuid,text)',
         $old$    IF NOT FOUND THEN RETURN NULL; END IF;$old$,
         $new$    IF NOT FOUND THEN RETURN public.load_paid_standard_profile_005408_recovery(
        p_request_id,p_job_key,p_claim_token,p_job_input_hash); END IF;$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$           AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id)) THEN
            v_coupon_payload := public.earlybird_basic_010351_private_payload(p_request_id,p_job_key,p_operation_key);$old$,
         $new$           AND (EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
             OR EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))) THEN
            v_coupon_payload := coalesce(public.earlybird_basic_010351_private_payload(p_request_id,p_job_key,p_operation_key),
                public.earlybird_standard_005408_private_payload(p_request_id,p_job_key,p_operation_key));$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$            AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id)))$old$,
         $new$            AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id)))
        OR (p_job_key='track:private-names:batch:1' AND p_batch=1
            AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id)))$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$                  THEN operation.result_json=public.earlybird_basic_010351_private_payload(p_request_id,p_job_key,p_operation_key)
                  ELSE$old$,
         $new$                  THEN operation.result_json=public.earlybird_basic_010351_private_payload(p_request_id,p_job_key,p_operation_key)
                  WHEN EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
                  THEN operation.result_json=public.earlybird_standard_005408_private_payload(p_request_id,p_job_key,p_operation_key)
                  ELSE$new$),
        ('public.assert_paid_basic_profile_2047_model_not_repeated(uuid,text)',
         $old$        JOIN public.vertex_ai_budget_reservations b ON b.run_id=scope.source_request_id::text
          AND b.operation_key=p_operation_key AND b.usage_unknown)$old$,
         $new$        JOIN public.vertex_ai_budget_reservations b ON b.run_id=scope.source_request_id::text
          AND b.operation_key=p_operation_key AND b.usage_unknown)
       OR EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id) scope
        JOIN public.vertex_ai_budget_reservations b ON b.run_id=scope.source_request_id::text
          AND b.operation_key=p_operation_key AND b.usage_unknown)$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    THEN RAISE EXCEPTION 'PAID_BASIC_010351_PROTECTED_PROFILE_BATCH'; END IF;$old$,
         $new$    THEN RAISE EXCEPTION 'PAID_BASIC_010351_PROTECTED_PROFILE_BATCH'; END IF;
    IF p_job_key='track:profile-ai:batch:6'
       AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
    THEN RAISE EXCEPTION 'PAID_STANDARD_005408_PROTECTED_PROFILE_BATCH'; END IF;$new$),
        ('public.earlybird_standard_profile_0109_reverse_likes_allowed(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$        JOIN public.earlybird_standard_narrative_replays replay ON replay.source_request_id=src.id
        JOIN public.earlybird_orders paid ON paid.id=replay.order_id
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)=(p_request,p_job,p_claim)
        WHERE src.id=coalesce(public.earlybird_standard_profile_0109_destination_source(p_request),
            public.earlybird_standard_profile_2345_destination_source(p_request))
          AND p_job='track:reverse-likes:collect'$old$,
         $new$        JOIN LATERAL (
            SELECT replay.order_id FROM public.earlybird_standard_narrative_replays replay
            WHERE replay.source_request_id=src.id
              AND src.id=coalesce(public.earlybird_standard_profile_0109_destination_source(p_request),
                  public.earlybird_standard_profile_2345_destination_source(p_request))
            UNION ALL
            SELECT scoped.order_id FROM public.earlybird_standard_005408_scope(p_request) scoped
            WHERE scoped.source_request_id=src.id
        ) replay ON true
        JOIN public.earlybird_orders paid ON paid.id=replay.order_id
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)=(p_request,p_job,p_claim)
        WHERE p_job='track:reverse-likes:collect'$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    IF EXISTS (SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS intent WHERE intent.request_id = p_request_id AND intent.completed_at IS NULL) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED', ERRCODE = 'P0001';
    END IF;$old$,
         $new$    IF EXISTS (SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS intent WHERE intent.request_id = p_request_id AND intent.completed_at IS NULL) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_CLEANUP_REQUIRED', ERRCODE = 'P0001';
    END IF;
    IF p_job_key='track:reverse-likes:collect'
       AND EXISTS (SELECT FROM public.earlybird_standard_005408_scope(p_request_id))
       AND NOT public.earlybird_standard_profile_0109_reverse_likes_allowed(
           p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_STANDARD_005408_REVERSE_LIKES_SCOPE_DRIFT'; END IF;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_005408_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
