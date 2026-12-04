BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- The archived GET proof binds this signed order's eight receipts and both
-- original private-name inputs. The original request and cost rows stay intact.
CREATE FUNCTION public.earlybird_basic_010351_private_hashes()
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT ARRAY[
        'd5070de2f5bbae41197438d92d653e1b69a30ab044ebc1c9418dd0af6e9f91e3',
        'a91299726bae89d069f25d985f3e51ede107d354f713eaf7411e14ab4618b262'
    ]::text[];
$$;

CREATE FUNCTION public.earlybird_basic_010351_source_key(p_order uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT names.operation_key::text
    FROM public.earlybird_orders paid
    JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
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
    WHERE paid.id=p_order AND paid.paid_at>=timestamptz '2026-12-03 01:03:51+09'
      AND paid.paid_at<timestamptz '2026-12-03 01:03:52+09'
      AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
        =('basic',3900,3900,'secondary')
      AND paid.disclosure_version='earlybird-auto-email-v4' AND NOT paid.operator_paid_checkout_pilot
      AND paid.seller_reference_confirmed_at IS NOT NULL AND paid.payment_id IS NOT NULL
      AND paid.actual_groble_product_id=paid.expected_groble_product_id
      AND (paid.target_followers_count,paid.target_following_count)=(329,355)
      AND source.idempotency_key='earlybird:'||paid.id::text AND source.status='failed'
      AND (source.pipeline_version,source.plan_access_mode_snapshot,source.selected_plan_id_snapshot)=('v2','production','basic')
      AND (source.policy_versions_snapshot->>'aiStage',source.policy_versions_snapshot->>'scheduler')
        =('ai-stage-policy-v2.11','ai-scheduler-v1')
      AND preflight.status='consumed' AND preflight.consumed_request_id=source.id
      AND preflight.access_mode='production' AND preflight.admission_status='ready'
      AND preflight.admission_selected_plan_id='basic' AND preflight.admission_refreshed_at IS NOT NULL
      AND preflight.policy_versions_snapshot=source.policy_versions_snapshot
      AND (preflight.admission_target_followers_count,preflight.admission_target_following_count)=(329,355)
      AND preflight.pii_scrubbed_at IS NOT NULL
      AND preflight.target_instagram_id='retained.'||substr(replace(preflight.id::text,'-',''),1,20)
      AND (failure.failed_job_key,failure.error_code,source.error_message)
        =('track:profile-ai:batch:2','AI_GENERATION_REQUEST_ERROR','AI_GENERATION_REQUEST_ERROR')
      AND failure.created_at>=timestamptz '2026-12-03 03:35:39+09'
      AND failure.created_at<timestamptz '2026-12-03 03:35:40+09'
      AND cleanup.completed_at IS NOT NULL
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.order_id=paid.id AND w.payment_id=paid.payment_id
        AND (w.product_id,w.amount_krw,w.event_type,w.disposition)
          =(paid.expected_groble_product_id,3900,'payment.completed','accepted'))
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
      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id)=14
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
         =ARRAY['track:profile-ai:batch:0','track:profile-ai:batch:1','track:profile-ai:batch:4']
      AND (SELECT array_agg(cardinality(batch.usernames) ORDER BY batch.batch)
        FROM public.earlybird_basic_profile_shortfall_batches(source.id) batch)=ARRAY[30,30,30,30,10]
      AND (SELECT encode(sha256(convert_to(string_agg(t.topology_kind||'|'||t.batch||'|'||t.item_count||'|'||t.input_hash,
        chr(10) ORDER BY t.topology_kind,t.batch),'UTF8')),'hex')
        FROM public.analysis_v2_dag_batch_topology t WHERE t.request_id=source.id)
        ='50c7ec6efb30d87ee1687e8d7ca54b61effcb2121046ed21830dda2c3130a38b'
      AND EXISTS (SELECT FROM public.analysis_order_audit_bundles audit WHERE audit.request_id=source.id
        AND audit.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=source.id)
        AND (audit.followers_collected,audit.followers_declared,audit.following_collected,audit.following_declared,
            audit.public_total,audit.private_total,audit.target_post_count)=(326,329,354,355,130,107,0))
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id=source.id)=8
      AND (SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(r.job_key,r.operation_key,r.input_hash,
        r.actor_id,r.logical_provider,r.credential_slot,r.run_id,r.max_charge_usd,r.actual_usage_usd)
        ORDER BY r.job_key,r.operation_key)::text,'UTF8')),'hex')
        FROM public.analysis_v2_provider_runs r WHERE r.request_id=source.id AND r.status='succeeded'
          AND r.logical_provider='apify' AND r.credential_slot='secondary' AND r.usage_reconciled_at IS NOT NULL)
        ='f81ff4b4bed080c3b4d1fe1a0e0d92349e5b5e72a05f11aa0537706f8b091c68'
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=source.id
        AND a.job_key IN ('track:private-names:batch:0','track:private-names:batch:1','track:profile-ai:batch:2')
        AND a.status='rejected' AND a.finish_reason='REQUEST_HTTP_403' AND NOT a.usage_complete)=15
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=source.id)=15
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id=source.id::text)=15
      AND (SELECT encode(sha256(convert_to(string_agg(b.operation_key,chr(10) ORDER BY b.operation_key),'UTF8')),'hex')
        FROM public.vertex_ai_budget_reservations b WHERE b.run_id=source.id::text
          AND b.state='settled' AND b.usage_unknown AND b.actual_cost_usd IS NULL)
        ='6a8afbbfe91531e9afcb8c3c549afdb7afdcfaf3c7068c516732babed279ba40'
      AND (SELECT array_agg(encode(sha256(convert_to(n.operation_key,'UTF8')),'hex') ORDER BY n.job_key)
        FROM public.analysis_v2_scheduler_operations n WHERE n.request_id=source.id AND n.stage='privateAccountName'
          AND n.job_key IN ('track:private-names:batch:0','track:private-names:batch:1') AND n.status='ready'
          AND n.result_json->>'source'='safe_fallback' AND n.result_json->>'operationKey'=n.operation_key
          AND n.result_json->'resultHash'='null'::jsonb
          AND jsonb_array_length(n.result_json->'results')=CASE WHEN n.job_key LIKE '%:0' THEN 100 ELSE 7 END)
        =public.earlybird_basic_010351_private_hashes();
