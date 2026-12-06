BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- This approval is valid for one request and one pair of preserved lists.
CREATE FUNCTION public.analysis_v2_plus_1037_union_counts(p_request uuid,p_declared integer,p_collected integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_declared,p_collected)=(1080,1044)
        AND encode(sha256(convert_to(p_request::text,'UTF8')),'hex')=
            '6b8ee919e0f808497945f968dbefa3ec7b7c9528866c27ab7e4c2adddc9f49f4',false);
$$;

CREATE FUNCTION public.analysis_v2_plus_1037_union_side(
    p_request uuid,p_side text,p_provider text,p_run text,p_declared integer,p_collected integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_side,p_provider,p_run)=('followers','apify','b283a8d2624932a1f0f194fa2d3bf73f515bbb0fbc8c6d029dfd29563328ab57')
        AND public.analysis_v2_plus_1037_union_counts(p_request,p_declared,p_collected),false);
$$;

CREATE FUNCTION public.earlybird_plus_1037_union_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.analysis_v2_plus_1037_union_counts(p_request,1080,1044)
       AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j
          WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect') AND j.dispatch_generation>=3);
$$;

CREATE FUNCTION public.earlybird_plus_1037_union_approved(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.analysis_v2_plus_1037_union_counts(p_request,1080,1044)
       AND EXISTS (
           SELECT FROM public.maintenance_jobs m
           WHERE (m.kind,m.state,m.target_key_hash)
             =('rearm','succeeded',encode(sha256(convert_to('plus_1037_approved_follower_union:'||p_request::text,'UTF8')),'hex'))
             AND m.payload->>'archive_operation'='plus_1037_approved_follower_union'
             AND m.payload->>'old_generation'='2'
             AND m.payload->>'old_task_sha256'='dd8443b9cd8a768a497ca3d3ef5df7a411c520d29a5fd6491f1cb33febb744e9'
             AND m.payload->>'provider_ledger_sha256'='890d05c62cdd2474d90ab81b69946fe76f371d085f4ffc2fc7d2e0d1393f0371'
             AND m.payload->>'failure_receipt_sha256'='5f536e66b25292064eb7cd47e5d5380345dda367f86d2107dd391061ec98739a'
             AND m.payload->>'cleanup_intent_sha256'='71a510ea7091269cf03d9831055f5312e7f879a2a426c1af91d9ca9f34c38a65'
             AND m.payload->'approval'=jsonb_build_object('followers_declared',1080,'followers_collected',1044,
                 'following_declared',340,'following_collected',339)
             AND m.payload->>'source_receipts_sha256'='b283a8d2624932a1f0f194fa2d3bf73f515bbb0fbc8c6d029dfd29563328ab57'
             AND m.payload->>'union_identity_sha256'='c37421afc328915493f3ff6f5df484aa35330a3e98a1a156d514e4c478087a6b'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
       );
$$;

CREATE FUNCTION public.earlybird_plus_1037_union_binding(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT binding.operation_key,binding.input_hash
    FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
    JOIN public.earlybird_orders paid ON paid.id=scope.order_id
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(paid.target_instagram_id,
        'followers',1080,'plus','relationship-paid-plus-1037-follower-union-v1') binding
    WHERE public.analysis_v2_plus_1037_union_counts(p_request,1080,1044);
$$;

CREATE FUNCTION public.earlybird_plus_1037_union_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_plus_1037_union_required(p_request)
       AND public.earlybird_plus_1037_union_approved(p_request)
       AND public.earlybird_paid_standard_coregent_followers_ready(p_request)
       AND EXISTS (
        SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request) scope
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(scope.order_id,p_request)
        JOIN public.analysis_requests r ON r.id=f.request_id
        JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id)=(scope.order_id,r.id)
        JOIN public.analysis_preflights pre ON (pre.id,pre.user_id,pre.consumed_request_id)=(r.preflight_id,r.user_id,r.id)
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
        JOIN public.analysis_v2_relationship_sides s ON (s.request_id,s.job_key,s.side)=(r.id,j.job_key,'following')
        JOIN public.analysis_v2_target_evidence_manifests target ON (target.request_id,target.job_key)
             =(r.id,'track:target-evidence:collect')
        WHERE (f.status,r.status,r.relationship_coverage_policy)=('analysis_in_progress','processing','allow_missing_10_v1')
          AND f.capacity_acquired_at IS NOT NULL
          AND (paid.exclusion_decision,r.exclusion_decision_snapshot,pre.exclusion_decision)=('skip','skip','skip')
          AND paid.excluded_instagram_id IS NULL AND r.excluded_instagram_id IS NULL
          AND pre.excluded_instagram_id IS NULL AND target.excluded_username IS NULL
          AND target.frozen_at IS NOT NULL
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(3,'paid',2)
          AND (s.declared_count,s.collected_count,s.result_hash,s.relationship_coverage_policy)=(
              340,339,'1df9c78f9a189790855eb66c43bbb94db04f91e670d3cb9459bb879b141ea4c5','allow_missing_10_v1')
          AND public.earlybird_basic_retained_tolerance_membership(p_request,'following')=
              '200a2899699ca88569b4c5efbbc27a4d18f6ebb92a3a10e032af9c31cab1306e'
          AND target.result_hash='5ffcb0951e90db223782b6f2dcca7e5b000fbb58567c7a89ec37d38796f2cf3c'
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e
                      WHERE e.order_id=f.order_id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=f.order_id OR e.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=r.id)
       )
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request)=7
       AND (SELECT encode(sha256(convert_to(string_agg(h.sha,chr(10) ORDER BY h.sha),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                    d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                  FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
                    AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                    AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                    AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) h)
             ='890d05c62cdd2474d90ab81b69946fe76f371d085f4ffc2fc7d2e0d1393f0371';
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_plus_1037_union_counts(uuid,integer,integer),
    public.analysis_v2_plus_1037_union_side(uuid,text,text,text,integer,integer),
    public.earlybird_plus_1037_union_required(uuid),public.earlybird_plus_1037_union_approved(uuid),
    public.earlybird_plus_1037_union_binding(uuid),public.earlybird_plus_1037_union_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.analysis_v2_plus_1037_union_counts(uuid,integer,integer),
    public.analysis_v2_plus_1037_union_side(uuid,text,text,text,integer,integer) TO service_role;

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
                    (public.analysis_v2_standard_1053_union_side(request_id,side,provider,provider_run_id,declared_count,collected_count)
                        OR public.analysis_v2_plus_1037_union_side(request_id,side,provider,provider_run_id,declared_count,collected_count)))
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
            OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND (plan_id,following_declared,following_collected)=('plus',340,339)
                AND public.analysis_v2_plus_1037_union_counts(request_id,followers_declared,followers_collected))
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
        (context_call,
         $old$        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_1053_union_required(p_request_id)$old$,
         $new$        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_plus_1037_union_required(p_request_id)
            THEN jsonb_build_object('paidPlus1037FollowerUnion',
                CASE WHEN public.earlybird_plus_1037_union_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_1053_union_required(p_request_id)$new$),
        (context_call,
         $old$            AND NOT public.earlybird_standard_1053_union_required(p_request_id)$old$,
         $new$            AND NOT public.earlybird_standard_1053_union_required(p_request_id)
            AND NOT public.earlybird_plus_1037_union_required(p_request_id)$new$),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_1053_union_required(p_request_id) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_plus_1037_union_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_PLUS_1037_UNION_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_1053_union_required(p_request_id) THEN$new$),
        ('public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$AND public.earlybird_basic_1332_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1332_ARCHIVE_RESERVATION_FORBIDDEN';$old$,
         $new$AND public.earlybird_plus_1037_union_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_PLUS_1037_UNION_RESERVATION_FORBIDDEN';
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_1332_coregent_archive_required(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1332_ARCHIVE_RESERVATION_FORBIDDEN';$new$),
        (checkpoint_call,
         $old$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
           AND NOT public.analysis_v2_standard_1053_union_side(
               p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)$old$,
         $new$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
           AND NOT public.analysis_v2_standard_1053_union_side(
               p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
           AND NOT public.analysis_v2_plus_1037_union_side(
               p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)$new$),
        (checkpoint_call,
         $old$    ELSIF public.earlybird_standard_1053_union_required(p_request_id) THEN$old$,
         $new$    ELSIF public.earlybird_plus_1037_union_required(p_request_id) THEN
        IF NOT public.earlybird_plus_1037_union_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR NOT public.analysis_v2_plus_1037_union_side(
               p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
           OR NOT EXISTS (SELECT FROM public.earlybird_plus_1037_union_binding(p_request_id) key
                     WHERE (key.operation_key,key.input_hash)=(p_provider_operation_key,p_input_hash))
           OR 'c99b7c3c2415a2ca19386ab43784f8c552982cea2bbfe3a0ccb831e005732f92' IS DISTINCT FROM (
               SELECT encode(sha256(convert_to(string_agg(
                   (e.value->>'username')||chr(9)||((e.value->>'is_private')::boolean)::int::text
                   ||chr(9)||((e.value->>'is_verified')::boolean)::int::text,chr(10)
                   ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
               FROM jsonb_array_elements(p_rows) e(value)
           )
        THEN RAISE EXCEPTION 'PAID_PLUS_1037_UNION_CHECKPOINT_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_standard_1053_union_required(p_request_id) THEN$new$),
        (freeze_call,
         $old$    IF public.earlybird_standard_1053_union_required(p_request_id) THEN$old$,
         $new$    IF public.earlybird_plus_1037_union_required(p_request_id) THEN
        IF NOT public.earlybird_plus_1037_union_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR NOT public.analysis_v2_plus_1037_union_side(p_request_id,v_followers.side,
               v_followers.provider,v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
           OR v_followers.job_claim_token IS DISTINCT FROM p_claim_token
           OR NOT EXISTS (SELECT FROM public.earlybird_plus_1037_union_binding(p_request_id) key
                     WHERE (key.operation_key,key.input_hash)=(v_followers.provider_operation_key,v_followers.input_hash))
           OR public.earlybird_basic_retained_tolerance_membership(p_request_id,'followers')
               IS DISTINCT FROM '22724cf8da0b01b1fed05b6a57084ce32fa432f08b98871fda07d67909a223b9'
        THEN RAISE EXCEPTION 'PAID_PLUS_1037_UNION_PAIR_NOT_VERIFIED'; END IF;
    ELSIF public.earlybird_standard_1053_union_required(p_request_id) THEN$new$),
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$      || CASE WHEN public.analysis_v2_standard_1053_union_side(p_side.request_id,p_side.side,p_side.provider,$old$,
         $new$      || CASE WHEN public.analysis_v2_plus_1037_union_side(p_side.request_id,p_side.side,p_side.provider,
                     p_side.provider_run_id,p_side.declared_count,p_side.collected_count)
                    AND public.earlybird_plus_1037_union_approved(p_side.request_id)
                 THEN '{"paidPlus1037FollowerUnion":true}'::jsonb
                 WHEN public.analysis_v2_standard_1053_union_side(p_side.request_id,p_side.side,p_side.provider,$new$),
        (finalize_call,
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
            AND NOT coalesce((public.analysis_v2_standard_1053_union_side(p_request_id,v_followers.side,v_followers.provider,
                    v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
                AND (v_following.declared_count,v_following.collected_count,v_following.result_hash)=
                    (318,315,'3593997124a951bf9089d994883f431aa4da32ba78acc1a61ba6f3a9ccd0df90')
                AND v_request.relationship_coverage_policy='allow_missing_10_v1'
                AND public.earlybird_standard_1053_union_approved(p_request_id)),false)$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
            AND NOT coalesce((public.analysis_v2_standard_1053_union_side(p_request_id,v_followers.side,v_followers.provider,
                    v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
                AND (v_following.declared_count,v_following.collected_count,v_following.result_hash)=
                    (318,315,'3593997124a951bf9089d994883f431aa4da32ba78acc1a61ba6f3a9ccd0df90')
                AND v_request.relationship_coverage_policy='allow_missing_10_v1'
                AND public.earlybird_standard_1053_union_approved(p_request_id)),false)
            AND NOT coalesce((public.analysis_v2_plus_1037_union_side(p_request_id,v_followers.side,v_followers.provider,
                    v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
                AND (v_following.declared_count,v_following.collected_count,v_following.result_hash)=
                    (340,339,'1df9c78f9a189790855eb66c43bbb94db04f91e670d3cb9459bb879b141ea4c5')
                AND v_request.relationship_coverage_policy='allow_missing_10_v1'
                AND public.earlybird_plus_1037_union_approved(p_request_id)),false)$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$ || CASE WHEN (p_summary.plan_id,p_summary.relationship_coverage_policy,
                     p_summary.following_declared,p_summary.following_collected)=('standard','allow_missing_10_v1',318,315)$old$,
         $new$ || CASE WHEN (p_summary.plan_id,p_summary.relationship_coverage_policy,
                     p_summary.following_declared,p_summary.following_collected)=('plus','allow_missing_10_v1',340,339)
                    AND public.analysis_v2_plus_1037_union_counts(
                        p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
                    AND public.earlybird_plus_1037_union_approved(p_summary.request_id)
                 THEN '{"coverageWaiver":"approved_follower_union"}'::jsonb
                 WHEN (p_summary.plan_id,p_summary.relationship_coverage_policy,
                     p_summary.following_declared,p_summary.following_collected)=('standard','allow_missing_10_v1',318,315)$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                         OR ((published_summary.plan_id,published_summary.relationship_coverage_policy,
                              bundle.following_declared,bundle.following_collected)=('standard','allow_missing_10_v1',318,315)
                            AND public.analysis_v2_standard_1053_union_counts(
                                published_summary.request_id,bundle.followers_declared,bundle.followers_collected)
                            AND public.earlybird_standard_1053_union_approved(published_summary.request_id)))$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                         OR ((published_summary.plan_id,published_summary.relationship_coverage_policy,
                              bundle.following_declared,bundle.following_collected)=('standard','allow_missing_10_v1',318,315)
                            AND public.analysis_v2_standard_1053_union_counts(
                                published_summary.request_id,bundle.followers_declared,bundle.followers_collected)
                            AND public.earlybird_standard_1053_union_approved(published_summary.request_id))
                         OR ((published_summary.plan_id,published_summary.relationship_coverage_policy,
                              bundle.following_declared,bundle.following_collected)=('plus','allow_missing_10_v1',340,339)
                            AND public.analysis_v2_plus_1037_union_counts(
                                published_summary.request_id,bundle.followers_declared,bundle.followers_collected)
                            AND public.earlybird_plus_1037_union_approved(published_summary.request_id)))$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_PLUS_1037_UNION_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
