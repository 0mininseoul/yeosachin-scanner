BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Only the two orders already enrolled in the earlier relationship repair
-- may advance to generation 4 with the archive-only recovery.
CREATE FUNCTION public.earlybird_basic_retained_tolerance_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_basic_nologin_repair_scope(p_request) IN (137,50)
       AND EXISTS (
           SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
             AND j.dispatch_generation>=4
       );
$$;

CREATE FUNCTION public.earlybird_basic_retained_tolerance_membership(p_request uuid,p_side text)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT encode(sha256(convert_to(
        string_agg(item.username,chr(10) ORDER BY item.username COLLATE pg_catalog."C"),'UTF8')),'hex')
    FROM public.analysis_v2_relationship_rows item
    WHERE (item.request_id,item.job_key,item.side)=(p_request,'track:relationships:collect',p_side);
$$;

CREATE FUNCTION public.earlybird_basic_retained_tolerance_current_followers(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) b
        JOIN public.analysis_v2_relationship_sides s
          ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash)
             =(p_request,'track:relationships:collect',b.side,b.operation_key,b.input_hash)
        JOIN public.analysis_v2_provider_runs d
          ON (d.request_id,d.job_key,d.operation_key,d.input_hash,d.run_id)
             =(s.request_id,s.job_key,s.provider_operation_key,s.input_hash,s.provider_run_id)
        WHERE b.side='followers'
          AND (s.declared_count,s.collected_count,s.coverage_bps,s.provider,s.provider_credential_slot,s.source_status)
              =(137,136,9927,'apify','secondary','collected')
          AND s.completed_at IS NOT NULL AND s.primary_provider_run_id IS NULL
          AND (d.status,d.actor_id,d.logical_provider,d.credential_slot,d.max_charge_usd,d.actual_usage_usd)
              =('succeeded','apify/instagram-followers-following-scraper','apify','secondary',0.274,0.1904)
          AND d.run_started_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL AND d.terminalized_at IS NOT NULL
          AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')
              ='400c3a05e9a06eb255244a140895990c09ff99a2b4be06141e64034c1a86472b'
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows item
               WHERE (item.request_id,item.job_key,item.side)=(s.request_id,s.job_key,s.side))=136
          AND public.earlybird_basic_retained_tolerance_membership(p_request,'followers')
              ='e0e78ae045d6734be2949c8855b11e821e0bf1285ef773cdcaba7f474bed3326'
    );
$$;

CREATE FUNCTION public.earlybird_basic_retained_tolerance_bindings(p_request uuid)
RETURNS TABLE(side text,declared integer,collected integer,receipt text,membership text,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT source.side,source.declared,source.collected,source.receipt,source.membership,destination.operation_key,destination.input_hash
    FROM public.earlybird_orders o
    JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
    JOIN public.analysis_requests old ON (old.id,old.user_id)=(scope.source_request_id,o.user_id)
    CROSS JOIN (VALUES
        (137,'following',159,153,'90d7062a0fa3566706cc3f8142f6110fd423485cf23909fa16866563133db853',
          'c872cd2a263692b4707c359271086c5bb21ff96f8e923af3d7c68ff01c385acc',0.13515,0.09945),
        (50,'followers',50,48,'0caa13a21fe09de95823a9f6ac069b1ed4832aac8be514d0ab1368312b3f7a07',
          '271ae8348ee7502ae99ce29ac32fd39d18d1e60c3057a100d7aa459fdd386a33',0.0425,0.0312),
        (50,'following',50,47,'3cca1cc533058374fe36957bd4d7a35c9caebc1eda59cef2dbfdda0a648d6af0',
          'a7c59ac954ca945a599d405647e349624d8c57529364f9f06917327473d2baf4',0.0425,0.03055)
    ) source(family,side,declared,collected,receipt,membership,cap,actual)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,source.side,source.declared,'basic',NULL) origin
    JOIN public.analysis_v2_provider_runs d
      ON (d.request_id,d.job_key,d.operation_key,d.input_hash)
         =(old.id,'track:relationships:collect',origin.operation_key,origin.input_hash)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,source.side,source.declared,'basic','relationship-paid-retained-tolerance-v1') destination
    WHERE o.result_request_id=p_request
      AND public.earlybird_basic_nologin_repair_scope(p_request)=source.family
      AND old.idempotency_key='earlybird:'||o.id::text
      AND (d.status,d.logical_provider,d.actor_id,d.credential_slot,d.max_charge_usd,d.actual_usage_usd)
          =('succeeded','apify','scraping_solutions/instagram-scraper-followers-following-no-cookies','secondary',source.cap,source.actual)
      AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL
      AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')=source.receipt;
