BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- The approved shortfall belongs to the attached recovery request and one
-- already settled official Apify snapshot. Neither purchase count is edited.
CREATE FUNCTION public.analysis_v2_basic_1850_shortfall_request(p_request uuid,p_declared integer,p_collected integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_declared,p_collected)=(193,191)
        AND encode(sha256(convert_to(p_request::text,'UTF8')),'hex')
           ='df43bc5f000fe0f06cda2a010db1b7d3f97453f0c6d11706e1e28fae1f9f4ce8',false);
$$;

CREATE FUNCTION public.analysis_v2_basic_1850_coverage_exception(
    p_request uuid,p_side text,p_provider text,p_run text,p_declared integer,p_collected integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_side,p_provider)=('followers','apify')
        AND public.analysis_v2_basic_1850_shortfall_request(p_request,p_declared,p_collected)
        AND encode(sha256(convert_to(p_run,'UTF8')),'hex')
           ='c7f1e77af5ebcf709081f3b5b616697e4d596d8eaf1b13a7098a9709452675eb',false);
$$;

CREATE FUNCTION public.earlybird_basic_1850_recovery_dispatch(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.analysis_v2_basic_1850_shortfall_request(p_request,193,191)
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key,j.dispatch_workload_role,j.dispatch_contract_version)
             =(p_request,'track:relationships:collect','paid',2)
          AND j.dispatch_generation>=5);
$$;

