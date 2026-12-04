BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_basic_1332_coregent_archive_scope(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT paid.id FROM public.earlybird_orders paid
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(paid.result_request_id,paid.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||paid.id::text
      AND paid.paid_at=timestamptz '2026-12-03 13:32:32.371657+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.expected_amount_krw)=('basic',3900,3900);
$$;

CREATE FUNCTION public.earlybird_basic_1332_coregent_archive_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_basic_1332_coregent_archive_scope(p_request) IS NOT NULL
       AND EXISTS (
           SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
             AND j.dispatch_generation>=2
       );
$$;

CREATE FUNCTION public.earlybird_basic_1332_coregent_archive_bindings(p_request uuid)
RETURNS TABLE (
    side text, operation_key text, input_hash text, declared integer, collected integer, membership_hash text
)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT spec.side,key.operation_key,key.input_hash,spec.declared,spec.collected,spec.membership_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',175,174,'673bf839f02cc23076666f2b8f8df6ed2f6d42100b953ac19e02f6453c017fba'),
        ('following',158,158,'b38fc99e6cf46a5c2d092ff0886888bc8596dfd4bf428b887445989388cee14b')
    ) spec(side,declared,collected,membership_hash)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,spec.side,spec.declared,'basic','relationship-paid-basic-1332-coregent-archive-v1') key
    WHERE o.id=public.earlybird_basic_1332_coregent_archive_scope(p_request);
$$;

