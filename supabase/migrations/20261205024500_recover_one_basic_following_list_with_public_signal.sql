BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_1700_public_signal_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT encode(sha256(convert_to(p_request::text,'UTF8')),'hex')
               ='d52b9b7bafd3abd965717574dbbac85bbc2c2966e73052c4428376ed81eba8ec'
       AND EXISTS (
           SELECT FROM public.analysis_pipeline_jobs j
           WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
             AND j.dispatch_generation>=4
       );
$$;

CREATE FUNCTION public.earlybird_basic_1700_public_signal_enrolled(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.maintenance_jobs m
        JOIN public.analysis_pipeline_jobs j
          ON (j.request_id,j.job_key,j.dispatch_workload_role,j.dispatch_contract_version)
             =(p_request,'track:relationships:collect','paid',2)
        WHERE (m.kind,m.state)=('rearm','succeeded') AND j.dispatch_generation>=4
          AND m.target_key_hash=encode(sha256(convert_to('basic_1700_public_signal_following:'||p_request::text,'UTF8')),'hex')
          AND m.payload->>'archive_operation'='basic_1700_public_signal_following'
          AND m.payload->>'old_task_sha256'='717afdbeed094822f22e7b621f988974784e648f29251fc6caa2ff37c471c908'
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
    );
$$;

CREATE FUNCTION public.earlybird_basic_1700_public_signal_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_1700_public_signal_required(p_request)
       AND public.earlybird_basic_1700_following_repair(p_request)
       AND public.earlybird_basic_1700_public_signal_enrolled(p_request)
       AND EXISTS (
           SELECT FROM public.analysis_v2_provider_runs d
           WHERE d.request_id=p_request AND d.job_key='track:relationships:collect'
             AND (d.status,d.logical_provider,d.credential_slot,d.actor_id,d.max_charge_usd,d.actual_usage_usd)
                 =('succeeded','apify','secondary','nologin/instagram-followers-scraper',0.4684,0.0005)
             AND d.usage_reconciled_at IS NOT NULL AND d.terminalized_at IS NOT NULL
             AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')
                 ='1dc3a3367bca9e8408097f17712d355e768c668fdbe9924f1dd1de4c6983fc7f'
       );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_1700_public_signal_ready(uuid),
    public.earlybird_basic_1700_public_signal_enrolled(uuid),
    public.earlybird_basic_1700_public_signal_required(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    ctx constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    p record;
    body text;
BEGIN
    FOR p IN SELECT * FROM (VALUES
        (ctx,
         $old$OR public.earlybird_basic_1700_following_repair(p_request_id))
           THEN 'ready' ELSE 'blocked' END)$old$,
         $new$OR public.earlybird_basic_1700_following_repair(p_request_id))
          AND (NOT public.earlybird_basic_1700_public_signal_required(p_request_id)
               OR public.earlybird_basic_1700_public_signal_ready(p_request_id))
           THEN 'ready' ELSE 'blocked' END)$new$),
        (ctx,
         $old$THEN '{"paidBasic1700FollowingRepair":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN '{"paidBasic1700FollowingRepair":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
               AND public.earlybird_basic_1700_public_signal_ready(p_request_id)
            THEN '{"paidBasic1700PublicSignalFollowing":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (reserve,
         $old$lower(o.target_instagram_id),'following',358,'basic',CASE
                    WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id)$old$,
         $new$lower(o.target_instagram_id),'following',358,'basic',CASE
                    WHEN public.earlybird_basic_1700_public_signal_required(p_request_id)
                    THEN 'relationship-paid-public-signal-following-v1'
                    WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id)$new$),
        (reserve,
         $old$=('apify',CASE WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id)
                    THEN 'nologin/instagram-followers-scraper'
                    ELSE 'coderx/instagram-followers-following-scraper-no-cookies-login' END,'secondary',
                    CASE WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id) THEN 0.46840 ELSE 0.46740 END)$old$,
         $new$=('apify',CASE
                    WHEN public.earlybird_basic_1700_public_signal_required(p_request_id)
                    THEN 'publicsignallabs/instagram-following'
                    WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id)
                    THEN 'nologin/instagram-followers-scraper'
                    ELSE 'coderx/instagram-followers-following-scraper-no-cookies-login' END,'secondary',
                    CASE WHEN public.earlybird_basic_1700_public_signal_required(p_request_id) THEN 0.185
                         WHEN public.earlybird_basic_1700_following_repair_enrolled(p_request_id) THEN 0.46840
                         ELSE 0.46740 END)$new$),
        (reserve,
         $old$OR public.earlybird_basic_1700_following_repair(p_request_id))
              AND p_job_key='track:relationships:collect'$old$,
         $new$OR public.earlybird_basic_1700_following_repair(p_request_id))
              AND (NOT public.earlybird_basic_1700_public_signal_required(p_request_id)
                   OR public.earlybird_basic_1700_public_signal_ready(p_request_id))
              AND p_job_key='track:relationships:collect'$new$)
    ) AS patches(signature,old_body,new_body) LOOP
        body:=pg_get_functiondef(p.signature::regprocedure);
        IF cardinality(string_to_array(body,p.old_body))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1700_PUBLIC_SIGNAL_ROUTINE_DRIFT %',p.signature; END IF;
        EXECUTE replace(body,p.old_body,p.new_body);
    END LOOP;
END;
$migration$;
COMMIT;
