BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- The original purchase count and the observed count remain 380 and 376.
CREATE FUNCTION public.analysis_v2_basic_0251_shortfall_request(p_request uuid,p_declared integer,p_collected integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_declared,p_collected)=(380,376)
       AND encode(sha256(convert_to(p_request::text,'UTF8')),'hex')
           ='1121cf413de8ecc82703242468d04fa6249d0c525fe2d8ee9c41c860a5083b3e',false);
$$;

CREATE FUNCTION public.analysis_v2_basic_0251_coverage_exception(
    p_request uuid,p_side text,p_provider text,p_run text,p_declared integer,p_collected integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_side,p_provider)=('followers','apify')
       AND public.analysis_v2_basic_0251_shortfall_request(p_request,p_declared,p_collected)
       AND encode(sha256(convert_to(p_run,'UTF8')),'hex')
           ='e081fba4fe2a6b902c29e0cb8ed39e006af774e13147c437dc16cd5eabc6ce12',false);
$$;

CREATE FUNCTION public.earlybird_basic_0251_gen4(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_0251_relationship_order(p_request) IS NOT NULL AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)
              =(p_request,'track:relationships:collect',4,'paid',2)
    );
$$;

CREATE FUNCTION public.earlybird_basic_0251_approved_shortfall(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.maintenance_jobs m WHERE m.kind='rearm' AND m.state='succeeded'
          AND m.target_key_hash=encode(sha256(convert_to('basic_0251_one_follower_shortfall:'||p_request::text,'UTF8')),'hex')
          AND m.payload->>'archive_operation'='basic_0251_one_follower_shortfall'
          AND m.payload->>'old_task_sha256'='862ec02fb9a23bb01dc1d0f737338ac553718107a610ddf62a1818507396ecde'
          AND m.payload->'approved_shortfall'=jsonb_build_object('declared',380,'collected',376,'minimum',377)
          AND m.payload->>'follower_membership_sha256'='ee593aafbf39a3e5bcd909845f685d321ccec2fce0bb559611f6d97fedc20655'
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
    );
$$;

