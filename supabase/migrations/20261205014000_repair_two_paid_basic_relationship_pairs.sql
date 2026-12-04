BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_nologin_repair_scope(p_request uuid)
RETURNS integer LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN (o.target_followers_count,o.target_following_count)=(140,159) THEN 137 ELSE 50 END
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(o.result_request_id,o.user_id)
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,r.id)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
      AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('basic',3900,3900)
      AND ((o.paid_at>=timestamptz '2026-12-02 19:52:01+09' AND o.paid_at<timestamptz '2026-12-02 19:52:02+09'
              AND (o.target_followers_count,o.target_following_count)=(140,159))
        OR (o.paid_at>=timestamptz '2026-12-02 23:06:03+09' AND o.paid_at<timestamptz '2026-12-02 23:06:04+09'
              AND (o.target_followers_count,o.target_following_count)=(50,50)));
$$;

CREATE FUNCTION public.earlybird_basic_nologin_repair_generation(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_nologin_repair_scope(p_request) IS NOT NULL AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect') AND j.dispatch_generation>=2);
$$;

CREATE FUNCTION public.earlybird_basic_nologin_repair_actor(p_request uuid,p_side text)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN p_side='following' THEN 'nologin/instagram-followers-scraper'
        WHEN public.earlybird_basic_nologin_repair_scope(p_request)=137 THEN 'apify/instagram-followers-following-scraper'
        ELSE 'coregent/instagram-followers-following-scraper' END;
$$;

CREATE FUNCTION public.earlybird_basic_nologin_repair_old_task(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE public.earlybird_basic_nologin_repair_scope(p_request)
        WHEN 137 THEN '3a5729faba799e8ca1d9978a7a129d7da66a43e7e841e3c64fd8cbfc17a9768a'
        WHEN 50 THEN 'ed9f756898c7abb7a21e5b1d3748cbe40994a8d48bcca232756394efa3c562be' END;
$$;

CREATE FUNCTION public.earlybird_basic_nologin_repair_history(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH historical AS MATERIALIZED (
        SELECT d.operation_key,d.input_hash
        FROM public.earlybird_orders o
        JOIN public.analysis_v2_provider_runs d
          ON (d.request_id,d.job_key)=(o.result_request_id,'track:relationships:collect')
        CROSS JOIN (VALUES
            (137,'followers',137,'relationship-coregent-followers-v1','coregent/instagram-followers-following-scraper',
                0.27125,0.132,'21a0b1388f625cf08c06ae952d2e4793538c36244482b91b4ea87c655729d2e1'),
            (137,'following',159,'relationship-coregent-following-v1','coregent/instagram-followers-following-scraper',
                0.29875,0.108,'6da653f971ff5a0b38df30b50bf387a27ba30a843cd68ce86d4a307db27ec8c1'),
            (50,'followers',50,'relationship-official-followers-recovery-v1','apify/instagram-followers-following-scraper',
                0.10000,0.063,'bfa0f70fd7e8a6765b447717ba1005be7b867c694f55c5a43f4f7762924036eb'),
            (50,'following',50,'relationship-coregent-following-v1','coregent/instagram-followers-following-scraper',
                0.16250,0.047,'9da2b2269b09db143ab4a3fc788412fb098fc08929f5655467b27e4750781e14')
        ) AS old(family,side,declared,variant,actor,cap,actual,run_sha)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            o.target_instagram_id,old.side,old.declared,'basic',old.variant) binding
        WHERE o.result_request_id=p_request AND old.family=public.earlybird_basic_nologin_repair_scope(p_request)
          AND (d.operation_key,d.input_hash,d.actor_id,d.max_charge_usd,d.actual_usage_usd)
              =(binding.operation_key,binding.input_hash,old.actor,old.cap,old.actual)
          AND (d.logical_provider,d.credential_slot,d.status)=('apify','secondary','succeeded')
          AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL
          AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')=old.run_sha
    )
    SELECT (SELECT count(*) FROM historical)=2 AND NOT EXISTS (
        SELECT FROM public.analysis_v2_provider_runs d WHERE d.request_id=p_request
          AND NOT EXISTS (SELECT FROM historical h WHERE (d.operation_key,d.input_hash)=(h.operation_key,h.input_hash)
              AND d.job_key='track:relationships:collect')
          AND NOT EXISTS (
              SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) b
              WHERE public.earlybird_basic_nologin_repair_generation(p_request)
                AND (d.job_key,d.operation_key,d.input_hash,d.actor_id,d.max_charge_usd,d.logical_provider,d.credential_slot)
                    =('track:relationships:collect',b.operation_key,b.input_hash,
                      public.earlybird_basic_nologin_repair_actor(p_request,b.side),b.charge_cap,'apify','secondary'))
    );
$$;

CREATE FUNCTION public.earlybird_basic_nologin_repair_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_nologin_repair_generation(p_request)
       AND public.earlybird_basic_nologin_repair_history(p_request) AND EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.earlybird_relationship_evidence_recoveries scope ON scope.order_id=o.id
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(o.result_request_id,'track:relationships:collect')
        WHERE o.result_request_id=p_request
          AND j.dispatch_generation>=2 AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
          AND CASE public.earlybird_basic_nologin_repair_scope(p_request)
              WHEN 137 THEN public.earlybird_basic_1952_coregent_state(p_request,scope.source_request_id)
              WHEN 50 THEN public.earlybird_basic_2306_coregent_state(p_request,scope.source_request_id) END='ready'
          AND EXISTS (
              SELECT FROM public.maintenance_jobs m
              WHERE (m.kind,m.state)=('rearm','succeeded')
                AND m.target_key_hash=encode(sha256(convert_to('paid_basic_nologin_relationship_repair:'||p_request::text,'UTF8')),'hex')
                AND m.payload->>'archive_operation'='paid_basic_nologin_relationship_repair'
                AND m.payload->>'old_task_sha256'=public.earlybird_basic_nologin_repair_old_task(p_request)
                AND m.payload->>'old_generation'='1' AND m.payload->>'attempt_count'='2'
                AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex'))
    );
$$;

CREATE FUNCTION public.earlybird_basic_nologin_repair_following_proven(p_request uuid,p_claim uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) b
        JOIN public.analysis_v2_relationship_sides s
          ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.job_claim_token)
           =(p_request,'track:relationships:collect','following',b.operation_key,b.input_hash,p_claim)
        JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.input_hash,d.run_id)
           =(s.request_id,s.job_key,s.provider_operation_key,s.input_hash,s.provider_run_id)
        WHERE b.side='following' AND s.completed_at IS NOT NULL
          AND (s.declared_count,s.source_status,s.provider,s.provider_credential_slot)
                =(b.declared,'collected','apify','secondary')
          AND s.collected_count BETWEEN b.minimum AND b.declared
          AND s.coverage_bps>=9900
          AND (SELECT count(*) FROM public.analysis_v2_relationship_rows x
               WHERE (x.request_id,x.job_key,x.side)=(s.request_id,s.job_key,s.side))=s.collected_count
          AND (d.status,d.logical_provider,d.actor_id,d.credential_slot,d.max_charge_usd)
              =('succeeded','apify','nologin/instagram-followers-scraper','secondary',b.charge_cap)
          AND d.actual_usage_usd BETWEEN 0 AND b.charge_cap AND d.usage_reconciled_at IS NOT NULL
          AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
    );
