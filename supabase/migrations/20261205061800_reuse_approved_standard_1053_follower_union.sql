BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- This approval is valid for one request and one pair of preserved lists.
CREATE FUNCTION public.analysis_v2_standard_1053_union_counts(p_request uuid,p_declared integer,p_collected integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_declared,p_collected)=(694,660)
        AND encode(sha256(convert_to(p_request::text,'UTF8')),'hex')=
            'a49eb5faf6c8d68747cc6386c1d50cb1b65ba7f7090f06ff14827bf64318d7ca',false);
$$;

CREATE FUNCTION public.analysis_v2_standard_1053_union_side(
    p_request uuid,p_side text,p_provider text,p_run text,p_declared integer,p_collected integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_side,p_provider,p_run)=('followers','apify','5722d4d39b9202fb7c48174c1fec6e965356a97ffcdc5925919559d2da6455f9')
        AND public.analysis_v2_standard_1053_union_counts(p_request,p_declared,p_collected),false);
$$;

CREATE FUNCTION public.earlybird_standard_1053_union_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.analysis_v2_standard_1053_union_counts(p_request,694,660)
       AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j
          WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect') AND j.dispatch_generation>=5);
$$;

CREATE FUNCTION public.earlybird_standard_1053_union_approved(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.analysis_v2_standard_1053_union_counts(p_request,694,660)
       AND EXISTS (
           SELECT FROM public.maintenance_jobs m
           JOIN public.maintenance_jobs retry ON (retry.kind,retry.state,retry.target_key_hash)
             =('rearm','succeeded',encode(sha256(convert_to('standard_1053_coderx_router_retry:'||p_request::text,'UTF8')),'hex'))
           JOIN public.maintenance_jobs original ON (original.kind,original.state,original.target_key_hash)
             =('rearm','succeeded',encode(sha256(convert_to('standard_1053_coderx_followers:'||p_request::text,'UTF8')),'hex'))
           WHERE (m.kind,m.state,m.target_key_hash)
             =('rearm','succeeded',encode(sha256(convert_to('standard_1053_approved_follower_union:'||p_request::text,'UTF8')),'hex'))
             AND m.payload->>'archive_operation'='standard_1053_approved_follower_union'
             AND m.payload->>'old_generation'='4'
             AND m.payload->>'old_task_sha256'='235038216e1bdf3d247c889422b64f6c78d96e75ca8f66c7ddf4bec65a64323b'
             AND m.payload->>'router_retry_marker_sha256'=retry.content_hash
             AND retry.payload->>'original_marker_sha256'=original.content_hash
             AND original.content_hash=encode(sha256(convert_to(original.payload::text,'UTF8')),'hex')
             AND retry.content_hash=encode(sha256(convert_to(retry.payload::text,'UTF8')),'hex')
             AND m.payload->'approval'=jsonb_build_object('followers_declared',694,'followers_collected',660,
                 'following_declared',318,'following_collected',315)
             AND m.payload->>'union_identity_sha256'='9b8ee9b6aa52ef1f1bf980b0ba28fe5c19917f9fd2b7dfa2d09e98fcee291955'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
       );
$$;

CREATE FUNCTION public.earlybird_standard_1053_union_binding(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT binding.operation_key,binding.input_hash
    FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
    JOIN public.earlybird_orders paid ON paid.id=scope.order_id
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(paid.target_instagram_id,
        'followers',694,'standard','relationship-paid-standard-1053-follower-union-v1') binding
    WHERE public.analysis_v2_standard_1053_union_counts(p_request,694,660);
$$;

CREATE FUNCTION public.earlybird_standard_1053_union_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_standard_1053_union_required(p_request)
       AND public.earlybird_standard_1053_union_approved(p_request)
       AND public.earlybird_paid_standard_coregent_followers_ready(p_request)
       AND EXISTS (
        SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(scope.order_id,p_request)
        JOIN public.analysis_requests r ON r.id=f.request_id
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
        JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side)=(r.id,j.job_key,'following')
        JOIN public.analysis_v2_target_evidence_manifests target ON (target.request_id,target.job_key)
             =(r.id,'track:target-evidence:collect')
        WHERE (f.status,r.status,r.relationship_coverage_policy)=('analysis_in_progress','processing','allow_missing_10_v1')
          AND f.capacity_acquired_at IS NOT NULL
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(5,'paid',2)
          AND (s.declared_count,s.collected_count,s.result_hash,s.relationship_coverage_policy)=(
              318,315,'3593997124a951bf9089d994883f431aa4da32ba78acc1a61ba6f3a9ccd0df90','allow_missing_10_v1')
          AND public.earlybird_basic_retained_tolerance_membership(p_request,'following')=
              '3ae83d35ca25db524d7ff8b3aba75684caf5aae745be399e376bf9a64f7bb2ff'
          AND target.result_hash='3d4299a2b204ce4bb378e5e0629cf4df5f4ccfa682a940fbd8f9b13376d17fc6'
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e
                      WHERE e.order_id=f.order_id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=f.order_id OR e.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=r.id)
       )
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request)=8
       AND (SELECT encode(sha256(convert_to(string_agg(h.sha,chr(10) ORDER BY h.sha),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                    d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                  FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
                    AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                    AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                    AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) h)
             ='ee9af7607e53de71dff3d199db31e5225f2cd57f45893b4fb96b20d06569b029';
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_standard_1053_union_counts(uuid,integer,integer),
    public.analysis_v2_standard_1053_union_side(uuid,text,text,text,integer,integer),
    public.earlybird_standard_1053_union_required(uuid),public.earlybird_standard_1053_union_approved(uuid),
    public.earlybird_standard_1053_union_binding(uuid),public.earlybird_standard_1053_union_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.analysis_v2_standard_1053_union_counts(uuid,integer,integer),
    public.analysis_v2_standard_1053_union_side(uuid,text,text,text,integer,integer) TO service_role;

ALTER TABLE public.analysis_v2_relationship_sides
    DROP CONSTRAINT analysis_v2_relationship_sides_count_check,
    ADD CONSTRAINT analysis_v2_relationship_sides_count_check CHECK (
        declared_count BETWEEN 0 AND 1200 AND collected_count BETWEEN 0 AND declared_count AND (
            (declared_count=0 AND collected_count=0 AND coverage_bps=10000)
            OR (declared_count>0 AND coverage_bps=(collected_count::integer*10000)/declared_count AND (
                public.analysis_v2_relationship_coverage_met(relationship_coverage_policy,declared_count,collected_count)
                OR (relationship_coverage_policy IS NULL AND (
                    public.analysis_v2_basic_0251_coverage_exception(request_id,side,provider,provider_run_id,declared_count,collected_count)
                    OR public.analysis_v2_basic_1850_coverage_exception(request_id,side,provider,provider_run_id,declared_count,collected_count)
                ))
                OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND
                    public.analysis_v2_standard_1053_union_side(request_id,side,provider,provider_run_id,declared_count,collected_count))
            ))
        )
    ) NOT VALID;

ALTER TABLE public.analysis_v2_result_summaries
    DROP CONSTRAINT analysis_v2_result_summary_coverage_check,
    ADD CONSTRAINT analysis_v2_result_summary_coverage_check CHECK (
        followers_declared BETWEEN 0 AND 1200 AND followers_collected BETWEEN 0 AND followers_declared
        AND following_declared BETWEEN 0 AND 1200 AND following_collected BETWEEN 0 AND following_declared AND (
            public.analysis_v2_relationship_coverage_met(relationship_coverage_policy,followers_declared,followers_collected)
            OR (relationship_coverage_policy IS NULL AND (
                ((plan_id,following_declared,following_collected)=('basic',357,356)
                   AND public.analysis_v2_basic_0251_shortfall_request(request_id,followers_declared,followers_collected))
                OR ((plan_id,following_declared,following_collected)=('basic',343,341)
                   AND public.analysis_v2_basic_1850_shortfall_request(request_id,followers_declared,followers_collected))
            ))
            OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND (plan_id,following_declared,following_collected)=('standard',318,315)
                AND public.analysis_v2_standard_1053_union_counts(request_id,followers_declared,followers_collected))
        )
        AND public.analysis_v2_relationship_coverage_met(relationship_coverage_policy,following_declared,following_collected)
    ) NOT VALID;

