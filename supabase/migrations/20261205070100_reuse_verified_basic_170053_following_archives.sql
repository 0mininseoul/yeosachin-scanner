BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_170053_archives_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT coalesce(encode(sha256(convert_to(p_request::text,'UTF8')),'hex')=
        'd52b9b7bafd3abd965717574dbbac85bbc2c2966e73052c4428376ed81eba8ec'
        AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j
            WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect') AND j.dispatch_generation>=5),false);
$$;

CREATE FUNCTION public.earlybird_basic_170053_archives_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_170053_archives_required(p_request)
       AND public.earlybird_paid_basic_coderx_following_ready(p_request)
       AND EXISTS (
           SELECT FROM public.maintenance_jobs m
           WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
             encode(sha256(convert_to('basic_170053_following_archives:'||p_request::text,'UTF8')),'hex'))
             AND m.payload->>'archive_operation'='basic_170053_following_archives'
             AND m.payload->>'old_generation'='4'
             AND m.payload->>'old_task_sha256'='d5387552f275ba02919bcce90cd637ec74cd518db044da21c640a080ee156c8c'
             AND m.payload->>'provider_ledger_sha256'='97d2473057057ed67b788952a5230495dac4f5c6ab0c9463932a7eca9a59bc48'
             AND m.payload->>'source_receipts_sha256'='d1ba1c4b5d268ab566ca0f9c7487eed939b0061bf527e78149dedcbc82f04b55'
             AND m.payload->>'union_identity_sha256'='1909e27cf13d2664f482895e3c3cfbe642a50946ec645f084dec3563ed4e54c6'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
       )
       AND EXISTS (
           SELECT FROM public.earlybird_orders paid
           JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=paid.id
           JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
           JOIN public.analysis_requests r ON (r.id,r.user_id)=(f.request_id,paid.user_id)
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
           JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side)=(r.id,j.job_key,'followers')
           JOIN public.analysis_v2_target_evidence_manifests target
               ON (target.request_id,target.job_key)=(r.id,'track:target-evidence:collect')
           WHERE paid.id=public.earlybird_paid_basic_coderx_following_order(p_request)
             AND (f.status,r.status,r.relationship_coverage_policy)=('analysis_in_progress','processing','allow_missing_10_v1')
             AND f.capacity_acquired_at IS NOT NULL
             AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(5,'paid',2)
             AND (s.declared_count,s.collected_count,s.result_hash,s.relationship_coverage_policy)=
                 (331,329,'0fd014c0129b3cf1c7ea3aecca1c70b8a6a561081687d3e1f57847cccd896fb8','allow_missing_10_v1')
             AND public.earlybird_basic_retained_tolerance_membership(r.id,'followers')=
                 '4d26568c8b12b419ec7414a4f29f6317fba1b58b1457f3798101bed5770d4216'
             AND target.result_hash='5548274ea0b0fd4d4acd78916549ded3ce999a4970c064068ad2d101480662a0'
             AND target.frozen_at IS NOT NULL AND target.excluded_username IS NOT DISTINCT FROM r.excluded_instagram_id
             AND r.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id
             AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=f.order_id
                   AND e.expires_at>statement_timestamp())
             AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=f.order_id OR e.request_id=r.id)
             AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=r.id)
             AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id IN (r.id,scope.source_request_id))
             AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
                 WHERE b.run_id IN (r.id::text,scope.source_request_id::text) AND (b.state='reserved' OR b.usage_unknown))
             AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_cleanup_intents c
                 WHERE c.request_id IN (r.id,scope.source_request_id) AND c.completed_at IS NULL)
             AND (SELECT count(*) FROM public.analysis_v2_provider_runs d
                    WHERE d.request_id IN (r.id,scope.source_request_id))=8
             AND (SELECT encode(sha256(convert_to(string_agg(q.sha,chr(10) ORDER BY q.sha),'UTF8')),'hex')
                  FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                        d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                        FROM public.analysis_v2_provider_runs d WHERE d.request_id IN (r.id,scope.source_request_id)
                           AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                           AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                           AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) q)
                    ='97d2473057057ed67b788952a5230495dac4f5c6ab0c9463932a7eca9a59bc48'
       );
$$;

