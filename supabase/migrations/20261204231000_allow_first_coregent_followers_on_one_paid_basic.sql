BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Leave the original recovery available only under its existing generation.
CREATE FUNCTION public.earlybird_basic_0251_followers_gen3(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_0251_relationship_order(p_request) IS NOT NULL
      AND EXISTS (
          SELECT FROM public.analysis_pipeline_jobs j
          WHERE (j.request_id,j.job_key,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)
              =(p_request,'track:relationships:collect',3,'paid',2)
      );
$$;

-- The authenticated GET-only proof found 375 official followers and 356
-- Coregent following. Keep those receipts immutable and independently pinned.
CREATE FUNCTION public.earlybird_basic_0251_settled_relationship_pair(p_request uuid)
RETURNS TABLE(side text, operation_key text, input_hash text, run_id text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT spec.side,binding.operation_key,binding.input_hash,d.run_id
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',380,'relationship-official-followers-recovery-v1','apify/instagram-followers-following-scraper',0.76000,0.525,
         '9a1e13aceb6afd62c70b835ccda055f384c146286aa7d8bd9619b2829705f8a6'),
        ('following',357,'relationship-coregent-following-v1','coregent/instagram-followers-following-scraper',0.54625,0.356,
         'dff65f32b883790ba04a7e1e35ea8256deb64cdd88a3b56b2935ec0c740c3af0')
    ) spec(side,declared,input_version,actor,charge_cap,actual,run_hash)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,spec.side,spec.declared,'basic',spec.input_version
    ) binding
    JOIN public.analysis_v2_provider_runs d
      ON (d.request_id,d.job_key,d.operation_key,d.input_hash)=(p_request,'track:relationships:collect',binding.operation_key,binding.input_hash)
    WHERE o.id=public.earlybird_basic_0251_relationship_order(p_request)
      AND (d.logical_provider,d.actor_id,d.credential_slot,d.status,d.max_charge_usd,d.actual_usage_usd)
            =('apify',spec.actor,'secondary','succeeded',spec.charge_cap,spec.actual)
      AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL AND d.usage_reconciled_at IS NOT NULL
      AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')=spec.run_hash;
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_0251_followers_gen3(uuid),
    public.earlybird_basic_0251_settled_relationship_pair(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    source_signature constant text:='public.earlybird_basic_0251_relationship_source_proven(uuid)';
    state_signature constant text:='public.earlybird_basic_0251_relationship_state(uuid)';
    binding_signature constant text:='public.earlybird_basic_coregent_dual_bindings(uuid)';
    context_signature constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_signature constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    freeze_signature constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    patch record;
    body text;
    previous_signature text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      (1,source_signature,2,
       $old$WHERE (d.job_key,d.operation_key,d.input_hash)=('track:relationships:collect',binding.operation_key,binding.input_hash))$old$,
       $new$WHERE (d.job_key,d.operation_key,d.input_hash)=('track:relationships:collect',binding.operation_key,binding.input_hash))
                   AND NOT EXISTS (SELECT FROM public.earlybird_basic_0251_settled_relationship_pair(p_request) historical
                       WHERE public.earlybird_basic_0251_followers_gen3(p_request) AND historical.side='followers'
                         AND (d.job_key,d.operation_key,d.input_hash,d.run_id)
                             =('track:relationships:collect',historical.operation_key,historical.input_hash,historical.run_id))$new$),
      (2,state_signature,1,
       $old$    SELECT CASE WHEN public.earlybird_basic_0251_relationship_source_proven(p_request)$old$,
       $new$    SELECT CASE WHEN public.earlybird_basic_0251_followers_gen3(p_request) THEN
        CASE WHEN public.earlybird_basic_0251_relationship_source_proven(p_request)
          AND (request.status,fulfillment.status)=('processing','analysis_in_progress')
          AND fulfillment.capacity_acquired_at IS NOT NULL
          AND (SELECT count(*) FROM public.earlybird_basic_0251_settled_relationship_pair(p_request))=2
          AND EXISTS (SELECT FROM public.maintenance_jobs archive WHERE archive.kind='rearm' AND archive.state='succeeded'
              AND archive.target_key_hash=encode(sha256(convert_to('basic_0251_first_coregent_followers:'||p_request::text,'UTF8')),'hex')
              AND archive.payload->>'old_task_sha256'='8bfb79b8481d19348ae3168f70cb6a796cc9ae59e5159d74b2f7938403761471'
              AND archive.payload->>'attempt_count'='6')
        THEN 'ready' ELSE 'blocked' END
        WHEN public.earlybird_basic_0251_relationship_source_proven(p_request)$new$),
      (3,binding_signature,1,
       $old$    SELECT spec.side,spec.declared,spec.minimum,spec.charge_cap,binding.operation_key,binding.input_hash$old$,
       $new$    SELECT spec.side,spec.declared,spec.minimum,
           CASE WHEN spec.side='followers' AND public.earlybird_basic_0251_followers_gen3(p_request)
                THEN 0.57500 ELSE spec.charge_cap END AS charge_cap,
           binding.operation_key,binding.input_hash$new$),
      (4,binding_signature,1,
       $old$CASE WHEN spec.checkout_followers IN (50,380) AND spec.side='followers'$old$,
       $new$CASE WHEN spec.checkout_followers IN (50,380) AND spec.side='followers'
                 AND NOT public.earlybird_basic_0251_followers_gen3(p_request)$new$),
      (5,context_signature,1,
       $old$                coalesce(public.earlybird_basic_coregent_dual_state(p_request_id),'blocked'))
            ELSE '{}'::jsonb END$old$,
       $new$                coalesce(public.earlybird_basic_coregent_dual_state(p_request_id),'blocked'))
              || CASE WHEN public.earlybird_basic_0251_followers_gen3(p_request_id)
                    AND public.earlybird_basic_0251_relationship_state(p_request_id)='ready'
                 THEN '{"paidBasic0251CoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END
            ELSE '{}'::jsonb END$new$),
      (6,reserve_signature,1,
       $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$old$,
       $new$    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_0251_followers_gen3(p_request_id) THEN
        IF p_operation_key LIKE 'relationship-following:%' THEN
            -- Require and lock the one existing row before native reserve can
            -- rebind its lease. A missing run cannot turn into a paid launch.
            PERFORM FROM public.earlybird_basic_0251_settled_relationship_pair(p_request_id) retained
            JOIN public.analysis_v2_provider_runs existing
              ON (existing.request_id,existing.job_key,existing.operation_key,existing.input_hash,existing.run_id)
               =(p_request_id,p_job_key,retained.operation_key,retained.input_hash,retained.run_id)
            WHERE retained.side='following' AND retained.operation_key=p_operation_key AND retained.input_hash=p_input_hash
              AND (existing.status,existing.max_charge_usd,existing.actual_usage_usd)=('succeeded',0.54625,0.356)
              AND existing.usage_reconciled_at IS NOT NULL
            FOR UPDATE OF existing;
            IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_0251_FOLLOWING_REPLAY_ONLY'; END IF;
        ELSIF p_operation_key LIKE 'relationship-followers:%' AND NOT EXISTS (
            SELECT FROM public.earlybird_basic_0251_settled_relationship_pair(p_request_id) retained
            JOIN public.analysis_v2_relationship_sides side
              ON (side.request_id,side.job_key,side.side,side.provider_operation_key,side.input_hash,side.provider_run_id)
               =(p_request_id,p_job_key,retained.side,retained.operation_key,retained.input_hash,retained.run_id)
            WHERE retained.side='following' AND side.job_claim_token=p_claim_token
              AND (side.declared_count,side.collected_count,side.source_status,side.provider,side.provider_credential_slot)
                    =(357,356,'collected','apify','secondary')
              AND side.completed_at IS NOT NULL
              AND (SELECT count(*) FROM public.analysis_v2_relationship_rows row_data
                   WHERE (row_data.request_id,row_data.job_key,row_data.side)=(side.request_id,side.job_key,side.side))=356
        ) THEN RAISE EXCEPTION 'PAID_BASIC_0251_FOLLOWING_CHECKPOINT_REQUIRED'; END IF;
    END IF;
    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$new$),
      (7,reserve_signature,1,
       $old$CASE WHEN binding.declared IN (50,380) AND binding.side='followers'$old$,
       $new$CASE WHEN binding.declared IN (50,380) AND binding.side='followers'
                       AND NOT public.earlybird_basic_0251_followers_gen3(p_request_id)$new$),
      (8,freeze_signature,1,
       $old$CASE WHEN binding.declared IN (50,380) AND binding.side='followers'$old$,
       $new$CASE WHEN binding.declared IN (50,380) AND binding.side='followers'
                       AND NOT public.earlybird_basic_0251_followers_gen3(p_request_id)$new$)
    ) AS patches(position,signature,matches,before_text,after_text) ORDER BY position LOOP
        IF patch.signature IS DISTINCT FROM previous_signature THEN
            IF previous_signature IS NOT NULL THEN EXECUTE body; END IF;
            body:=pg_get_functiondef(patch.signature::regprocedure);
            previous_signature:=patch.signature;
        END IF;
        IF cardinality(string_to_array(body,patch.before_text))<>patch.matches+1
        THEN RAISE EXCEPTION 'PAID_BASIC_0251_GEN3_ROUTINE_DRIFT %/%',patch.signature,patch.position; END IF;
        body:=replace(body,patch.before_text,patch.after_text);
    END LOOP;
    EXECUTE body;
END;
$migration$;

COMMIT;