CREATE FUNCTION public.earlybird_basic_1850_approved_shortfall(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (SELECT FROM public.maintenance_jobs m
        WHERE (m.kind,m.state)=('rearm','succeeded')
          AND m.target_key_hash=encode(sha256(convert_to('basic_1850_one_follower_shortfall:'||p_request::text,'UTF8')),'hex')
          AND m.payload->>'archive_operation'='basic_1850_one_follower_shortfall'
          AND m.payload->>'old_task_sha256'='8235d65f295ad317f29beb0e0d55b3733e30f09b17916501db21effba6a5b5d8'
          AND m.payload->'approved_shortfall'=jsonb_build_object('declared',193,'collected',191,'minimum',192)
          AND m.payload->>'follower_membership_sha256'='bb2ba1d811af595a9efe2024dac2a63811eb83940bc33476e7563cbe1c91a045'
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex'));
$$;

CREATE FUNCTION public.earlybird_basic_1850_official_followers(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text,run_id text,charge_cap numeric)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT expected.operation_key,expected.input_hash,stored.run_id,expected.max_charge_usd
    FROM public.earlybird_exhausted_basic_follower_pair_sources(p_request) expected
    JOIN public.analysis_v2_provider_runs stored
      ON (stored.request_id,stored.job_key,stored.operation_key,stored.input_hash)
        =(p_request,'track:relationships:collect',expected.operation_key,expected.input_hash)
    WHERE (expected.actor_id,expected.max_charge_usd,expected.actual_usage_usd)
       =('apify/instagram-followers-following-scraper',0.386,0.2674)
      AND (stored.actor_id,stored.logical_provider,stored.credential_slot,stored.status,stored.max_charge_usd,stored.actual_usage_usd)
       =(expected.actor_id,'apify','secondary','succeeded',expected.max_charge_usd,expected.actual_usage_usd)
      AND stored.run_started_at IS NOT NULL AND stored.terminalized_at IS NOT NULL
      AND stored.usage_reconciled_at IS NOT NULL
      AND public.analysis_v2_basic_1850_coverage_exception(
          p_request,'followers',stored.logical_provider,stored.run_id,193,191);
$$;

CREATE FUNCTION public.earlybird_basic_1850_following_checkpoint(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (SELECT FROM public.analysis_v2_relationship_sides s
        WHERE (s.request_id,s.job_key,s.side,s.declared_count,s.collected_count,s.provider,s.provider_credential_slot,s.source_status)
           =(p_request,'track:relationships:collect','following',343,341,'apify','secondary','collected')
          AND s.completed_at IS NOT NULL
          AND s.result_hash='598f78b7f73132c08deb3f899d4c68d6eb3baa516f74639cc838bbd34d9700ed'
          AND 'bd7e5c9e57c43a3963da3d49762f9610bf643412a61b8b26d44efabf46d42175'=(
              SELECT encode(sha256(convert_to(string_agg(edge.username,chr(10)
                 ORDER BY edge.username COLLATE pg_catalog."C"),'UTF8')),'hex')
              FROM public.analysis_v2_relationship_rows edge
              WHERE (edge.request_id,edge.job_key,edge.side)=(s.request_id,s.job_key,s.side)
          ));
$$;

CREATE FUNCTION public.earlybird_basic_1850_shortfall_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.earlybird_basic_1850_recovery_dispatch(p_request)
       AND public.earlybird_basic_1850_approved_shortfall(p_request)
       AND public.earlybird_exhausted_basic_follower_pair_ready(p_request)
       AND public.earlybird_basic_1850_following_checkpoint(p_request)
       AND (SELECT count(*) FROM public.earlybird_basic_1850_official_followers(p_request))=1
       AND EXISTS (
          SELECT FROM public.analysis_requests r
          JOIN public.earlybird_fulfillments f ON f.request_id=r.id
          JOIN public.paid_result_email_recipients e ON e.order_id=f.order_id
          WHERE r.id=p_request AND (r.status,f.status)=('processing','analysis_in_progress')
            AND f.capacity_acquired_at IS NOT NULL AND e.expires_at>statement_timestamp()
       );
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_basic_1850_shortfall_request(uuid,integer,integer),
    public.analysis_v2_basic_1850_coverage_exception(uuid,text,text,text,integer,integer),
    public.earlybird_basic_1850_recovery_dispatch(uuid),public.earlybird_basic_1850_approved_shortfall(uuid),
    public.earlybird_basic_1850_official_followers(uuid),public.earlybird_basic_1850_following_checkpoint(uuid),
    public.earlybird_basic_1850_shortfall_ready(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.analysis_v2_basic_1850_shortfall_request(uuid,integer,integer),
    public.analysis_v2_basic_1850_coverage_exception(uuid,text,text,text,integer,integer) TO service_role;

-- The prior constraints imply these two for existing rows.
ALTER TABLE public.analysis_v2_relationship_sides
    DROP CONSTRAINT analysis_v2_relationship_sides_count_check,
    ADD CONSTRAINT analysis_v2_relationship_sides_count_check CHECK (
        declared_count BETWEEN 0 AND 1200
        AND collected_count BETWEEN 0 AND declared_count
        AND (
            (declared_count=0 AND collected_count=0 AND coverage_bps=10000)
            OR (
                declared_count>0
                AND (collected_count*100>=declared_count*99
                    OR public.analysis_v2_basic_0251_coverage_exception(
                        request_id,side,provider,provider_run_id,declared_count,collected_count)
                    OR public.analysis_v2_basic_1850_coverage_exception(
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
            OR ((plan_id,following_declared,following_collected)=('basic',343,341)
                AND public.analysis_v2_basic_1850_shortfall_request(request_id,followers_declared,followers_collected))
        )
        AND ((following_declared=0 AND following_collected=0)
            OR following_collected*100>=following_declared*99)
    ) NOT VALID;

DO $migration$
DECLARE
    context_call constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    checkpoint_call constant text:='public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)';
    freeze_call constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    side_json_call constant text:='public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)';
    finalize_call constant text:='public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)';
    result_json_call constant text:='public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)';
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (context_call,
         $old$THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key = 'track:relationships:collect' AND EXISTS (
            SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope$old$,
         $new$THEN 'ready' ELSE 'blocked' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
              AND public.earlybird_basic_1850_shortfall_ready(p_request_id)
            THEN '{"paidBasic1850FollowerWaiver":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN p_job_key = 'track:relationships:collect' AND EXISTS (
            SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope$new$),
        (reserve_call,
         $old$    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_0251_gen4(p_request_id) THEN$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_1850_approved_shortfall(p_request_id) THEN
        -- Native rebind may use only this locked, settled row. No fresh start
        -- or fallback is eligible, even if a stored dataset drifts.
        PERFORM FROM public.earlybird_basic_1850_official_followers(p_request_id) retained
        JOIN public.analysis_v2_provider_runs stored
          ON (stored.request_id,stored.job_key,stored.operation_key,stored.input_hash,stored.run_id)
           =(p_request_id,p_job_key,retained.operation_key,retained.input_hash,retained.run_id)
        WHERE p_job_key='track:relationships:collect'
          AND (p_operation_key,p_input_hash,p_max_charge_usd)=(retained.operation_key,retained.input_hash,retained.charge_cap)
          AND (p_logical_provider,p_actor_id,p_credential_slot)
              =('apify','apify/instagram-followers-following-scraper','secondary')
          AND public.earlybird_basic_1850_shortfall_ready(p_request_id)
        FOR UPDATE OF stored;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1850_NEW_RELATIONSHIP_RUN_FORBIDDEN'; END IF;
    END IF;
    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_0251_gen4(p_request_id) THEN$new$),
        (checkpoint_call,
         $old$                    FROM jsonb_array_elements(p_rows) e(value))
           ),false)
       ) THEN$old$,
         $new$                    FROM jsonb_array_elements(p_rows) e(value))
           ),false)
           AND NOT coalesce((
              public.analysis_v2_basic_1850_coverage_exception(
                  p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
              AND public.earlybird_basic_1850_shortfall_ready(p_request_id)
              AND EXISTS (SELECT FROM public.earlybird_basic_1850_official_followers(p_request_id) retained
                    WHERE (retained.operation_key,retained.input_hash,retained.run_id)
                          =(p_provider_operation_key,p_input_hash,p_provider_run_id))
              AND 'bb2ba1d811af595a9efe2024dac2a63811eb83940bc33476e7563cbe1c91a045'=(
                    SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                        ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                    FROM jsonb_array_elements(p_rows) e(value))
           ),false)
       ) THEN$new$),
        (freeze_call,
         $old$    v_excluded_username := v_request.excluded_instagram_id;$old$,
         $new$    IF public.earlybird_basic_1850_recovery_dispatch(p_request_id) AND (
        NOT public.earlybird_basic_1850_shortfall_ready(p_request_id)
        OR NOT EXISTS (SELECT FROM public.earlybird_basic_1850_official_followers(p_request_id) retained
             WHERE (retained.operation_key,retained.input_hash,retained.run_id)
                =(v_followers.provider_operation_key,v_followers.input_hash,v_followers.provider_run_id))
        OR (v_followers.declared_count,v_followers.collected_count,v_followers.job_claim_token)
                IS DISTINCT FROM (193,191,p_claim_token)
    ) THEN RAISE EXCEPTION 'PAID_BASIC_1850_RETAINED_RELATIONSHIPS_NOT_VERIFIED'; END IF;
    v_excluded_username := v_request.excluded_instagram_id;$new$),
        (side_json_call,
         $old$THEN '{"paidBasic0251RetainedPair":true}'::jsonb ELSE '{}'::jsonb END;$old$,
         $new$THEN '{"paidBasic0251RetainedPair":true}'::jsonb
       WHEN public.analysis_v2_basic_1850_coverage_exception(
            p_side.request_id,p_side.side,p_side.provider,p_side.provider_run_id,p_side.declared_count,p_side.collected_count)
          AND public.earlybird_basic_1850_approved_shortfall(p_side.request_id)
       THEN '{"paidBasic1850FollowerWaiver":true}'::jsonb ELSE '{}'::jsonb END;$new$),
        (finalize_call,
         $old$              AND public.earlybird_basic_0251_approved_shortfall(p_request_id)
            ),false))$old$,
         $new$              AND public.earlybird_basic_0251_approved_shortfall(p_request_id)
            ),false)
            AND NOT coalesce((
              public.analysis_v2_basic_1850_coverage_exception(p_request_id,v_followers.side,
                  v_followers.provider,v_followers.provider_run_id,v_followers.declared_count,v_followers.collected_count)
              AND (v_following.declared_count,v_following.collected_count)=(343,341)
              AND public.earlybird_basic_1850_recovery_dispatch(p_request_id)
              AND public.earlybird_basic_1850_approved_shortfall(p_request_id)
            ),false))$new$),
        (result_json_call,
         $old$        ) || CASE WHEN (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',357,356)
                AND public.analysis_v2_basic_0251_shortfall_request(
                    p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)$old$,
         $new$        ) || CASE WHEN (
              (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',357,356)
                AND public.analysis_v2_basic_0251_shortfall_request(
                    p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
            ) OR (
              (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',343,341)
                AND public.analysis_v2_basic_1850_shortfall_request(
                    p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
            )$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1850_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(body,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;
COMMIT;
