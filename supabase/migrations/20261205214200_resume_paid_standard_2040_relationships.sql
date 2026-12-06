BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_standard_2040_relationship_marker_key(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-standard-2040-relationships-rearm-v1:'||p_request::text,'UTF8')),'hex');
$$;

-- Previous aborted receipts remain terminal. Their settled cost is evidence
-- of past work, rather than permission to checkpoint an unverified Dataset.
CREATE FUNCTION public.paid_standard_2040_aborted_relationship_sha(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(r) ORDER BY r.operation_key)::text,'UTF8')),'hex')
    FROM public.analysis_v2_provider_runs r
    WHERE (r.request_id,r.job_key,r.status,r.logical_provider)=
          (p_request,'track:relationships:collect','aborted','apify')
      AND split_part(r.operation_key,':',1) IN ('relationship-followers','relationship-following')
      AND r.run_id IS NOT NULL AND r.run_started_at IS NOT NULL AND r.terminalized_at IS NOT NULL
      AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL
    HAVING count(*)=2 AND count(DISTINCT split_part(r.operation_key,':',1))=2;
$$;

CREATE FUNCTION public.paid_standard_2040_relationship_target_sha(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    -- The DAG input and the saved interaction evidence have separate hash domains.
    SELECT encode(sha256(convert_to(jsonb_build_array(j.completion_token,j.input_hash,m.input_hash,m.result_hash,
           p.profile_snapshot->'latestPosts')::text,'UTF8')),'hex')
    FROM public.earlybird_orders o
    JOIN public.analysis_preflights preflight ON preflight.id=o.preflight_id
    JOIN public.analysis_requests r ON r.id=p_request
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(r.id,'track:target-evidence:collect')
    JOIN public.analysis_v2_target_evidence_manifests m ON (m.request_id,m.job_key,m.target_username)
         =(j.request_id,j.job_key,o.target_instagram_id)
    JOIN public.analysis_v2_profile_fetch_outcomes p ON (p.request_id,p.job_key,p.attempt,p.ordinal,p.username)
         =(j.request_id,j.job_key,'fallback',1,o.target_instagram_id)
    WHERE o.id=public.paid_standard_2040_target_order(p_request)
      AND public.paid_standard_2040_target_mode(p_request) IN ('archive','repair')
      AND (preflight.target_followers_count,preflight.target_following_count,r.relationship_coverage_policy)
          =(523,328,'allow_missing_10_v1')
      AND (j.status,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=('completed',2,'paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.completion_token=m.job_claim_token
      AND p.status='success' AND p.source='apify'
      AND (p.profile_snapshot->>'username',p.profile_snapshot->>'isPrivate',p.profile_snapshot->>'postsCount')
          =(o.target_instagram_id,'false','2')
      AND CASE WHEN jsonb_typeof(p.profile_snapshot->'latestPosts')='array'
               THEN jsonb_array_length(p.profile_snapshot->'latestPosts')=2 ELSE false END
      AND (SELECT count(*)=2 AND count(DISTINCT post->>'id')=2
           AND count(DISTINCT lower(post->>'shortCode'))=2
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.profile_snapshot->'latestPosts')='array'
                THEN p.profile_snapshot->'latestPosts' ELSE '[]'::jsonb END) post
           WHERE coalesce(post->>'id','')<>'' AND post->>'shortCode'~'^[A-Za-z0-9_-]{5,64}$');
$$;

CREATE FUNCTION public.paid_standard_2040_relationship_bindings(p_request uuid)
RETURNS TABLE(side text,declared integer,minimum integer,max_charge numeric,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT scope.side,scope.declared,scope.minimum,scope.cap,key.operation_key,key.input_hash
    FROM public.earlybird_orders o
    CROSS JOIN (VALUES ('followers',523,513,1.046::numeric),('following',328,318,0.656::numeric))
       scope(side,declared,minimum,cap)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        o.target_instagram_id,scope.side,scope.declared,'standard','relationship-paid-standard-2040-official-v1') key
    WHERE o.id=public.paid_standard_2040_target_order(p_request);
$$;

CREATE FUNCTION public.paid_standard_2040_relationship_claim(p_request uuid,p_claim uuid,p_job_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.maintenance_jobs m
        JOIN public.analysis_requests r ON (r.id,r.status)=(p_request,'processing')
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status,j.lease_token)
           =(r.id,'track:relationships:collect','processing',p_claim)
        WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_standard_2040_relationship_marker_key(p_request),'succeeded')
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
          AND m.payload->>'targetEvidenceSha'=public.paid_standard_2040_relationship_target_sha(p_request)
          AND m.payload->>'previousLedgerSha'=public.paid_standard_2040_aborted_relationship_sha(p_request)
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version,j.claim_workload_role,j.claim_contract_version)
              =(2,'paid',2,'paid',2)
          AND (p_job_hash IS NULL OR j.input_hash=p_job_hash)
          AND j.lease_expires_at>clock_timestamp()
    );