DO $migration$
DECLARE
    patch record;
    definition text;
    context_call constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    checkpoint_call constant text:='public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    finalize_call constant text:='public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_standard_1053_coderx_required(uuid)',
         $old$AND j.dispatch_generation>=3$old$,
         $new$AND j.dispatch_generation BETWEEN 3 AND 4$new$),
        (context_call,
         $old$        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_1053_coderx_required(p_request_id)$old$,
         $new$        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_1053_union_required(p_request_id)
            THEN jsonb_build_object('paidStandard1053FollowerUnion',
                CASE WHEN public.earlybird_standard_1053_union_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_1053_coderx_required(p_request_id)$new$),
        (context_call,
         $old$            AND NOT public.earlybird_standard_1053_coderx_required(p_request_id)$old$,
         $new$            AND NOT public.earlybird_standard_1053_coderx_required(p_request_id)
            AND NOT public.earlybird_standard_1053_union_required(p_request_id)$new$),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_1053_coderx_required(p_request_id) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_1053_union_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_STANDARD_1053_UNION_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_1053_coderx_required(p_request_id) THEN$new$),
        (checkpoint_call,
         $old$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)$old$,
         $new$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
           AND NOT public.analysis_v2_standard_1053_union_side(
               p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)$new$),
        (checkpoint_call,
         $old$    ELSIF public.earlybird_standard_0416_coderx_required(p_request_id) AND p_side='followers' THEN$old$,
         $new$    ELSIF public.earlybird_standard_1053_union_required(p_request_id) THEN
        IF NOT public.earlybird_standard_1053_union_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR NOT public.analysis_v2_standard_1053_union_side(
               p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
           OR NOT EXISTS (SELECT FROM public.earlybird_standard_1053_union_binding(p_request_id) key
                     WHERE (key.operation_key,key.input_hash)=(p_provider_operation_key,p_input_hash))
           OR '541c25d243238c94338e073605ff3422fc7793676b2d55923463720494de4467' IS DISTINCT FROM (
               SELECT encode(sha256(convert_to(string_agg(
                   (e.value->>'username')||chr(9)||((e.value->>'is_private')::boolean)::int::text
                   ||chr(9)||((e.value->>'is_verified')::boolean)::int::text,chr(10)
                   ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
               FROM jsonb_array_elements(p_rows) e(value)
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_1053_UNION_CHECKPOINT_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_standard_0416_coderx_required(p_request_id) AND p_side='followers' THEN$new$),
        (freeze_call,
         $old$    IF public.earlybird_standard_1053_coderx_required(p_request_id) THEN$old$,
         $new$    IF public.earlybird_standard_1053_union_required(p_request_id) THEN
        IF NOT public.earlybird_standard_1053_union_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR NOT public.analysis_v2_standard_1053_union_side(p_request_id,v_followers.side,
               v_followers.provider,v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
           OR v_followers.job_claim_token IS DISTINCT FROM p_claim_token
           OR NOT EXISTS (SELECT FROM public.earlybird_standard_1053_union_binding(p_request_id) key
                     WHERE (key.operation_key,key.input_hash)=(v_followers.provider_operation_key,v_followers.input_hash))
           OR public.earlybird_basic_retained_tolerance_membership(p_request_id,'followers')
               IS DISTINCT FROM '723fe0d02efd3d81605f26015efe1bdda7c40f550ac17c3d4f178e406a3b00cc'
        THEN RAISE EXCEPTION 'PAID_STANDARD_1053_UNION_PAIR_NOT_VERIFIED'; END IF;
    ELSIF public.earlybird_standard_1053_coderx_required(p_request_id) THEN$new$),
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$      || CASE WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$old$,
         $new$      || CASE WHEN public.analysis_v2_standard_1053_union_side(p_side.request_id,p_side.side,p_side.provider,
                     p_side.provider_run_id,p_side.declared_count,p_side.collected_count)
                    AND public.earlybird_standard_1053_union_approved(p_side.request_id)
                 THEN '{"paidStandard1053FollowerUnion":true}'::jsonb
                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$new$),
        (finalize_call,
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
            AND NOT coalesce((public.analysis_v2_standard_1053_union_side(p_request_id,v_followers.side,v_followers.provider,
                    v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
                AND (v_following.declared_count,v_following.collected_count,v_following.result_hash)=
                    (318,315,'3593997124a951bf9089d994883f431aa4da32ba78acc1a61ba6f3a9ccd0df90')
                AND v_request.relationship_coverage_policy='allow_missing_10_v1'
                AND public.earlybird_standard_1053_union_approved(p_request_id)),false)$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$ || CASE WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$old$,
         $new$ || CASE WHEN (p_summary.plan_id,p_summary.relationship_coverage_policy,
                     p_summary.following_declared,p_summary.following_collected)=('standard','allow_missing_10_v1',318,315)
                    AND public.analysis_v2_standard_1053_union_counts(
                        p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
                    AND public.earlybird_standard_1053_union_approved(p_summary.request_id)
                 THEN '{"coverageWaiver":"approved_follower_union"}'::jsonb
                 WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                         OR ((published_summary.plan_id,published_summary.relationship_coverage_policy,
                              bundle.following_declared,bundle.following_collected)=('standard','allow_missing_10_v1',318,315)
                            AND public.analysis_v2_standard_1053_union_counts(
                                published_summary.request_id,bundle.followers_declared,bundle.followers_collected)
                            AND public.earlybird_standard_1053_union_approved(published_summary.request_id)))$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_1053_UNION_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