$$;

CREATE FUNCTION public.earlybird_basic_retained_tolerance_authorized(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
        JOIN public.maintenance_jobs marker ON (marker.kind,marker.state,marker.target_key_hash)=
            ('rearm','succeeded',encode(sha256(convert_to('paid_basic_retained_tolerance_repair:'||p_request::text,'UTF8')),'hex'))
        CROSS JOIN LATERAL (SELECT public.earlybird_basic_nologin_repair_scope(p_request) AS family) family
        WHERE o.result_request_id=p_request
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(4,'paid',2)
          AND marker.payload->>'archive_operation'='paid_basic_retained_tolerance_repair'
          AND marker.payload->>'old_generation'='3'
          AND marker.payload->>'old_task_sha256'=CASE family.family
            WHEN 137 THEN '83ec37861794aae43251fa505b7c31be04074a96e7e541945627d2856dbd21b5'
            WHEN 50 THEN '457161ede09ff74fe2194dc26dac21fe3ca7ad580474ead0bbbd0256d40ae1be' END
          AND marker.content_hash=encode(sha256(convert_to(marker.payload::text,'UTF8')),'hex')
          AND CASE family.family
              WHEN 137 THEN public.earlybird_basic_1952_coregent_state(p_request,scope.source_request_id)
              WHEN 50 THEN public.earlybird_basic_2306_coregent_state(p_request,scope.source_request_id) END='ready'
          AND public.earlybird_basic_nologin_repair_history(p_request)
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d
               WHERE d.request_id=p_request)=5
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs d
               WHERE (d.request_id,d.job_key,d.status)=(p_request,j.job_key,'succeeded')
                 AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                 AND d.actual_usage_usd IS NOT NULL AND d.usage_reconciled_at IS NOT NULL)=5
          AND (SELECT count(*) FROM public.earlybird_basic_retained_tolerance_bindings(p_request))
              =CASE family.family WHEN 137 THEN 1 WHEN 50 THEN 2 END
          AND (family.family=50 OR public.earlybird_basic_retained_tolerance_current_followers(p_request))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events event
                          WHERE event.payment_id=o.payment_id
                            AND (event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw,0)>0
                                 OR event.event_type IN ('payment.refunded','payment.cancel_requested')))
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=o.id
                      AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id OR e.request_id=p_request)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=p_request)
    );
$$;

