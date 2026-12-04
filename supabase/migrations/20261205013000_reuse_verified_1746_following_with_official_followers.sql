BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_basic_1746_coregent_receipts(p_request uuid)
RETURNS TABLE(side text, operation_key text, input_hash text, run_id text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT expected.side,binding.operation_key,binding.input_hash,r.run_id
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES
        ('followers',113,0.24125,0.110,'534c5ceca908fe868797f7231f99a6ceef195bcd50c278ef55ce5909046a8798'),
        ('following',295,0.46875,0.293,'5a5f04855fbebb1bde54d9192fdc840233412c5908e963bf78c5447925742859')
    ) expected(side,declared,cap,actual,digest)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,expected.side,expected.declared,'basic','relationship-coregent-'||expected.side||'-v1'
    ) binding
    JOIN public.analysis_v2_provider_runs r ON (r.request_id,r.job_key,r.operation_key,r.input_hash)
        =(p_request,'track:relationships:collect',binding.operation_key,binding.input_hash)
    WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request)
      AND o.paid_at>=timestamptz '2026-12-02 17:46:48+09' AND o.paid_at<timestamptz '2026-12-02 17:46:49+09'
      AND (r.logical_provider,r.actor_id,r.credential_slot,r.status,r.max_charge_usd,r.actual_usage_usd)
          =('apify','coregent/instagram-followers-following-scraper','secondary','succeeded',expected.cap,expected.actual)
      AND r.run_started_at IS NOT NULL AND r.terminalized_at IS NOT NULL AND r.usage_reconciled_at IS NOT NULL
      AND encode(sha256(convert_to(r.run_id,'UTF8')),'hex')=expected.digest;
$$;

CREATE FUNCTION public.earlybird_basic_1746_official_followers(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
        WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request)
          AND o.paid_at>=timestamptz '2026-12-02 17:46:48+09' AND o.paid_at<timestamptz '2026-12-02 17:46:49+09'
          AND j.dispatch_generation>=2
    );
$$;

CREATE FUNCTION public.earlybird_basic_1746_official_followers_proven(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
        JOIN public.maintenance_jobs archive ON archive.kind='rearm' AND archive.state='succeeded'
          AND archive.target_key_hash=encode(sha256(convert_to('basic_1746_official_followers:'||p_request::text,'UTF8')),'hex')
          AND archive.content_hash=encode(sha256(convert_to(archive.payload::text,'UTF8')),'hex')
        WHERE o.id=public.earlybird_basic_coregent_dual_order(p_request)
          AND public.earlybird_basic_1746_official_followers(p_request)
          AND j.dispatch_generation>=2 AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
          AND archive.payload->>'archive_operation'='basic_1746_official_followers'
          AND archive.payload->>'old_task_sha256'='7a499bd48a3c88ff0bb5b8a780dfeb3bae1101399a30f409fc81967e271fafef'
          AND archive.payload->>'following_membership_sha256'='2a397ad4ce7041ca7afe17ae6565a229e801e09642ab400119b3e839fe386113'
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=o.id AND e.expires_at>statement_timestamp())
          AND 2=(SELECT count(*) FROM public.earlybird_basic_1746_coregent_receipts(p_request))
    );
$$;