CREATE FUNCTION public.earlybird_basic_170053_archives_binding(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT k.operation_key,k.input_hash
    FROM public.earlybird_orders paid
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(lower(paid.target_instagram_id),
        'following',358,'basic','relationship-paid-basic-170053-following-archives-v1') k
    WHERE paid.id=public.earlybird_paid_basic_coderx_following_order(p_request);
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_170053_archives_required(uuid),public.earlybird_basic_170053_archives_ready(uuid),
    public.earlybird_basic_170053_archives_binding(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE patch record; definition text;
    context_call constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    checkpoint_call constant text:='public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context_call,
         $old$            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidBasicCoderXFollowing',$old$,
         $new$            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL
            AND NOT public.earlybird_basic_170053_archives_required(p_request_id)
            THEN jsonb_build_object('paidBasicCoderXFollowing',$new$),
        (context_call,
         $old$         || CASE WHEN p_job_key='track:relationships:collect'
               AND public.earlybird_basic_1700_public_signal_ready(p_request_id)
            THEN '{"paidBasic1700PublicSignalFollowing":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$         || CASE WHEN p_job_key='track:relationships:collect'
               AND public.earlybird_basic_1700_public_signal_ready(p_request_id)
               AND NOT public.earlybird_basic_170053_archives_required(p_request_id)
            THEN '{"paidBasic1700PublicSignalFollowing":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
               AND public.earlybird_basic_170053_archives_required(p_request_id)
            THEN jsonb_build_object('paidBasic170053FollowingArchives',
                CASE WHEN public.earlybird_basic_170053_archives_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END$new$),
        (context_call,
         $old$THEN '{"paidBasic1700FollowingRepair":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$AND NOT public.earlybird_basic_170053_archives_required(p_request_id)
           THEN '{"paidBasic1700FollowingRepair":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_plus_1037_union_required(p_request_id) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_170053_archives_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_170053_ARCHIVE_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_plus_1037_union_required(p_request_id) THEN$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$AND public.earlybird_plus_1037_union_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_PLUS_1037_UNION_RESERVATION_FORBIDDEN';$old$,
         $new$AND public.earlybird_basic_170053_archives_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_170053_ARCHIVE_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_plus_1037_union_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_PLUS_1037_UNION_RESERVATION_FORBIDDEN';$new$),
        (checkpoint_call,
         $old$    ELSIF public.earlybird_plus_1037_union_required(p_request_id) THEN$old$,
         $new$    ELSIF public.earlybird_basic_170053_archives_required(p_request_id) THEN
        IF NOT public.earlybird_basic_170053_archives_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR (p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count) IS DISTINCT FROM
              ('following','apify','d1ba1c4b5d268ab566ca0f9c7487eed939b0061bf527e78149dedcbc82f04b55',358,348)
           OR NOT EXISTS (SELECT FROM public.earlybird_basic_170053_archives_binding(p_request_id) k
               WHERE (k.operation_key,k.input_hash)=(p_provider_operation_key,p_input_hash))
           OR '6b715192aaeab12722edb0c2a3d0683185aa1460b30c8efb51796cc5eecc9e84' IS DISTINCT FROM (
               SELECT encode(sha256(convert_to(string_agg(
                   (e.value->>'username')||chr(9)||((e.value->>'is_private')::boolean)::int::text
                   ||chr(9)||((e.value->>'is_verified')::boolean)::int::text,chr(10)
                   ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
               FROM jsonb_array_elements(p_rows) e(value)
           )
        THEN RAISE EXCEPTION 'PAID_BASIC_170053_ARCHIVE_CHECKPOINT_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_plus_1037_union_required(p_request_id) THEN$new$),
        (freeze_call,
         $old$    IF public.earlybird_plus_1037_union_required(p_request_id) THEN$old$,
         $new$    IF public.earlybird_basic_170053_archives_required(p_request_id) THEN
        IF NOT public.earlybird_basic_170053_archives_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR (v_following.side,v_following.provider,v_following.provider_credential_slot,v_following.provider_run_id,
               v_following.declared_count,v_following.collected_count,v_following.job_claim_token) IS DISTINCT FROM
               ('following','apify','secondary','d1ba1c4b5d268ab566ca0f9c7487eed939b0061bf527e78149dedcbc82f04b55',
                358,348,p_claim_token)
           OR NOT EXISTS (SELECT FROM public.earlybird_basic_170053_archives_binding(p_request_id) k
               WHERE (k.operation_key,k.input_hash)=(v_following.provider_operation_key,v_following.input_hash))
           OR '6b715192aaeab12722edb0c2a3d0683185aa1460b30c8efb51796cc5eecc9e84' IS DISTINCT FROM (
               SELECT encode(sha256(convert_to(string_agg(d.username||chr(9)||d.is_private::int::text
                   ||chr(9)||d.is_verified::int::text,chr(10) ORDER BY d.username COLLATE pg_catalog."C"),'UTF8')),'hex')
               FROM public.analysis_v2_relationship_rows d
               WHERE (d.request_id,d.job_key,d.side)=(p_request_id,p_job_key,'following')
           )
        THEN RAISE EXCEPTION 'PAID_BASIC_170053_ARCHIVE_FREEZE_DRIFT'; END IF;
    ELSIF public.earlybird_plus_1037_union_required(p_request_id) THEN$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
            THEN RAISE EXCEPTION 'PAID_BASIC_170053_ARCHIVE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;
COMMIT;
