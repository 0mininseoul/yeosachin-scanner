BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_parallel_relationship_required(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_nologin_repair_scope(p_request) IS NOT NULL AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key)=(p_request,'track:relationships:collect') AND j.dispatch_generation>=3);
$$;

CREATE FUNCTION public.earlybird_basic_parallel_old_task(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE public.earlybird_basic_nologin_repair_scope(p_request)
        WHEN 137 THEN '539dc0f3ed4ac231d697dda53cf301d86d497ff2a5155428484951446ceafa0b'
        WHEN 50 THEN '19ac172d44680d644ee72f456ce9a7187939a087fb346e347e7ac5fa8719cdd8' END;
$$;

CREATE FUNCTION public.earlybird_basic_parallel_previous_nologin(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT d.operation_key,d.input_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        (137,159,0.20970,'fbf8bc08a64b27bba94bcfba7632ef0a304a66d0d3d522ca34e7cbb0ca0f7713'),
        (50,50,0.06800,'3b1099b8c2bd87e72ace3df53afdd84349521dae4e2b551e38a0dd0aeb2f65d1')
    ) previous(family,declared,cap,run_sha)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,'following',previous.declared,'basic','relationship-paid-nologin-following-v1') binding
    JOIN public.analysis_v2_provider_runs d
      ON (d.request_id,d.job_key,d.operation_key,d.input_hash)
         =(o.result_request_id,'track:relationships:collect',binding.operation_key,binding.input_hash)
    WHERE o.result_request_id=p_request AND previous.family=public.earlybird_basic_nologin_repair_scope(p_request)
      AND (d.status,d.logical_provider,d.actor_id,d.credential_slot,d.max_charge_usd,d.actual_usage_usd)
         =('succeeded','apify','nologin/instagram-followers-scraper','secondary',previous.cap,.0005)
      AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL
      AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')=previous.run_sha;
$$;

CREATE FUNCTION public.earlybird_basic_parallel_relationship_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_parallel_relationship_required(p_request)
       AND EXISTS (SELECT FROM public.earlybird_basic_parallel_previous_nologin(p_request))
       AND EXISTS (
           SELECT FROM public.maintenance_jobs m
           WHERE (m.kind,m.state)=('rearm','succeeded')
             AND m.target_key_hash=encode(sha256(convert_to('paid_basic_parallel_relationship_repair:'||p_request::text,'UTF8')),'hex')
             AND m.payload->>'archive_operation'='paid_basic_parallel_relationship_repair'
             AND m.payload->>'old_generation'='2'
             AND m.payload->>'old_task_sha256'=public.earlybird_basic_parallel_old_task(p_request)
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex'));
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_parallel_relationship_required(uuid),
    public.earlybird_basic_parallel_old_task(uuid),public.earlybird_basic_parallel_previous_nologin(uuid),
    public.earlybird_basic_parallel_relationship_ready(uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    actor constant text:='public.earlybird_basic_nologin_repair_actor(uuid,text)';
    history constant text:='public.earlybird_basic_nologin_repair_history(uuid)';
    ready constant text:='public.earlybird_basic_nologin_repair_ready(uuid)';
    bindings constant text:='public.earlybird_basic_coregent_dual_bindings(uuid)';
    ctx constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    p record;
    body text;
BEGIN
    FOR p IN SELECT * FROM (VALUES
        (actor,
         $old$SELECT CASE WHEN p_side='following' THEN 'nologin/instagram-followers-scraper'$old$,
         $new$SELECT CASE WHEN p_side='following' AND public.earlybird_basic_parallel_relationship_required(p_request)
            THEN 'publicsignallabs/instagram-following'
        WHEN p_side='following' THEN 'nologin/instagram-followers-scraper'$new$),
        (history,
         $old$AND NOT EXISTS (
              SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) b$old$,
         $new$AND NOT EXISTS (
              SELECT FROM public.earlybird_basic_parallel_previous_nologin(p_request) old
              WHERE public.earlybird_basic_parallel_relationship_required(p_request)
                AND (d.job_key,d.operation_key,d.input_hash)=('track:relationships:collect',old.operation_key,old.input_hash))
          AND NOT EXISTS (
              SELECT FROM public.earlybird_basic_coregent_dual_bindings(p_request) b$new$),
        (ready,
         $old$AND public.earlybird_basic_nologin_repair_history(p_request) AND EXISTS ($old$,
         $new$AND (NOT public.earlybird_basic_parallel_relationship_required(p_request)
            OR public.earlybird_basic_parallel_relationship_ready(p_request))
       AND public.earlybird_basic_nologin_repair_history(p_request) AND EXISTS ($new$),
        (bindings,
         $old$CASE WHEN spec.side='following' AND spec.declared=159 THEN 0.20970$old$,
         $new$CASE WHEN spec.side='following' AND public.earlybird_basic_parallel_relationship_required(p_request)
                           THEN CASE spec.declared WHEN 159 THEN 0.085 WHEN 50 THEN 0.03 END
                      WHEN spec.side='following' AND spec.declared=159 THEN 0.20970$new$),
        (bindings,
         $old$CASE WHEN spec.side='following' THEN 'relationship-paid-nologin-following-v1'$old$,
         $new$CASE WHEN spec.side='following' AND public.earlybird_basic_parallel_relationship_required(p_request)
                           THEN 'relationship-paid-public-signal-following-v1'
                      WHEN spec.side='following' THEN 'relationship-paid-nologin-following-v1'$new$),
        (ctx,
         $old$THEN '{"paidBasicNologinRelationshipRepair":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN '{"paidBasicNologinRelationshipRepair":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
              AND public.earlybird_basic_parallel_relationship_ready(p_request_id)
              AND public.earlybird_basic_nologin_repair_ready(p_request_id)
            THEN '{"paidBasicParallelRelationshipRepair":true}'::jsonb ELSE '{}'::jsonb END$new$),
        (reserve,
         $old$OR public.earlybird_basic_nologin_repair_following_proven(p_request_id,p_claim_token))$old$,
         $new$OR public.earlybird_basic_parallel_relationship_ready(p_request_id)
                   OR public.earlybird_basic_nologin_repair_following_proven(p_request_id,p_claim_token))$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(p.signature::regprocedure);
        IF cardinality(string_to_array(body,p.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_PARALLEL_RELATIONSHIP_ROUTINE_DRIFT %',p.signature; END IF;
        EXECUTE replace(body,p.before_text,p.after_text);
    END LOOP;
END;
$migration$;
COMMIT;
