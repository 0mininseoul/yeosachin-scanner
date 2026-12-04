BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_standard_0416_coderx_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_standard_0416_coregent_scope(p_request) IS NOT NULL
       AND EXISTS (
           SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
             AND j.dispatch_generation>=3
       );
$$;

CREATE FUNCTION public.earlybird_standard_0416_coderx_bindings(p_request uuid)
RETURNS TABLE(side text,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT spec.side,key.operation_key,key.input_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',428,'relationship-paid-standard-0416-retained-followers-v1'),
        ('following',357,'relationship-paid-standard-0416-coderx-following-v1')
    ) spec(side,declared,variant)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,spec.side,spec.declared,'standard',spec.variant) key
    WHERE o.id=public.earlybird_standard_0416_coregent_scope(p_request);
$$;

CREATE FUNCTION public.earlybird_standard_0416_coderx_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT public.earlybird_standard_0416_coregent_ready(p_request)
       AND EXISTS (
           SELECT FROM public.earlybird_fulfillments f
           JOIN public.analysis_requests r ON (r.id,r.status)=(f.request_id,'processing')
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:relationships:collect')
           JOIN public.maintenance_jobs m ON (m.kind,m.state,m.target_key_hash)=
               ('rearm','succeeded',encode(sha256(convert_to('standard_0416_coderx_following:'||r.id::text,'UTF8')),'hex'))
           WHERE (f.order_id,r.id,f.status)=(public.earlybird_standard_0416_coregent_scope(p_request),p_request,'analysis_in_progress')
             AND f.capacity_acquired_at IS NOT NULL AND r.relationship_coverage_policy IS NULL
             AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(3,'paid',2)
             AND m.payload->>'archive_operation'='standard_0416_coderx_following'
             AND m.payload->>'old_generation'='2'
             AND m.payload->>'old_task_sha256'='ad4bd3d250b9315152577f6b73c657216127aac85365dcce18cd1d4fcab6b3c1'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
             AND EXISTS (SELECT FROM public.paid_result_email_recipients e
                         WHERE e.order_id=f.order_id AND e.expires_at>statement_timestamp())
             AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=f.order_id)
             AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=r.id)
       )
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
            AND d.actor_id<>'coderx/instagram-followers-following-scraper-no-cookies-login')=9
       AND (SELECT encode(sha256(convert_to(string_agg(h.sha,chr(10) ORDER BY h.sha),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(jsonb_build_array(d.operation_key,d.input_hash,d.actor_id,
                    d.logical_provider,d.credential_slot,d.run_id,d.max_charge_usd,d.actual_usage_usd)::text,'UTF8')),'hex') sha
                  FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
                    AND (d.status,d.logical_provider,d.credential_slot)=('succeeded','apify','secondary')
                    AND d.actor_id<>'coderx/instagram-followers-following-scraper-no-cookies-login'
                    AND d.run_id IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
                    AND d.usage_reconciled_at IS NOT NULL AND d.actual_usage_usd IS NOT NULL) h)
             ='364b76cb40af0ed66f89b2ad96e5da7021b35758987a23c514d437262cbe5ed9'
       AND NOT EXISTS (
           SELECT FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
             AND d.actor_id='coderx/instagram-followers-following-scraper-no-cookies-login'
             AND NOT EXISTS (
                 SELECT FROM public.earlybird_standard_0416_coderx_bindings(p_request) key WHERE key.side='following'
                   AND (d.job_key,d.operation_key,d.input_hash,d.logical_provider,d.credential_slot,d.max_charge_usd)
                       =('track:relationships:collect',key.operation_key,key.input_hash,'apify','secondary',0.46610)
             )
       );
$$;