$$;

CREATE FUNCTION public.earlybird_basic_010351_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT scope.order_id,scope.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) scope
    JOIN public.earlybird_orders paid ON paid.id=scope.order_id
    WHERE paid.paid_at>=timestamptz '2026-12-03 01:03:51+09'
      AND paid.paid_at<timestamptz '2026-12-03 01:03:52+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)=('basic',3900,329,355);
$$;

CREATE FUNCTION public.earlybird_basic_010351_private_payload(p_request uuid,p_job text,p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT n.result_json FROM public.earlybird_basic_010351_scope(p_request) scope
    JOIN public.analysis_v2_scheduler_operations n ON n.request_id=scope.source_request_id
      AND (n.job_key,n.operation_key,n.stage,n.status)=(p_job,p_operation,'privateAccountName','ready')
    WHERE p_job IN ('track:private-names:batch:0','track:private-names:batch:1')
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scope.source_request_id
      AND encode(sha256(convert_to(n.operation_key,'UTF8')),'hex')=
        (public.earlybird_basic_010351_private_hashes())[split_part(p_job,':',4)::integer+1]
      AND n.result_json->>'source'='safe_fallback' AND n.result_json->>'operationKey'=p_operation
      AND n.result_json->'resultHash'='null'::jsonb
      AND jsonb_array_length(n.result_json->'results')=CASE WHEN p_job LIKE '%:0' THEN 100 ELSE 7 END;
$$;

CREATE FUNCTION public.load_paid_basic_profile_010351_recovery(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
    scoped record;
    batch_index integer;
    candidates jsonb;
BEGIN
    SELECT * INTO scoped FROM public.earlybird_basic_010351_scope(p_request_id);
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF p_job_key IS NULL OR p_job_key!~'^track:profile-ai:batch:[0-4]$'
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
       ) THEN RAISE EXCEPTION 'PAID_BASIC_010351_PROFILE_FENCE_INVALID'; END IF;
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
    IF jsonb_array_length(candidates)<>(ARRAY[30,30,29,29,10])[batch_index+1]
    THEN RAISE EXCEPTION 'PAID_BASIC_010351_PROFILE_HISTORY_DRIFT'; END IF;
    RETURN jsonb_build_object('continuation',true,'scope','paid-basic-010351','revisions','[]'::jsonb,
        'triage','[]'::jsonb,'featureOperations','[]'::jsonb,'resolverOperations','[]'::jsonb,
        'virginCandidates',CASE WHEN batch_index=2 THEN '[]'::jsonb ELSE candidates END,
        'unavailableCandidates',CASE WHEN batch_index=2 THEN candidates ELSE '[]'::jsonb END);
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_010351_private_hashes(),
    public.earlybird_basic_010351_source_key(uuid,uuid),public.earlybird_basic_010351_scope(uuid),
    public.earlybird_basic_010351_private_payload(uuid,text,text),
    public.load_paid_basic_profile_010351_recovery(uuid,text,uuid,text)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
         $old$public.earlybird_basic_001626_source_key(p_order,p_source));$old$,
         $new$public.earlybird_basic_001626_source_key(p_order,p_source),
              public.earlybird_basic_010351_source_key(p_order,p_source));$new$),
        ('public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid)',
         $old$          AND (o.target_followers_count,o.target_following_count)=(296,316)
      )) OR NOT EXISTS ($old$,
         $new$          AND (o.target_followers_count,o.target_following_count)=(296,316)
          OR o.plan_id='basic' AND o.paid_at>=timestamptz '2026-12-03 01:03:51+09'
          AND o.paid_at<timestamptz '2026-12-03 01:03:52+09'
          AND (o.target_followers_count,o.target_following_count)=(329,355)
      )) OR NOT EXISTS ($new$),
        ('public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    WHEN EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request))
    THEN public.earlybird_basic_001626_allows_profile_charge($old$,
         $new$    WHEN EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request)) THEN false
    WHEN EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request))
    THEN public.earlybird_basic_001626_allows_profile_charge($new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$              AND NOT EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))
        ),'{}'::jsonb) ELSE '{}'::jsonb END$old$,
         $new$              AND NOT EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))
              AND NOT EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
        ),'{}'::jsonb) ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
          THEN jsonb_build_object('paidBasic010351PrivateNameDigests',public.earlybird_basic_010351_private_hashes())
          ELSE '{}'::jsonb END$new$),
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$      || CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
        THEN '{"continuedBasicProfileRecovery":true,"paidBasic010351Successor":true}'::jsonb ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
        ('public.load_paid_basic_profile_0152_recovery(uuid,text,uuid,text)',
         $old$    IF NOT FOUND THEN RETURN NULL; END IF;$old$,
         $new$    IF NOT FOUND THEN RETURN public.load_paid_basic_profile_010351_recovery(
        p_request_id,p_job_key,p_claim_token,p_job_input_hash); END IF;$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$        IF p_job_key='track:private-names:batch:0'
           AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))$old$,
         $new$        IF p_job_key IN ('track:private-names:batch:0','track:private-names:batch:1')
           AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id)) THEN
            v_coupon_payload := public.earlybird_basic_010351_private_payload(p_request_id,p_job_key,p_operation_key);
            IF p_stage IS DISTINCT FROM 'privateAccountName' OR v_coupon_payload IS NULL THEN
                RAISE EXCEPTION 'PAID_BASIC_010351_PRIVATE_NAME_INPUT_DRIFT';
            END IF;
            INSERT INTO public.analysis_v2_scheduler_operations AS saved(
                request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,result_json,completed_at
            ) VALUES (p_request_id,p_job_key,p_operation_key,p_stage,'ready',p_operation_claim_token,
                v_job.lease_expires_at,v_coupon_payload,v_now)
            ON CONFLICT (request_id,operation_key) DO UPDATE SET updated_at=clock_timestamp()
            WHERE (saved.job_key,saved.stage,saved.status,saved.result_json) =
                (p_job_key,p_stage,'ready',v_coupon_payload)
            RETURNING * INTO v_operation;
            IF NOT FOUND OR v_job.lease_expires_at<=clock_timestamp() THEN
                RAISE EXCEPTION 'ANALYSIS_V2_SCHEDULER_OPERATION_FENCE_MISMATCH';
            END IF;
            RETURN QUERY SELECT 'ready'::text,NULL::uuid,FALSE,v_coupon_payload,NULL::timestamptz;
            RETURN;
        END IF;
        IF p_job_key='track:private-names:batch:0'
           AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id))$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$        (p_job_key='track:private-names:batch:1' AND p_batch=1
            AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id)))$old$,
         $new$        (p_job_key='track:private-names:batch:1' AND p_batch=1
            AND EXISTS (SELECT FROM public.earlybird_basic_001626_scope(p_request_id)))
        OR (p_job_key='track:private-names:batch:1' AND p_batch=1
            AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id)))$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$              AND public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id)=p_operation_key$old$,
         $new$              AND CASE WHEN EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
                  THEN operation.result_json=public.earlybird_basic_010351_private_payload(p_request_id,p_job_key,p_operation_key)
                  ELSE public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id)=p_operation_key
              END$new$),
        ('public.assert_paid_basic_profile_2047_model_not_repeated(uuid,text)',
         $old$       OR EXISTS (SELECT FROM public.paid_basic_profile_0152_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))$old$,
         $new$       OR EXISTS (SELECT FROM public.paid_basic_profile_0152_recoveries s
        WHERE s.request_id=p_request_id AND p_operation_key=ANY(s.protected_operations))
       OR EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id) scope
        JOIN public.vertex_ai_budget_reservations b ON b.run_id=scope.source_request_id::text
          AND b.operation_key=p_operation_key AND b.usage_unknown)$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);$old$,
         $new$    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);
    IF p_job_key='track:profile-ai:batch:2'
       AND EXISTS (SELECT FROM public.earlybird_basic_010351_scope(p_request_id))
    THEN RAISE EXCEPTION 'PAID_BASIC_010351_PROTECTED_PROFILE_BATCH'; END IF;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_010351_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
