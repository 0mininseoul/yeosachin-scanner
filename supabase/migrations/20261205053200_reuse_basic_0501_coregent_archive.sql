BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_basic_0501_coregent_archive_scope(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT paid.id FROM public.earlybird_orders paid
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(paid.result_request_id,paid.user_id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||paid.id::text
      AND paid.paid_at=timestamptz '2026-12-03 05:01:36.379651+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.expected_amount_krw)=('basic',3900,3900);
$$;

CREATE FUNCTION public.earlybird_basic_0501_coregent_archive_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_basic_0501_coregent_archive_scope(p_request) IS NOT NULL
       AND EXISTS (
           SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
             AND j.dispatch_generation>=2
       );
$$;

CREATE FUNCTION public.earlybird_basic_0501_coregent_archive_bindings(p_request uuid)
RETURNS TABLE (
    side text, operation_key text, input_hash text, declared integer, collected integer, membership_hash text
)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT spec.side,key.operation_key,key.input_hash,spec.declared,spec.collected,spec.membership_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',363,359,'600964120af3715ec0b130c5ac6eea9b4110f675174dcccfefb094624fcd1bf8'),
        ('following',381,378,'c3704784c82fc20118fb7bb46426c6f497ae5e7315c4abf1304b51507313f2bc')
    ) spec(side,declared,collected,membership_hash)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,spec.side,spec.declared,'basic','relationship-paid-basic-0501-coregent-archive-v1') key
    WHERE o.id=public.earlybird_basic_0501_coregent_archive_scope(p_request);
$$;

CREATE FUNCTION public.earlybird_basic_0501_coregent_archive_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_basic_0501_coregent_archive_required(p_request)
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
               ('rearm','succeeded',encode(sha256(convert_to('basic_0501_coregent_archive:'||r.id::text,'UTF8')),'hex'))
           WHERE (f.order_id,r.id,f.status)=(public.earlybird_basic_0501_coregent_archive_scope(p_request),p_request,'analysis_in_progress')
             AND f.capacity_acquired_at IS NOT NULL
             AND (paid.status,paid.concierge_apify_credential_slot,paid.exclusion_decision)=('analysis_in_progress','secondary','exclude')
             AND paid.seller_reference_confirmed_at IS NOT NULL
             AND paid.actual_groble_product_id=paid.expected_groble_product_id AND NOT paid.operator_paid_checkout_pilot
             AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','basic')
             AND (pre.status,pre.admission_status,pre.admission_selected_plan_id,
                  pre.admission_target_followers_count,pre.admission_target_following_count)=('consumed','ready','basic',363,381)
             AND pre.pii_scrubbed_at IS NULL
             AND r.target_instagram_id=paid.target_instagram_id AND r.excluded_instagram_id IS NOT NULL
             AND r.excluded_instagram_id<>r.target_instagram_id
             AND (target.target_username,target.excluded_username)=(r.target_instagram_id,r.excluded_instagram_id)
             AND target.frozen_at IS NOT NULL AND target.result_hash='8e69d413d28ed3ab04263550255fed87407f66142651bf7ca4d748bedf86c46b'
             AND encode(sha256(convert_to(r.target_instagram_id,'UTF8')),'hex')=
                 '8bf8ec6ee8d085d6ce83fe98a27f66dbdc6fd38d37c96df3c4dcd4956c05dfd0'
             AND r.relationship_coverage_policy='allow_missing_10_v1'
             AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(2,'paid',2)
             AND marker.payload->>'archive_operation'='basic_0501_coregent_archive'
             AND marker.payload->>'old_generation'='1'
             AND marker.payload->>'old_task_sha256'='381b0a96da0e173fb4f7c0b3c274ae53513f41a5b8e7a5fd00c8d15a84cab895'
             AND marker.payload->>'external_run_sha256'='d1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e'
             AND marker.payload->>'external_dataset_sha256'='086e37cd03fcc46d731bec0c9be3fc1b4064246392e4657fd450b561931f4bd7'
             AND marker.payload->'external_cost_usd'='0.737'::jsonb
             AND marker.payload->'external_cost_cap_usd'='0.93'::jsonb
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
             ='8b10f3dd1b78b9eaba796889e12ca97d01476513d40f2a8dbdd18e799affa2ed';
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_0501_coregent_archive_scope(uuid),
    public.earlybird_basic_0501_coregent_archive_required(uuid),
    public.earlybird_basic_0501_coregent_archive_bindings(uuid),
    public.earlybird_basic_0501_coregent_archive_ready(uuid)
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
            AND public.earlybird_standard_0416_official_archive_required(p_request_id)$old$,
         $new$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_0501_coregent_archive_required(p_request_id)
            THEN jsonb_build_object('paidBasic0501CoregentArchive',
                CASE WHEN public.earlybird_basic_0501_coregent_archive_ready(p_request_id)
                   THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_official_archive_required(p_request_id)$new$),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_official_archive_required(p_request_id) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_official_archive_required(p_request_id) THEN$new$),
        (adoption_call,
         $old$    -- Target-profile operation hashes include the request-specific job input.$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_RESERVATION_FORBIDDEN';
    END IF;

    -- Target-profile operation hashes include the request-specific job input.$new$),
        (checkpoint_call,
         $old$    IF public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_official_archive_ready(p_request_id)$old$,
         $new$    IF public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        IF NOT public.earlybird_basic_0501_coregent_archive_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR p_provider IS DISTINCT FROM 'apify'
           OR p_provider_run_id IS DISTINCT FROM 'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e'
           OR NOT EXISTS (
               SELECT FROM public.earlybird_basic_0501_coregent_archive_bindings(p_request_id) key
               WHERE (key.side,key.operation_key,key.input_hash,key.declared,key.collected)
                   =(p_side,p_provider_operation_key,p_input_hash,p_declared_count,v_collected_count)
                 AND key.membership_hash=(
                     SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                         ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                     FROM jsonb_array_elements(p_rows) e(value)
                 )
           )
        THEN RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_official_archive_ready(p_request_id)$new$),
        (freeze_call,
         $old$    IF public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_official_archive_ready(p_request_id)$old$,
         $new$    IF public.earlybird_basic_0501_coregent_archive_required(p_request_id) THEN
        IF NOT public.earlybird_basic_0501_coregent_archive_ready(p_request_id)
           OR (SELECT count(*)
               FROM public.earlybird_basic_0501_coregent_archive_bindings(p_request_id) key
               JOIN public.analysis_v2_relationship_sides s
                 ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.job_claim_token)
                  =(p_request_id,p_job_key,key.side,key.operation_key,key.input_hash,p_claim_token)
               WHERE (s.declared_count,s.collected_count,s.source_status,s.provider,s.provider_credential_slot,
                       s.provider_run_id,s.relationship_coverage_policy)
                  =(key.declared,key.collected,'collected','apify','secondary',
                    'd1a946bd756bd4b4fc7dc1fc890159d2a564d701795ca8a5cbced4aa8f986d6e','allow_missing_10_v1')
                 AND s.completed_at IS NOT NULL
                 AND key.membership_hash=(
                     SELECT encode(sha256(convert_to(string_agg(e.username,chr(10)
                         ORDER BY e.username COLLATE pg_catalog."C"),'UTF8')),'hex')
                     FROM public.analysis_v2_relationship_rows e
                     WHERE (e.request_id,e.job_key,e.side)=(p_request_id,p_job_key,s.side)
                 )
               )<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_PAIR_NOT_VERIFIED'; END IF;
    ELSIF public.earlybird_standard_0416_official_archive_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_official_archive_ready(p_request_id)$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_BASIC_0501_ARCHIVE_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