-- Keep the gen3 binding format for gen4 so it can only reuse the same operations.
CREATE OR REPLACE FUNCTION public.earlybird_basic_0251_followers_gen3(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_0251_relationship_order(p_request) IS NOT NULL
      AND EXISTS (
          SELECT FROM public.analysis_pipeline_jobs j
          WHERE (j.request_id,j.job_key,j.dispatch_workload_role,j.dispatch_contract_version)
              =(p_request,'track:relationships:collect','paid',2)
            AND j.dispatch_generation IN (3,4)
      );
$$;

CREATE FUNCTION public.earlybird_basic_0251_retained_coregent_runs(p_request uuid)
RETURNS TABLE(side text,operation_key text,input_hash text,run_id text,charge_cap numeric)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT b.side,b.operation_key,b.input_hash,d.run_id,b.charge_cap
    FROM public.earlybird_basic_coregent_dual_bindings(p_request) b
    JOIN public.analysis_v2_provider_runs d ON (d.request_id,d.job_key,d.operation_key,d.input_hash)
          =(p_request,'track:relationships:collect',b.operation_key,b.input_hash)
    WHERE public.earlybird_basic_0251_followers_gen3(p_request)
      AND (d.logical_provider,d.actor_id,d.credential_slot,d.status,d.max_charge_usd)
           =('apify','coregent/instagram-followers-following-scraper','secondary','succeeded',b.charge_cap)
      AND d.usage_reconciled_at IS NOT NULL AND d.run_started_at IS NOT NULL AND d.terminalized_at IS NOT NULL
      AND CASE b.side WHEN 'followers' THEN d.actual_usage_usd=0.376
            AND public.analysis_v2_basic_0251_coverage_exception(p_request,b.side,d.logical_provider,d.run_id,b.declared,376)
          WHEN 'following' THEN d.actual_usage_usd=0.356
            AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')='dff65f32b883790ba04a7e1e35ea8256deb64cdd88a3b56b2935ec0c740c3af0'
          ELSE false END;
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_basic_0251_shortfall_request(uuid,integer,integer),
    public.analysis_v2_basic_0251_coverage_exception(uuid,text,text,text,integer,integer),
    public.earlybird_basic_0251_gen4(uuid),public.earlybird_basic_0251_approved_shortfall(uuid),
    public.earlybird_basic_0251_retained_coregent_runs(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.analysis_v2_basic_0251_shortfall_request(uuid,integer,integer),
    public.analysis_v2_basic_0251_coverage_exception(uuid,text,text,text,integer,integer) TO service_role;

-- The old CHECK implies this one for every existing row. Keep validating all
-- future writes without scanning the live table during the brief DDL lock.
ALTER TABLE public.analysis_v2_relationship_sides
    DROP CONSTRAINT analysis_v2_relationship_sides_count_check,
    ADD CONSTRAINT analysis_v2_relationship_sides_count_check CHECK (
        declared_count BETWEEN 0 AND 1200
        AND collected_count BETWEEN 0 AND declared_count
        AND (
            (declared_count=0 AND collected_count=0 AND coverage_bps=10000)
            OR (
                declared_count>0
                AND (collected_count*100>=declared_count*99 OR
                    public.analysis_v2_basic_0251_coverage_exception(
                        request_id,side,provider,provider_run_id,declared_count,collected_count))
                AND coverage_bps=(collected_count::integer*10000)/declared_count
            )
        )
    ) NOT VALID;

ALTER TABLE public.analysis_v2_result_summaries
    DROP CONSTRAINT analysis_v2_result_summary_coverage_check,
    ADD CONSTRAINT analysis_v2_result_summary_coverage_check CHECK (
        followers_declared BETWEEN 0 AND 1200
        AND followers_collected BETWEEN 0 AND followers_declared
        AND following_declared BETWEEN 0 AND 1200
        AND following_collected BETWEEN 0 AND following_declared
        AND (
            (followers_declared=0 AND followers_collected=0)
            OR followers_collected*100>=followers_declared*99
            OR ((plan_id,following_declared,following_collected)=('basic',357,356)
                AND public.analysis_v2_basic_0251_shortfall_request(request_id,followers_declared,followers_collected))
        )
        AND ((following_declared=0 AND following_collected=0)
            OR following_collected*100>=following_declared*99)
    ) NOT VALID;

DO $migration$
DECLARE
    state_call constant text:='public.earlybird_basic_0251_relationship_state(uuid)';
    bind_call constant text:='public.earlybird_basic_coregent_dual_bindings(uuid)';
    context_call constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    checkpoint_call constant text:='public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    side_json_call constant text:='public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)';
    finalize_call constant text:='public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)';
    result_json_call constant text:='public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)';
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (state_call,
         $old$AND (SELECT count(*) FROM public.earlybird_basic_0251_settled_relationship_pair(p_request))=2$old$,
         $new$AND (SELECT count(*) FROM public.earlybird_basic_0251_settled_relationship_pair(p_request))=2
          AND (NOT public.earlybird_basic_0251_gen4(p_request)
            OR (public.earlybird_basic_0251_approved_shortfall(p_request)
                AND (SELECT count(*) FROM public.earlybird_basic_0251_retained_coregent_runs(p_request))=2))$new$),
        (bind_call,
         $old$SELECT spec.side,spec.declared,spec.minimum,$old$,
         $new$SELECT spec.side,spec.declared,
           CASE WHEN spec.side='followers' AND public.earlybird_basic_0251_gen4(p_request)
                THEN 376 ELSE spec.minimum END AS minimum,$new$),
        (context_call,
         $old$THEN '{"paidBasic0251CoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN jsonb_build_object('paidBasic0251CoregentFollowers',true)
                    || CASE WHEN public.earlybird_basic_0251_gen4(p_request_id)
                       THEN '{"paidBasic0251RetainedPair":true}'::jsonb ELSE '{}'::jsonb END
                 ELSE '{}'::jsonb END$new$),
        (reserve_call,
         $old$    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_0251_followers_gen3(p_request_id) THEN$old$,
         $new$    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_0251_gen4(p_request_id) THEN
        -- Lock the existing receipt before native reserve can rebind the lease.
        -- A missing or changed row cannot become a paid provider start.
        PERFORM FROM public.earlybird_basic_0251_retained_coregent_runs(p_request_id) retained
        JOIN public.analysis_v2_provider_runs stored
          ON (stored.request_id,stored.job_key,stored.operation_key,stored.input_hash,stored.run_id)
           =(p_request_id,p_job_key,retained.operation_key,retained.input_hash,retained.run_id)
        WHERE (retained.operation_key,retained.input_hash,retained.charge_cap)=(p_operation_key,p_input_hash,p_max_charge_usd)
          AND (p_logical_provider,p_actor_id,p_credential_slot)
              =('apify','coregent/instagram-followers-following-scraper','secondary')
          AND public.earlybird_basic_0251_approved_shortfall(p_request_id)
        FOR UPDATE OF stored;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_0251_RETAINED_PAIR_ONLY'; END IF;
    END IF;
    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_0251_followers_gen3(p_request_id) THEN$new$),
        (checkpoint_call,
         $old$OR v_collected_count * 100 < p_declared_count * 99 THEN$old$,
         $new$OR (
           v_collected_count * 100 < p_declared_count * 99
           AND NOT coalesce((
              public.analysis_v2_basic_0251_coverage_exception(
                  p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
              AND public.earlybird_basic_0251_gen4(p_request_id)
              AND public.earlybird_basic_0251_relationship_state(p_request_id)='ready'
              AND EXISTS (SELECT FROM public.earlybird_basic_0251_retained_coregent_runs(p_request_id) retained
                    WHERE (retained.side,retained.operation_key,retained.input_hash,retained.run_id)
                          =(p_side,p_provider_operation_key,p_input_hash,p_provider_run_id))
              AND 'ee593aafbf39a3e5bcd909845f685d321ccec2fce0bb559611f6d97fedc20655'=(
                    SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                        ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                    FROM jsonb_array_elements(p_rows) e(value))
           ),false)
       ) THEN$new$),
        (side_json_call,
         $old$        'resultHash', p_side.result_hash
    );$old$,
         $new$        'resultHash', p_side.result_hash
    ) || CASE WHEN public.analysis_v2_basic_0251_coverage_exception(
            p_side.request_id,p_side.side,p_side.provider,p_side.provider_run_id,p_side.declared_count,p_side.collected_count)
          AND public.earlybird_basic_0251_approved_shortfall(p_side.request_id)
       THEN '{"paidBasic0251RetainedPair":true}'::jsonb ELSE '{}'::jsonb END;$new$),
        (finalize_call,
         $old$OR v_followers.collected_count * 100 < v_followers.declared_count * 99$old$,
         $new$OR (v_followers.collected_count * 100 < v_followers.declared_count * 99
            AND NOT coalesce((
              public.analysis_v2_basic_0251_coverage_exception(p_request_id,v_followers.side,
                  v_followers.provider,v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
              AND (v_following.declared_count,v_following.collected_count)=(357,356)
              AND public.earlybird_basic_0251_gen4(p_request_id)
              AND public.earlybird_basic_0251_approved_shortfall(p_request_id)
            ),false))$new$),
        (result_json_call,
         $old$            'exactCountMatch', p_summary.followers_collected = p_summary.followers_declared
        ),$old$,
         $new$            'exactCountMatch', p_summary.followers_collected = p_summary.followers_declared
        ) || CASE WHEN (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',357,356)
                AND public.analysis_v2_basic_0251_shortfall_request(
                    p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
            THEN '{"coverageWaiver":"one_follower_shortfall"}'::jsonb ELSE '{}'::jsonb END,$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_0251_GEN4_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(body,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