$$;

CREATE FUNCTION public.resume_paid_standard_2040_relationships_v1(
    p_request uuid,p_prior_task_sha text,p_target_evidence_sha text,p_aborted_ledger_sha text
) RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid_id uuid;
    old_job public.analysis_pipeline_jobs%ROWTYPE;
    marker jsonb;
    marker_key text;
BEGIN
    IF p_request IS NULL OR coalesce(p_prior_task_sha,'') !~ '^[a-f0-9]{64}$'
       OR coalesce(p_target_evidence_sha,'') !~ '^[a-f0-9]{64}$'
       OR coalesce(p_aborted_ledger_sha,'') !~ '^[a-f0-9]{64}$'
    THEN RETURN 'blocked'; END IF;

    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    marker_key:=public.paid_standard_2040_relationship_marker_key(p_request);
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',marker_key))
    THEN RETURN 'already_resumed'; END IF;

    paid_id:=public.paid_standard_2040_target_order(p_request);
    PERFORM FROM public.earlybird_orders o
      JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
      JOIN public.analysis_requests r ON (r.id,r.status)=(p_request,'processing')
    WHERE o.id=paid_id AND f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF public.paid_standard_2040_relationship_target_sha(p_request) IS DISTINCT FROM p_target_evidence_sha
       OR public.paid_standard_2040_aborted_relationship_sha(p_request) IS DISTINCT FROM p_aborted_ledger_sha
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_sides b WHERE b.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_rows b WHERE b.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid_id)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id=p_request AND c.completed_at IS NULL)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR (SELECT count(*) FROM public.analysis_v2_provider_runs r
           WHERE (r.request_id,r.job_key)=(p_request,'track:relationships:collect'))<>2
    THEN RETURN 'blocked'; END IF;

    SELECT j.* INTO old_job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.attempt_count)
        =(p_request,'track:relationships:collect','cancelled','delivered',1,1)
      AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_prior_task_sha
      AND EXISTS (
        SELECT FROM public.maintenance_jobs m
        WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_standard_2040_target_marker_key(p_request),'succeeded')
          AND m.payload->>'relationshipTaskHash'=p_prior_task_sha
      )
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    marker:=jsonb_build_object('version',1,'priorTaskSha',p_prior_task_sha,
        'targetEvidenceSha',p_target_evidence_sha,'previousLedgerSha',p_aborted_ledger_sha);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES('rearm',marker_key,'succeeded',clock_timestamp(),marker,
           encode(sha256(convert_to(marker::text,'UTF8')),'hex'));

    UPDATE public.analysis_pipeline_jobs j
    SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (j.request_id,j.job_key)=(p_request,old_job.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,old_job.job_key,
        old_job.dispatch_generation,old_job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) result
        WHERE result.rearmed AND result.dispatch_generation=2 AND result.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_RELATIONSHIP_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