$$;

REVOKE ALL ON FUNCTION
    public.earlybird_basic_nologin_repair_scope(uuid), public.earlybird_basic_nologin_repair_generation(uuid),
    public.earlybird_basic_nologin_repair_actor(uuid,text), public.earlybird_basic_nologin_repair_old_task(uuid),
    public.earlybird_basic_nologin_repair_history(uuid), public.earlybird_basic_nologin_repair_ready(uuid),
    public.earlybird_basic_nologin_repair_following_proven(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    state_call constant text:='public.earlybird_basic_coregent_dual_state(uuid)';
    bindings constant text:='public.earlybird_basic_coregent_dual_bindings(uuid)';
    context_call constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    freeze_call constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    patch record;
    body text;
    previous text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (1,state_call,
         $old$    SELECT CASE WHEN public.earlybird_basic_0512_relationship_order(p_request) IS NOT NULL$old$,
         $new$    SELECT CASE WHEN public.earlybird_basic_nologin_repair_generation(p_request)
        THEN CASE WHEN public.earlybird_basic_nologin_repair_ready(p_request) THEN 'ready' ELSE 'blocked' END
        WHEN public.earlybird_basic_0512_relationship_order(p_request) IS NOT NULL$new$),
        (2,bindings,
         $old$CASE WHEN spec.side='followers' AND public.earlybird_basic_1746_official_followers(p_request) THEN 0.226$old$,
         $new$CASE WHEN public.earlybird_basic_nologin_repair_generation(p_request) THEN
                 CASE WHEN spec.side='following' AND spec.declared=159 THEN 0.20970
                      WHEN spec.side='following' THEN 0.06800
                      WHEN spec.declared=137 THEN 0.27400 ELSE 0.16250 END
                WHEN spec.side='followers' AND public.earlybird_basic_1746_official_followers(p_request) THEN 0.226$new$),
        (3,bindings,
         $old$CASE WHEN spec.side='followers' AND public.earlybird_basic_1746_official_followers(p_request)
                 THEN 'relationship-official-followers-recovery-v1'$old$,
         $new$CASE WHEN public.earlybird_basic_nologin_repair_generation(p_request) THEN
                 CASE WHEN spec.side='following' THEN 'relationship-paid-nologin-following-v1'
                      WHEN spec.declared=137 THEN 'relationship-official-followers-recovery-v1'
                      ELSE 'relationship-coregent-followers-v1' END
             WHEN spec.side='followers' AND public.earlybird_basic_1746_official_followers(p_request)
                 THEN 'relationship-official-followers-recovery-v1'$new$),
        (4,context_call,
         $old$THEN '{"paidBasic1850FollowerWaiver":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN '{"paidBasic1850FollowerWaiver":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
              AND public.earlybird_basic_nologin_repair_ready(p_request_id)
            THEN '{"paidBasicNologinRelationshipRepair":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (5,reserve_call,
         $old$              AND (binding.side='following' OR public.earlybird_basic_0512_relationship_order(p_request_id) IS NULL$old$,
         $new$              AND (binding.side='following' OR NOT public.earlybird_basic_nologin_repair_generation(p_request_id)
                   OR public.earlybird_basic_nologin_repair_following_proven(p_request_id,p_claim_token))
              AND (binding.side='following' OR public.earlybird_basic_0512_relationship_order(p_request_id) IS NULL$new$),
        (6,reserve_call,
         $old$CASE WHEN binding.side='followers' AND public.earlybird_basic_1746_official_followers(p_request_id)$old$,
         $new$CASE WHEN public.earlybird_basic_nologin_repair_generation(p_request_id)
                           THEN public.earlybird_basic_nologin_repair_actor(p_request_id,binding.side)
                       WHEN binding.side='followers' AND public.earlybird_basic_1746_official_followers(p_request_id)$new$),
        (7,freeze_call,
         $old$CASE WHEN binding.side='followers' AND public.earlybird_basic_1746_official_followers(p_request_id)$old$,
         $new$CASE WHEN public.earlybird_basic_nologin_repair_generation(p_request_id)
                           THEN public.earlybird_basic_nologin_repair_actor(p_request_id,binding.side)
                       WHEN binding.side='followers' AND public.earlybird_basic_1746_official_followers(p_request_id)$new$)
    ) AS patches(position,signature,before_text,after_text) ORDER BY position LOOP
        IF patch.signature IS DISTINCT FROM previous THEN
            IF previous IS NOT NULL THEN EXECUTE body; END IF;
            body:=pg_get_functiondef(patch.signature::regprocedure);
            previous:=patch.signature;
        END IF;
        IF cardinality(string_to_array(body,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_NOLOGIN_REPAIR_ROUTINE_DRIFT %',patch.position;
        END IF;
        body:=replace(body,patch.before_text,patch.after_text);
    END LOOP;
    EXECUTE body;
END;
$migration$;

COMMIT;