CREATE FUNCTION public.earlybird_basic_1746_following_checkpoint(p_request uuid,p_claim uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_1746_coregent_receipts(p_request) retained
        JOIN public.analysis_v2_relationship_sides s
          ON (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.provider_run_id)
             =(p_request,'track:relationships:collect',retained.side,retained.operation_key,retained.input_hash,retained.run_id)
        WHERE retained.side='following' AND s.job_claim_token=p_claim AND s.completed_at IS NOT NULL
          AND (s.declared_count,s.collected_count,s.source_status,s.provider,s.provider_credential_slot)
              =(295,293,'collected','apify','secondary')
          AND EXISTS (
              SELECT FROM public.analysis_v2_relationship_rows row_data
              WHERE (row_data.request_id,row_data.job_key,row_data.side)=(s.request_id,s.job_key,s.side)
              HAVING count(*)=293 AND encode(sha256(convert_to(
                 string_agg(lower(row_data.username),chr(10) ORDER BY lower(row_data.username) COLLATE pg_catalog."C"),'UTF8')),'hex')
                 ='2a397ad4ce7041ca7afe17ae6565a229e801e09642ab400119b3e839fe386113'
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_1746_coregent_receipts(uuid),
    public.earlybird_basic_1746_official_followers(uuid),public.earlybird_basic_1746_official_followers_proven(uuid),
    public.earlybird_basic_1746_following_checkpoint(uuid,uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    bind_call constant text:='public.earlybird_basic_coregent_dual_bindings(uuid)';
    context_call constant text:='public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)';
    reserve_call constant text:='public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    freeze_call constant text:='public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)';
    actor_case constant text:=$old$CASE WHEN binding.declared IN (50,380) AND binding.side='followers'$old$;
    actor_replacement constant text:=$new$CASE WHEN binding.side='followers' AND public.earlybird_basic_1746_official_followers(p_request_id)
                           THEN 'apify/instagram-followers-following-scraper'
                           WHEN binding.declared IN (50,380) AND binding.side='followers'$new$;
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (bind_call,
         $old$CASE WHEN spec.side='followers' AND public.earlybird_basic_0251_followers_gen3(p_request)$old$,
         $new$CASE WHEN spec.side='followers' AND public.earlybird_basic_1746_official_followers(p_request) THEN 0.226
                WHEN spec.side='followers' AND public.earlybird_basic_0251_followers_gen3(p_request)$new$),
        (bind_call,
         $old$CASE WHEN spec.checkout_followers IN (50,380) AND spec.side='followers'$old$,
         $new$CASE WHEN spec.side='followers' AND public.earlybird_basic_1746_official_followers(p_request)
                 THEN 'relationship-official-followers-recovery-v1'
                 WHEN spec.checkout_followers IN (50,380) AND spec.side='followers'$new$),
        (context_call,
         $old$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL$old$,
         $new$         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_1746_official_followers(p_request_id)
            THEN CASE WHEN public.earlybird_basic_1746_official_followers_proven(p_request_id)
                         AND public.earlybird_basic_coregent_dual_state(p_request_id)='ready'
                      THEN '{"paidBasic1746OfficialFollowers":true}'::jsonb
                      ELSE '{"paidBasicCoregentDual":"blocked"}'::jsonb END
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coderx_following_order(p_request_id) IS NOT NULL$new$),
        (reserve_call,
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF p_job_key='track:relationships:collect' AND public.earlybird_basic_1746_official_followers(p_request_id) THEN
        IF NOT public.earlybird_basic_1746_official_followers_proven(p_request_id)
        THEN RAISE EXCEPTION 'PAID_BASIC_1746_REARM_PROOF_REQUIRED'; END IF;
        IF p_operation_key LIKE 'relationship-following:%' THEN
            -- Rebind a settled run only. Missing data cannot start a new Actor.
            PERFORM FROM public.earlybird_basic_1746_coregent_receipts(p_request_id) retained
            JOIN public.analysis_v2_provider_runs r ON (r.request_id,r.job_key,r.operation_key,r.input_hash,r.run_id)
                =(p_request_id,p_job_key,retained.operation_key,retained.input_hash,retained.run_id)
            WHERE retained.side='following' AND (r.operation_key,r.input_hash)=(p_operation_key,p_input_hash)
            FOR UPDATE OF r;
            IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1746_FOLLOWING_REPLAY_ONLY'; END IF;
        ELSIF p_operation_key LIKE 'relationship-followers:%'
           AND NOT public.earlybird_basic_1746_following_checkpoint(p_request_id,p_claim_token)
        THEN RAISE EXCEPTION 'PAID_BASIC_1746_FOLLOWING_CHECKPOINT_REQUIRED'; END IF;
    END IF;
    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL THEN$new$),
        (reserve_call,actor_case,actor_replacement),
        (freeze_call,
         $old$    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND ($old$,
         $new$    IF public.earlybird_basic_1746_official_followers(p_request_id)
       AND (NOT public.earlybird_basic_1746_official_followers_proven(p_request_id)
            OR NOT public.earlybird_basic_1746_following_checkpoint(p_request_id,p_claim_token))
    THEN RAISE EXCEPTION 'PAID_BASIC_1746_FOLLOWING_CHECKPOINT_REQUIRED'; END IF;
    IF public.earlybird_basic_coregent_dual_order(p_request_id) IS NOT NULL AND ($new$),
        (freeze_call,actor_case,actor_replacement)
    ) AS patches(signature,before_text,after_text) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_1746_OFFICIAL_FOLLOWER_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(body,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