DO $migration$
DECLARE
    change record;
    body text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$CASE WHEN public.paid_standard_2040_target_mode(p_request_id)='blocked' THEN 'blocked' ELSE 'waiting_target' END)$old$,
         $new$CASE
                    WHEN public.paid_standard_2040_target_mode(p_request_id)='blocked' THEN 'blocked'
                    WHEN public.paid_standard_2040_relationship_claim(p_request_id,p_claim_token,p_job_input_hash) THEN 'relationships'
                    WHEN EXISTS (SELECT FROM public.maintenance_jobs m
                        WHERE (m.kind,m.target_key_hash)=('rearm',public.paid_standard_2040_relationship_marker_key(p_request_id)))
                    THEN 'blocked' ELSE 'waiting_target' END)$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF p_job_key='track:relationships:collect'
       AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN
        IF NOT public.paid_standard_2040_relationship_claim(p_request_id,p_claim_token,NULL)
           OR (p_logical_provider,p_actor_id,p_credential_slot) IS DISTINCT FROM
               ('apify','apify/instagram-followers-following-scraper','secondary')
           OR NOT EXISTS (
                SELECT FROM public.paid_standard_2040_relationship_bindings(p_request_id) expected
                WHERE (expected.operation_key,expected.input_hash,expected.max_charge)=(p_operation_key,p_input_hash,p_max_charge_usd)
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_2040_RELATIONSHIP_RESERVATION_FORBIDDEN'; END IF;
    ELSIF p_job_key='track:target-evidence:collect'
       AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN$new$),
        ('public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)',
         $old$    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy$old$,
         $new$    IF public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN
        IF NOT public.paid_standard_2040_relationship_claim(p_request_id,p_claim_token,p_job_input_hash)
           OR (SELECT count(*) FROM public.paid_standard_2040_relationship_bindings(p_request_id) b
               JOIN public.analysis_v2_relationship_sides s ON
                  (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash,s.declared_count,s.job_claim_token)
                  =(p_request_id,p_job_key,b.side,b.operation_key,b.input_hash,b.declared,p_claim_token)
               JOIN public.analysis_v2_provider_runs r ON
                  (r.request_id,r.job_key,r.operation_key,r.input_hash,r.run_id,r.max_charge_usd)
                  =(p_request_id,p_job_key,b.operation_key,b.input_hash,s.provider_run_id,b.max_charge)
               WHERE (s.source_status,s.provider,s.provider_credential_slot,s.relationship_coverage_policy)
                    =('collected','apify','secondary','allow_missing_10_v1')
                 AND s.collected_count BETWEEN b.minimum AND b.declared AND s.completed_at IS NOT NULL
                 AND (r.status,r.logical_provider,r.actor_id,r.credential_slot)
                    =('succeeded','apify','apify/instagram-followers-following-scraper','secondary')
                 AND r.actual_usage_usd BETWEEN 0 AND r.max_charge_usd AND r.usage_reconciled_at IS NOT NULL
                 AND r.run_started_at IS NOT NULL AND r.terminalized_at IS NOT NULL)<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_2040_RELATIONSHIP_PAIR_UNPROVEN'; END IF;
    END IF;

    IF v_followers.relationship_coverage_policy IS DISTINCT FROM v_request.relationship_coverage_policy$new$)
    ) AS changes(signature,original,replacement)
    LOOP
        body:=pg_get_functiondef(change.signature::regprocedure);
        IF cardinality(string_to_array(body,change.original))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_2040_RELATIONSHIP_ROUTINE_DRIFT %',change.signature; END IF;
        EXECUTE replace(body,change.original,change.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_standard_2040_relationship_marker_key(uuid),
    public.paid_standard_2040_aborted_relationship_sha(uuid),public.paid_standard_2040_relationship_target_sha(uuid),
    public.paid_standard_2040_relationship_bindings(uuid),public.paid_standard_2040_relationship_claim(uuid,uuid,text),
    public.resume_paid_standard_2040_relationships_v1(uuid,text,text,text)
    FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