CREATE FUNCTION public.earlybird_standard_0416_retained_followers_proven(p_request uuid,p_claim uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_0416_coderx_bindings(p_request) key
        JOIN public.analysis_v2_relationship_sides s
          ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.job_claim_token)
           =(p_request,'track:relationships:collect',key.side,key.operation_key,key.input_hash,p_claim)
        WHERE key.side='followers'
          AND (s.declared_count,s.collected_count,s.source_status,s.provider,s.provider_credential_slot,s.provider_run_id)
            =(428,426,'collected','apify','secondary','d5132c9ac01bb28e1d680f100557614459dfbaf97ecd2d021b79d69fd73fe186')
          AND s.completed_at IS NOT NULL AND s.relationship_coverage_policy IS NULL
          AND 'e4bead4f8b9838f721b6fae0054d47e2cc1fb996ed9c858fe5b29e9839d9858f' = (
              SELECT encode(sha256(convert_to(string_agg(e.username,chr(10)
                  ORDER BY e.username COLLATE pg_catalog."C"),'UTF8')),'hex')
              FROM public.analysis_v2_relationship_rows e
              WHERE (e.request_id,e.job_key,e.side)=(p_request,s.job_key,s.side)
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_0416_coderx_required(uuid),
    public.earlybird_standard_0416_coderx_bindings(uuid),public.earlybird_standard_0416_coderx_ready(uuid),
    public.earlybird_standard_0416_retained_followers_proven(uuid,uuid)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
    coregent_ready constant text := 'public.earlybird_standard_0416_coregent_ready(uuid)';
    context_call constant text := 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    checkpoint_call constant text := 'public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text := 'public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (coregent_ready,
         $old$AND d.actor_id<>'coregent/instagram-followers-following-scraper'$old$,
         $new$AND (d.actor_id<>'coregent/instagram-followers-following-scraper'
                  AND (NOT public.earlybird_standard_0416_coderx_required(p_request)
                    OR d.actor_id<>'coderx/instagram-followers-following-scraper-no-cookies-login'))$new$,2),
        (context_call,
         $old$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL$old$,
         $new$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_coderx_required(p_request_id)
            THEN jsonb_build_object('paidStandard0416CoderXFollowing',
                CASE WHEN public.earlybird_standard_0416_coderx_ready(p_request_id)
                    THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL
            AND NOT public.earlybird_standard_0416_coderx_required(p_request_id)$new$,1),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_coderx_required(p_request_id) THEN
        IF p_job_key IS DISTINCT FROM 'track:relationships:collect'
           OR NOT public.earlybird_standard_0416_coderx_ready(p_request_id)
           OR NOT public.earlybird_standard_0416_retained_followers_proven(p_request_id,p_claim_token)
           OR (p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd) IS DISTINCT FROM
               ('apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.46610)
           OR NOT EXISTS (
               SELECT FROM public.earlybird_standard_0416_coderx_bindings(p_request_id) key
               JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)
                   =(p_request_id,p_job_key,p_claim_token)
               WHERE key.side='following' AND (key.operation_key,key.input_hash)=(p_operation_key,p_input_hash)
                 AND (job.status,job.claim_workload_role,job.claim_contract_version,job.dispatch_generation)
                     =('processing','paid',2,3) AND job.lease_expires_at>clock_timestamp()
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_CODERX_RESERVATION_FORBIDDEN'; END IF;
    ELSIF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL THEN$new$,1),
        (checkpoint_call,
         $old$    IF public.earlybird_basic_retained_tolerance_required(p_request_id) THEN$old$,
         $new$    IF public.earlybird_standard_0416_coderx_required(p_request_id) AND p_side='followers' THEN
        IF NOT public.earlybird_standard_0416_coderx_ready(p_request_id)
           OR (v_job.claim_workload_role,v_job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2)
           OR (p_declared_count,v_collected_count,p_provider,p_provider_run_id) IS DISTINCT FROM
                (428,426,'apify','d5132c9ac01bb28e1d680f100557614459dfbaf97ecd2d021b79d69fd73fe186')
           OR NOT EXISTS (SELECT FROM public.earlybird_standard_0416_coderx_bindings(p_request_id) key
                          WHERE (key.side,key.operation_key,key.input_hash)=(p_side,p_provider_operation_key,p_input_hash))
           OR 'e4bead4f8b9838f721b6fae0054d47e2cc1fb996ed9c858fe5b29e9839d9858f' IS DISTINCT FROM (
               SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                    ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
               FROM jsonb_array_elements(p_rows) e(value)
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_RETAINED_FOLLOWERS_DRIFT'; END IF;
        v_provider_credential_slot := 'secondary';
    ELSIF public.earlybird_basic_retained_tolerance_required(p_request_id) THEN$new$,1),
        (freeze_call,
         $old$    IF public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL AND ($old$,
         $new$    IF public.earlybird_standard_0416_coderx_required(p_request_id) THEN
        IF NOT public.earlybird_standard_0416_coderx_ready(p_request_id)
           OR NOT public.earlybird_standard_0416_retained_followers_proven(p_request_id,p_claim_token)
           OR NOT EXISTS (
               SELECT FROM public.earlybird_standard_0416_coderx_bindings(p_request_id) key
               JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.input_hash,d.run_id)
                   =(p_request_id,p_job_key,key.operation_key,key.input_hash,v_following.provider_run_id)
               WHERE key.side='following'
                 AND (v_following.provider_operation_key,v_following.input_hash,v_following.job_claim_token)
                      =(key.operation_key,key.input_hash,p_claim_token)
                 AND (v_following.declared_count,v_following.source_status,v_following.provider,v_following.provider_credential_slot)
                      =(357,'collected','apify','secondary')
                 AND v_following.collected_count BETWEEN 354 AND 357 AND v_following.completed_at IS NOT NULL
                 AND (d.status,d.logical_provider,d.actor_id,d.credential_slot,d.max_charge_usd)
                     =('succeeded','apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.46610)
                 AND d.actual_usage_usd BETWEEN 0 AND d.max_charge_usd AND d.usage_reconciled_at IS NOT NULL
                 AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_0416_CODERX_PAIR_NOT_VERIFIED'; END IF;
    ELSIF public.earlybird_standard_0416_coregent_scope(p_request_id) IS NOT NULL AND ($new$,1)
    ) AS patches(signature,original,replacement,expected_count) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original)) <> patch.expected_count + 1 THEN
            RAISE EXCEPTION 'PAID_STANDARD_0416_CODERX_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
