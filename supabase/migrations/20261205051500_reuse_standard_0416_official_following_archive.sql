BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_standard_0416_official_archive_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_standard_0416_coregent_scope(p_request) IS NOT NULL
       AND EXISTS (
           SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
             AND j.dispatch_generation>=4
       );
$$;

CREATE FUNCTION public.earlybird_standard_0416_official_archive_bindings(p_request uuid)
RETURNS TABLE (
    side text, operation_key text, input_hash text, declared integer, collected integer,
    retained_run_hash text, membership_hash text
)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT spec.side,key.operation_key,key.input_hash,spec.declared,spec.collected,
           spec.retained_run_hash,spec.membership_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',428,426,'relationship-paid-standard-0416-retained-followers-v1',
         'd5132c9ac01bb28e1d680f100557614459dfbaf97ecd2d021b79d69fd73fe186',
         'e4bead4f8b9838f721b6fae0054d47e2cc1fb996ed9c858fe5b29e9839d9858f'),
        ('following',357,353,'relationship-paid-standard-0416-official-following-v1',
         'c1705db84d00ce1bb43d1aaf280b8c573da3dd54c2c398604ff6cedf2b03a93e',
         '5e39fe1d4774613a66c4f012aee33ca3d8b9258c393effb2e80266598e373d8f')
    ) spec(side,declared,collected,variant,retained_run_hash,membership_hash)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,spec.side,spec.declared,'standard',spec.variant) key
    WHERE o.id=public.earlybird_standard_0416_coregent_scope(p_request);
$$;

CREATE FUNCTION public.earlybird_standard_0416_official_archive_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_standard_0416_official_archive_required(p_request)
       AND EXISTS (
           SELECT FROM public.earlybird_fulfillments f
           JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id)=(f.order_id,f.request_id)
           JOIN public.users buyer ON (buyer.id,buyer.lifecycle)=(paid.user_id,'active')
           JOIN public.analysis_requests r ON (r.id,r.status)=(f.request_id,'processing')
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
           JOIN public.maintenance_jobs m ON (m.kind,m.state,m.target_key_hash)=
               ('rearm','succeeded',encode(sha256(convert_to('standard_0416_official_archive:'||r.id::text,'UTF8')),'hex'))
           WHERE (f.order_id,r.id,f.status)=(public.earlybird_standard_0416_coregent_scope(p_request),p_request,'analysis_in_progress')
             AND f.capacity_acquired_at IS NOT NULL
             AND paid.status='analysis_in_progress' AND paid.seller_reference_confirmed_at IS NOT NULL
             AND paid.actual_groble_product_id=paid.expected_groble_product_id
             AND NOT paid.operator_paid_checkout_pilot
             AND r.relationship_coverage_policy='allow_missing_10_v1'
             AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(4,'paid',2)
             AND m.payload->>'archive_operation'='standard_0416_official_archive'
             AND m.payload->>'old_generation'='3'
             AND m.payload->>'old_task_sha256'='910ea848a8dbce55d9f2560e80402680b685fafcc0ba6f918ca7e27518a7ae6a'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
             AND EXISTS (
                 SELECT FROM public.earlybird_webhook_events e
                 WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
                   =(paid.id,paid.payment_id,paid.expected_groble_product_id,6900,'payment.completed','accepted')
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
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request)=10
       AND (SELECT encode(sha256(convert_to(string_agg(h.sha,chr(10) ORDER BY h.sha),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                    d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                  FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
                    AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                    AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                    AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) h)
             ='865ef5de1291028c5eb6b21ce2b5a0832b960563b8ee350602d392ce7f527131';
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_0416_official_archive_required(uuid),
    public.earlybird_standard_0416_official_archive_bindings(uuid),
    public.earlybird_standard_0416_official_archive_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
    context_call constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    checkpoint_call constant text := 'public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text := 'public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_standard_0416_coderx_required(uuid)',
         $old$AND j.dispatch_generation>=3$old$,
         $new$AND j.dispatch_generation=3$new$),
        (context_call,
         $old$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_coderx_required(p_request_id)$old$,
         $new$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_official_archive_required(p_request_id)
            THEN jsonb_build_object('paidStandard0416OfficialArchive',
                CASE WHEN public.earlybird_standard_0416_official_archive_ready(p_request_id)
                    THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_coderx_required(p_request_id)$new$),
        (context_call,
         $old$            AND NOT public.earlybird_standard_0416_coderx_required(p_request_id)$old$,
         $new$            AND NOT public.earlybird_standard_0416_coderx_required(p_request_id)
            AND NOT public.earlybird_standard_0416_official_archive_required(p_request_id)$new$),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_coderx_required(p_request_id) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_STANDARD_0416_OFFICIAL_ARCHIVE_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_coderx_required(p_request_id) THEN$new$),
        (checkpoint_call,
         $old$    IF public.earlybird_standard_0416_coderx_required(p_request_id) AND p_side='followers' THEN$old$,
         $new$    IF public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_official_archive_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR p_provider IS DISTINCT FROM 'apify'
           OR NOT EXISTS (
               SELECT FROM public.earlybird_standard_0416_official_archive_bindings(p_request_id) key
               WHERE (key.side,key.operation_key,key.input_hash,key.declared,key.collected,key.retained_run_hash)
                   =(p_side,p_provider_operation_key,p_input_hash,p_declared_count,v_collected_count,p_provider_run_id)
                 AND key.membership_hash=(
                     SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                         ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                     FROM jsonb_array_elements(p_rows) e(value)
                 )
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_OFFICIAL_ARCHIVE_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_standard_0416_coderx_required(p_request_id) AND p_side='followers' THEN$new$),
        (freeze_call,
         $old$    IF public.earlybird_standard_0416_coderx_required(p_request_id) THEN$old$,
         $new$    IF public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_official_archive_ready(p_request_id)
           OR (SELECT count(*)
               FROM public.earlybird_standard_0416_official_archive_bindings(p_request_id) key
               JOIN public.analysis_v2_relationship_sides s
                 ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.job_claim_token)
                  =(p_request_id,p_job_key,key.side,key.operation_key,key.input_hash,p_claim_token)
               WHERE (s.declared_count,s.collected_count,s.source_status,s.provider,s.provider_credential_slot,s.provider_run_id,
                      s.relationship_coverage_policy)
                   =(key.declared,key.collected,'collected','apify','secondary',key.retained_run_hash,'allow_missing_10_v1')
                 AND s.completed_at IS NOT NULL
                 AND key.membership_hash=(
                     SELECT encode(sha256(convert_to(string_agg(e.username,chr(10)
                         ORDER BY e.username COLLATE pg_catalog."C"),'UTF8')),'hex')
                     FROM public.analysis_v2_relationship_rows e
                     WHERE (e.request_id,e.job_key,e.side)=(p_request_id,p_job_key,s.side)
                 )
               )<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_OFFICIAL_ARCHIVE_PAIR_NOT_VERIFIED'; END IF;
    ELSIF public.earlybird_standard_0416_coderx_required(p_request_id) THEN$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_0416_OFFICIAL_ARCHIVE_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