CREATE FUNCTION public.earlybird_basic_retained_tolerance_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_basic_retained_tolerance_authorized(p_request)
       AND EXISTS (SELECT FROM public.analysis_requests r WHERE r.id=p_request
                   AND r.relationship_coverage_policy='allow_missing_10_v1');
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_retained_tolerance_required(uuid),
    public.earlybird_basic_retained_tolerance_current_followers(uuid),
    public.earlybird_basic_retained_tolerance_membership(uuid,text),
    public.earlybird_basic_retained_tolerance_bindings(uuid),
    public.earlybird_basic_retained_tolerance_authorized(uuid),
    public.earlybird_basic_retained_tolerance_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
    ctx constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    adoption constant text := 'public.resolve_earlybird_vertex_incident_provider(uuid,uuid,text,uuid,text,text,text,text,text,numeric)';
    checkpoint constant text := 'public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text := 'public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.pin_original_paid_relationship_coverage_policy()',
         $old$            RAISE EXCEPTION 'ANALYSIS_V2_RELATIONSHIP_COVERAGE_POLICY_IMMUTABLE';$old$,
         $new$            IF OLD.relationship_coverage_policy IS NULL
               AND NEW.relationship_coverage_policy='allow_missing_10_v1'
               AND public.earlybird_basic_retained_tolerance_authorized(OLD.id) THEN
                IF public.earlybird_basic_nologin_repair_scope(OLD.id)=137 THEN
                    UPDATE public.analysis_v2_relationship_sides s
                    SET relationship_coverage_policy=NEW.relationship_coverage_policy
                    WHERE (s.request_id,s.job_key,s.side)=(OLD.id,'track:relationships:collect','followers')
                      AND s.relationship_coverage_policy IS NULL
                      AND (s.declared_count,s.collected_count)=(137,136);
                    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_FOLLOWERS_DRIFT'; END IF;
                END IF;
                RETURN NEW;
            END IF;
            RAISE EXCEPTION 'ANALYSIS_V2_RELATIONSHIP_COVERAGE_POLICY_IMMUTABLE';$new$),
        (ctx,
         $old$        || CASE WHEN public.paid_coupon_profile_replay_source$old$,
         $new$        || CASE WHEN p_job_key='track:relationships:collect'
             AND public.earlybird_basic_retained_tolerance_ready(p_request_id)
             THEN '{"paidBasicRetainedToleranceRepair":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN public.paid_coupon_profile_replay_source$new$),
        (reserve,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL$old$,
         $new$    IF p_job_key='track:relationships:collect'
       AND public.earlybird_basic_retained_tolerance_required(p_request_id)
    THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_NEW_RUN_FORBIDDEN'; END IF;

    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL$new$),
        (adoption,
         $old$    -- Target-profile operation hashes include the request-specific job input.$old$,
         $new$    IF p_job_key='track:relationships:collect'
       AND public.earlybird_basic_retained_tolerance_required(p_request_id)
    THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_NEW_RUN_FORBIDDEN'; END IF;

    -- Target-profile operation hashes include the request-specific job input.$new$),
        (checkpoint,
         $old$    IF public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF public.earlybird_basic_retained_tolerance_required(p_request_id) THEN
        IF NOT public.earlybird_basic_retained_tolerance_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR p_provider IS DISTINCT FROM 'apify' OR NOT EXISTS (
               SELECT FROM public.earlybird_basic_retained_tolerance_bindings(p_request_id) source
               WHERE (source.side,source.declared,source.collected,source.receipt,source.operation_key,source.input_hash)
                     =(p_side,p_declared_count,v_collected_count,p_provider_run_id,p_provider_operation_key,p_input_hash)
                 AND source.membership=(
                     SELECT encode(sha256(convert_to(string_agg(evidence.value->>'username',chr(10)
                         ORDER BY (evidence.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                     FROM jsonb_array_elements(p_rows) evidence(value))
           )
        THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_ARCHIVE_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_basic_retained_relationship_order(p_request_id) IS NOT NULL THEN$new$),
        (freeze_call,
         $old$    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND ($old$,
         $new$    IF public.earlybird_basic_retained_tolerance_required(p_request_id) THEN
        IF NOT public.earlybird_basic_retained_tolerance_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR EXISTS (
               SELECT FROM public.earlybird_basic_retained_tolerance_bindings(p_request_id) source
               WHERE NOT EXISTS (
                   SELECT FROM public.analysis_v2_relationship_sides s
                   WHERE (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.job_claim_token)
                         =(p_request_id,p_job_key,source.side,source.operation_key,source.input_hash,p_claim_token)
                     AND (s.declared_count,s.collected_count,s.provider,s.provider_credential_slot,s.provider_run_id,s.source_status)
                         =(source.declared,source.collected,'apify','secondary',source.receipt,'collected')
                     AND s.completed_at IS NOT NULL
                     AND public.earlybird_basic_retained_tolerance_membership(p_request_id,source.side)=source.membership
               )
           ) THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_FREEZE_DRIFT'; END IF;
    ELSIF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND ($new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
