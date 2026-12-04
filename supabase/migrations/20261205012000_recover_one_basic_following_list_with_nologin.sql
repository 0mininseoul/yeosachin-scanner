BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_1700_following_repair_enrolled(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
           SELECT FROM public.maintenance_jobs m
           JOIN public.analysis_pipeline_jobs j
             ON (j.request_id,j.job_key,j.dispatch_workload_role,j.dispatch_contract_version)
                =(p_request,'track:relationships:collect','paid',2)
           WHERE (m.kind,m.state)=('rearm','succeeded') AND j.dispatch_generation>=3
             AND m.target_key_hash=encode(sha256(convert_to('basic_1700_nologin_following:'||p_request::text,'UTF8')),'hex')
             AND m.payload->>'archive_operation'='basic_1700_nologin_following'
             AND m.payload->>'old_task_sha256'='4c6866d803798bd0e9427bdb5da2b50e7ea4ea14f29be7ff799dbd8edd5b0c63'
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
       );
$$;

CREATE FUNCTION public.earlybird_basic_1700_following_repair(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_paid_basic_coderx_following_ready(p_request)
       AND public.earlybird_basic_1700_following_repair_enrolled(p_request)
       AND EXISTS (
           SELECT FROM public.analysis_v2_provider_runs d
           WHERE d.request_id=p_request AND d.job_key='track:relationships:collect'
             AND (d.status,d.logical_provider,d.credential_slot,d.actor_id,d.max_charge_usd,d.actual_usage_usd)
                 =('succeeded','apify','secondary','coderx/instagram-followers-following-scraper-no-cookies-login',0.4674,0.4292)
             AND d.usage_reconciled_at IS NOT NULL AND d.terminalized_at IS NOT NULL
             AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')
                 ='3d5f123213d055f032c348d09dff60b1388c9450a48dbc3b17762036c1fa97c0'
       );
$$;
REVOKE ALL ON FUNCTION public.earlybird_basic_1700_following_repair(uuid),
    public.earlybird_basic_1700_following_repair_enrolled(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    ctx constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    p record;
    body text;
BEGIN
    FOR p IN SELECT * FROM (VALUES
        (ctx,
         $old$CASE WHEN public.earlybird_paid_basic_coderx_following_ready(p_request_id) THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END$old$,
         $new$CASE WHEN public.earlybird_paid_basic_coderx_following_ready(p_request_id)
          AND (NOT public.earlybird_basic_1700_following_repair_enrolled(p_request_id)
               OR public.earlybird_basic_1700_following_repair(p_request_id))
           THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
               AND public.earlybird_basic_1700_following_repair(p_request_id)
            THEN '{"paidBasic1700FollowingRepair":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (reserve,
         $old$lower(o.target_instagram_id),'following',358,'basic','relationship-paid-coderx-following-v1') binding$old$,
         $new$lower(o.target_instagram_id),'following',358,'basic',CASE
                    WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id)
                    THEN 'relationship-paid-nologin-following-v1'
                    ELSE 'relationship-paid-coderx-following-v1' END) binding$new$),
        (reserve,
         $old$=('apify','coderx/instagram-followers-following-scraper-no-cookies-login','secondary',0.46740)$old$,
         $new$=('apify',CASE WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id)
                    THEN 'nologin/instagram-followers-scraper'
                    ELSE 'coderx/instagram-followers-following-scraper-no-cookies-login' END,'secondary',
                    CASE WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id) THEN 0.46840 ELSE 0.46740 END)$new$),
        (reserve,
         $old$AND public.earlybird_paid_basic_coderx_following_ready(p_request_id)
              AND p_job_key='track:relationships:collect'$old$,
         $new$AND public.earlybird_paid_basic_coderx_following_ready(p_request_id)
              AND (NOT public.earlybird_basic_1700_following_repair_enrolled(p_request_id)
                   OR public.earlybird_basic_1700_following_repair(p_request_id))
              AND p_job_key='track:relationships:collect'$new$),
        (reserve,
         $old$AND j.dispatch_generation>=2 AND j.lease_expires_at>clock_timestamp()$old$,
         $new$AND (j.dispatch_generation=2 OR public.earlybird_basic_1700_following_repair(p_request_id))
              AND j.lease_expires_at>clock_timestamp()$new$)
    ) AS patches(signature,old_body,new_body) LOOP
        body:=pg_get_functiondef(p.signature::regprocedure);
        IF cardinality(string_to_array(body,p.old_body))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1700_ROUTINE_DRIFT %',p.signature; END IF;
        EXECUTE replace(body,p.old_body,p.new_body);
    END LOOP;
END;
$migration$;
COMMIT;