CREATE FUNCTION public.earlybird_basic_1332_coregent_archive_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_basic_1332_coregent_archive_required(p_request)
       AND EXISTS (
           SELECT FROM public.earlybird_fulfillments f
           JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id)=(f.order_id,f.request_id)
           JOIN public.users buyer ON (buyer.id,buyer.lifecycle)=(paid.user_id,'active')
           JOIN public.analysis_requests r ON (r.id,r.status,r.preflight_id)=(f.request_id,'processing',paid.preflight_id)
           JOIN public.analysis_preflights pre ON (pre.id,pre.user_id,pre.consumed_request_id)=(r.preflight_id,paid.user_id,r.id)
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
           JOIN public.analysis_v2_target_evidence_manifests target
             ON (target.request_id,target.job_key)=(r.id,'track:target-evidence:collect')
           JOIN public.analysis_pipeline_jobs target_job
             ON (target_job.request_id,target_job.job_key,target_job.status)=(target.request_id,target.job_key,'completed')
           JOIN public.maintenance_jobs marker ON (marker.kind,marker.state,marker.target_key_hash)=
               ('rearm','succeeded',encode(sha256(convert_to('basic_1332_coregent_archive:'||r.id::text,'UTF8')),'hex'))
           WHERE (f.order_id,r.id,f.status)=(public.earlybird_basic_1332_coregent_archive_scope(p_request),p_request,'analysis_in_progress')
             AND f.capacity_acquired_at IS NOT NULL
             AND (paid.status,paid.concierge_apify_credential_slot,paid.exclusion_decision)=('analysis_in_progress','secondary','skip')
             AND (paid.target_followers_count,paid.target_following_count)=(175,158)
             AND paid.seller_reference_confirmed_at IS NOT NULL
             AND paid.actual_groble_product_id=paid.expected_groble_product_id AND NOT paid.operator_paid_checkout_pilot
             AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','basic')
             AND (pre.status,pre.admission_status,pre.admission_selected_plan_id,
                  pre.admission_target_followers_count,pre.admission_target_following_count)=('consumed','ready','basic',175,158)
             AND pre.pii_scrubbed_at IS NULL
             AND r.target_instagram_id=paid.target_instagram_id AND target.target_username=r.target_instagram_id
             AND paid.excluded_instagram_id IS NULL AND r.excluded_instagram_id IS NULL
             AND pre.excluded_instagram_id IS NULL AND target.excluded_username IS NULL
             AND r.exclusion_decision_snapshot='skip' AND pre.exclusion_decision='skip'
             AND target.frozen_at IS NOT NULL AND target.result_hash='a3d82e71c445def4b30001a2b51b7987a5d256f3238fa52d1463ddece9596741'
             AND encode(sha256(convert_to(r.target_instagram_id,'UTF8')),'hex')=
                 'cdee42eed61db994ba919e468b8f7edb30af253811d23ad658439015219cf153'
             AND r.relationship_coverage_policy='allow_missing_10_v1'
             AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(2,'paid',2)
             AND marker.payload->>'archive_operation'='basic_1332_coregent_archive'
             AND marker.payload->>'old_generation'='1'
             AND marker.payload->>'old_task_sha256'='0d441ba6897284591ff080cdcbb4401567998d0e00b0169cc333e619f3eab58d'
             AND marker.payload->>'provider_ledger_sha256'='938fb337202522dceb978f80f468a31c65835b134e6f361b5a280bc057018a09'
             AND marker.payload->>'failure_receipt_sha256'='3308566d519f518944a192ac1f35bb2de7aa974fa6c24e2425514a0013aad604'
             AND marker.payload->>'cleanup_intent_sha256'='2220eb3f99fb504d34b7111838249368495fd13640bff3904e898307dee33ccc'
             AND marker.payload->>'external_run_sha256'='14963381d7e69929dbc3524ec6a94c769caea2d75b7d6b5b9ebdafa63fd7b38a'
             AND marker.payload->>'external_dataset_sha256'='f53053179049380cffce11dd2dfa4e5c6ea109c36ca665241b5ee2f7188912c3'
             AND marker.payload->'external_cost_usd'='0.332'::jsonb
             AND marker.payload->'external_cost_cap_usd'='0.52'::jsonb
             AND marker.content_hash=encode(sha256(convert_to(marker.payload::text,'UTF8')),'hex')
             AND EXISTS (
                 SELECT FROM public.earlybird_webhook_events e
                 WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
                   =(paid.id,paid.payment_id,paid.expected_groble_product_id,3900,'payment.completed','accepted')
             )
             AND NOT EXISTS (
                 SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
                   AND (e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw,0)>0
                        OR e.event_type IN ('payment.refunded','payment.cancel_requested'))
             )
             AND EXISTS (SELECT FROM public.paid_result_email_recipients e
                         WHERE e.order_id=f.order_id AND e.expires_at>statement_timestamp())
             AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=f.order_id)
             AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=r.id)
       )
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request)=5
       AND (SELECT encode(sha256(convert_to(string_agg(h.sha,chr(10) ORDER BY h.sha),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                    d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                  FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
                    AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                    AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                    AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) h)
             ='938fb337202522dceb978f80f468a31c65835b134e6f361b5a280bc057018a09';
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_1332_coregent_archive_scope(uuid),
    public.earlybird_basic_1332_coregent_archive_required(uuid),
    public.earlybird_basic_1332_coregent_archive_bindings(uuid),
    public.earlybird_basic_1332_coregent_archive_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
    context_call constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    adoption_call constant text := 'public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)';
    checkpoint_call constant text := 'public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text := 'public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context_call,
         $old$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_0501_coregent_archive_required(p_request_id)$old$,
         $new$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_1332_coregent_archive_required(p_request_id)
            THEN jsonb_build_object('paidBasic1332CoregentArchive',
                CASE WHEN public.earlybird_basic_1332_coregent_archive_ready(p_request_id)
                   THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_0501_coregent_archive_required(p_request_id)$new$),
        (reserve_call,
         $old$AND public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_RESERVATION_FORBIDDEN';$old$,
         $new$AND public.earlybird_basic_1332_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1332_ARCHIVE_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_RESERVATION_FORBIDDEN';$new$),
        (adoption_call,
         $old$AND public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_RESERVATION_FORBIDDEN';$old$,
         $new$AND public.earlybird_basic_1332_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1332_ARCHIVE_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_RESERVATION_FORBIDDEN';$new$),
        (checkpoint_call,
         $old$    IF public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        IF NOT public.earlybird_basic_0501_coregent_archive_ready(p_request_id)$old$,
         $new$    IF public.earlybird_basic_0501_coregent_archive_required(p_request_id)
       OR public.earlybird_basic_1332_coregent_archive_required(p_request_id) THEN
        IF NOT (public.earlybird_basic_0501_coregent_archive_ready(p_request_id)
                OR public.earlybird_basic_1332_coregent_archive_ready(p_request_id))$new$),
        (checkpoint_call,
         $old$FROM public.earlybird_basic_0501_coregent_archive_bindings(p_request_id) key$old$,
         $new$FROM (
                   SELECT * FROM public.earlybird_basic_0501_coregent_archive_bindings(p_request_id)
                   UNION ALL SELECT * FROM public.earlybird_basic_1332_coregent_archive_bindings(p_request_id)
               ) key$new$),
        (freeze_call,
         $old$    IF public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        IF NOT public.earlybird_basic_0501_coregent_archive_ready(p_request_id)$old$,
         $new$    IF public.earlybird_basic_0501_coregent_archive_required(p_request_id)
       OR public.earlybird_basic_1332_coregent_archive_required(p_request_id) THEN
        IF NOT (public.earlybird_basic_0501_coregent_archive_ready(p_request_id)
                OR public.earlybird_basic_1332_coregent_archive_ready(p_request_id))$new$),
        (freeze_call,
         $old$FROM public.earlybird_basic_0501_coregent_archive_bindings(p_request_id) key$old$,
         $new$FROM (
                   SELECT * FROM public.earlybird_basic_0501_coregent_archive_bindings(p_request_id)
                   UNION ALL SELECT * FROM public.earlybird_basic_1332_coregent_archive_bindings(p_request_id)
               ) key$new$),
        (checkpoint_call,
         $old$p_provider_run_id IS DISTINCT FROM 'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e'$old$,
         $new$p_provider_run_id IS DISTINCT FROM (CASE WHEN public.earlybird_basic_1332_coregent_archive_required(p_request_id)
                    THEN '14963381d7e69929dbc3524ec6a94c769caea2d75b7d6b5b9ebdafa63fd7b38a' ELSE 'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e' END)$new$),
        (freeze_call,
         $old$'d1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e','allow_missing_10_v1')$old$,
         $new$CASE WHEN public.earlybird_basic_1332_coregent_archive_required(p_request_id)
                    THEN '14963381d7e69929dbc3524ec6a94c769caea2d75b7d6b5b9ebdafa63fd7b38a' ELSE 'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e' END,'allow_missing_10_v1')$new$),
        (checkpoint_call,
         $old$THEN RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_DRIFT'; END IF;$old$,
         $new$THEN
            RAISE EXCEPTION USING MESSAGE=CASE WHEN public.earlybird_basic_1332_coregent_archive_required(p_request_id)
                THEN 'PAID_BASIC_1332_ARCHIVE_DRIFT' ELSE 'PAID_BASIC_0501_ARCHIVE_DRIFT' END;
        END IF;$new$),
        (freeze_call,
         $old$THEN RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_PAIR_NOT_VERIFIED'; END IF;$old$,
         $new$THEN
            RAISE EXCEPTION USING MESSAGE=CASE WHEN public.earlybird_basic_1332_coregent_archive_required(p_request_id)
                THEN 'PAID_BASIC_1332_ARCHIVE_PAIR_NOT_VERIFIED' ELSE 'PAID_BASIC_0501_ARCHIVE_PAIR_NOT_VERIFIED' END;
        END IF;$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1332_ARCHIVE_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
