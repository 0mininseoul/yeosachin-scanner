BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- One Basic order (paid 2026-12-07 18:43 KST) stopped at relationship collection. Both paid
-- Actors returned the same 193 of 209 following accounts, and the target went private before
-- the Coregent fallback ran. The operator accepted the saved primary list for this order only.
-- The request, the adopted run, the provider key and the exact account list are pinned.
CREATE FUNCTION public.analysis_v2_basic_1843_shortfall_counts(p_request uuid,p_declared integer,p_collected integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_declared,p_collected)=(209,193)
        AND encode(sha256(convert_to(p_request::text,'UTF8')),'hex')=
            'dea387e12ff947277679363cdb53c44b9d963795b16d365d2512bf1019a6d2f2',false);
$$;

CREATE FUNCTION public.analysis_v2_basic_1843_shortfall_side(
    p_request uuid,p_side text,p_provider text,p_run text,p_declared integer,p_collected integer
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
    SELECT coalesce((p_side,p_provider)=('following','apify')
        AND encode(sha256(convert_to(p_run,'UTF8')),'hex')=
            '57b9806941a893cd8a2c7cf137816214b0adb8f7d275443626bc5f552da343bb'
        AND public.analysis_v2_basic_1843_shortfall_counts(p_request,p_declared,p_collected),false);
$$;

-- The approval exists only after the operator resume below wrote its sealed marker.
CREATE FUNCTION public.earlybird_basic_1843_shortfall_approved(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT public.analysis_v2_basic_1843_shortfall_counts(p_request,209,193)
       AND EXISTS (
           SELECT FROM public.maintenance_jobs m
           WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',encode(sha256(convert_to(
                 'paid-basic-1843-following-shortfall:v1'||chr(10)||p_request::text,'UTF8')),'hex'))
             AND m.payload->>'operation'='paid_basic_1843_following_shortfall'
             AND m.payload->'approval'=jsonb_build_object('followers_declared',204,'followers_collected',204,
                 'following_declared',209,'following_collected',193,
                 'following_membership_sha256','6bae510abb3e5949f49c1507a5ecf31c2c4187863cec7577ee16ea68892bf0f0')
             AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
       );
$$;

-- Operator-only: reopen the failed relationship job of this one request in place. Nothing is
-- collected again: both lists are adopted Datasets and new relationship runs are refused.
CREATE FUNCTION public.resume_paid_basic_1843_following_shortfall_v1(p_request uuid,p_absent_task_hash text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    capacity integer;
    seal text;
    marker jsonb;
    next_tracks jsonb;
    track text;
    now_at timestamptz:=clock_timestamp();
    relationship_job constant text:='track:relationships:collect';
    terminal_code constant text:='SCRAPING_INCOMPLETE_ERROR';
    original_failure_hash constant text:='a0597b01dac4b2c7e8eaf478f7c40e75703bd45a9e24bb17fef5d0a266472efa';
    original_cleanup_hash constant text:='e472f9325268da5ceb50710264170a9addc1fb756b42f4a9f179db229dc90e4d';
BEGIN
    IF p_request IS NULL OR p_absent_task_hash IS DISTINCT FROM
        'b8c983936013b80cfa1fef83ca04d16cff2af2d2f040e5ab1b33d5c4ed9f2a20'
       OR NOT public.analysis_v2_basic_1843_shortfall_counts(p_request,209,193) THEN RETURN 'blocked'; END IF;
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p WHERE p.singleton FOR UPDATE NOWAIT;
    IF coalesce(capacity,0)<=0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.result_request_id=p_request
        AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('analysis_in_progress','basic',3900,3900)
        AND (o.target_followers_count,o.target_following_count,o.concierge_apify_credential_slot)=(204,209,'secondary')
        AND o.paid_at>=timestamptz '2026-12-07 18:43:21+09' AND o.paid_at<timestamptz '2026-12-07 18:43:22+09'
        FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-1843-following-shortfall:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN
        RETURN 'already_resumed';
    END IF;
    SELECT * INTO fulfillment FROM public.earlybird_fulfillments f
        WHERE (f.order_id,f.request_id,f.status)=(paid.id,p_request,'manual_review')
          AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    -- Proves an accepted unrefunded payment, an active buyer, a failed production v2 request,
    -- and no published result or result email.
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR public.analysis_v2_recovery_retention_until(p_request) IS NULL
    THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,coalesce(fulfillment.capacity_queued_at,paid.paid_at),capacity) THEN
        RETURN 'waiting';
    END IF;
    PERFORM FROM public.analysis_preflights pf WHERE (pf.id,pf.user_id,pf.consumed_request_id,pf.admission_status)
        =(paid.preflight_id,paid.user_id,p_request,'ready')
        AND (pf.target_followers_count,pf.target_following_count)=(204,209) AND pf.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1','failed',terminal_code)
        AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot,r.relationship_coverage_policy)
            =('v2','production','basic','allow_missing_10_v1')
        FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)<>3
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request
           AND j.job_key IN ('coordinator:bootstrap','track:target-evidence:collect')
           AND (j.status,j.dispatch_state)=('completed','delivered') AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)<>2
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO job FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request,relationship_job)
        AND (j.status,j.dispatch_state,j.dispatch_generation,j.attempt_count,j.last_error_code)=('failed','delivered',1,1,terminal_code)
        AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
        AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
        AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_absent_task_hash;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f
        WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,relationship_job,job.input_hash,terminal_code)
        FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex') IS DISTINCT FROM original_failure_hash
        THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
        WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
        =(p_request,relationship_job,job.input_hash,failure.failed_claim_token,terminal_code) AND c.completed_at IS NOT NULL
        FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex') IS DISTINCT FROM original_cleanup_hash
       OR (SELECT count(*) FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id=p_request)<>1
        THEN RETURN 'blocked'; END IF;
    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed' FOR UPDATE NOWAIT;
    IF NOT FOUND OR jsonb_typeof(progress.tracks) IS DISTINCT FROM 'object'
       OR NOT (progress.tracks ?& ARRAY['relationshipAi','interactions','finalization']) THEN RETURN 'blocked'; END IF;

    -- The saved lists: followers already checkpointed from the adopted primary run, the following
    -- primary run still adopted, and no relationship result yet. Only the empty Coregent run is local.
    IF NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m
           WHERE (m.request_id,m.job_key)=(p_request,'track:target-evidence:collect'))
       OR EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m WHERE m.request_id=p_request)
       OR (SELECT count(*) FROM public.analysis_v2_relationship_sides s WHERE s.request_id=p_request)<>1
       OR NOT EXISTS (SELECT FROM public.analysis_v2_relationship_sides s
           WHERE (s.request_id,s.job_key,s.side,s.declared_count,s.collected_count,s.provider,s.provider_credential_slot)
               =(p_request,relationship_job,'followers',204,204,'apify','secondary')
             AND encode(sha256(convert_to(s.provider_run_id,'UTF8')),'hex')=
                 '0aeef0845ad92a1c1514b765a2cf8066ebd0d14c93e8c96191289818f0caa107')
       OR NOT EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
           WHERE (a.request_id,a.job_key,a.operation_key,a.destination_input_hash)=(p_request,relationship_job,
                 'relationship-following:7c1de5baf02f87fb5b383aae61098b38c97334f0fe596c4c88384f478f40c072',
                 '0db7e9590a9f7739d3afa3ad3e4ae560b66a3349eba72dde9c703925fd0d335d')
             AND encode(sha256(convert_to(a.source_run_id,'UTF8')),'hex')=
                 '57b9806941a893cd8a2c7cf137816214b0adb8f7d275443626bc5f552da343bb')
       OR (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id=p_request)<>1
       OR NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE (r.request_id,r.job_key,r.status,r.actor_id)
           =(p_request,relationship_job,'succeeded','coregent/instagram-followers-following-scraper')
           AND r.actual_usage_usd=0 AND r.usage_reconciled_at IS NOT NULL)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request
           AND l.state IN ('leased','quarantined') AND l.expires_at>now_at)
    THEN RETURN 'blocked'; END IF;

    marker:=jsonb_build_object('version',1,'operation','paid_basic_1843_following_shortfall',
        'approval',jsonb_build_object('followers_declared',204,'followers_collected',204,
            'following_declared',209,'following_collected',193,
            'following_membership_sha256','6bae510abb3e5949f49c1507a5ecf31c2c4187863cec7577ee16ea68892bf0f0'),
        'previousTaskHash',p_absent_task_hash,'priorError',terminal_code,'priorFailureAt',failure.created_at,
        'priorCleanupAt',cleanup.completed_at,'priorFailureHash',original_failure_hash,'priorCleanupHash',original_cleanup_hash);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
        VALUES ('rearm',seal,'succeeded',now_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',
        capacity_queued_at=coalesce(fulfillment.capacity_queued_at,paid.paid_at),capacity_acquired_at=now_at,
        capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,next_attempt_at=now_at,updated_at=now_at
        WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,completed_at=NULL,
        current_step='relationshipAi',progress_step='V2 analysis processing' WHERE id=p_request;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;
    next_tracks:=jsonb_set(progress.tracks,'{relationshipAi,state}','"running"');
    FOREACH track IN ARRAY ARRAY['interactions','finalization'] LOOP
        next_tracks:=jsonb_set(next_tracks,ARRAY[track,'state'],to_jsonb(CASE
            WHEN (next_tracks->track->>'done')::integer>0
                 AND (next_tracks->track->>'done')::integer=(next_tracks->track->>'total')::integer THEN 'completed'
            WHEN (next_tracks->track->>'done')::integer>0 THEN 'running' ELSE 'pending' END::text));
    END LOOP;
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,active_profile=NULL,eta_range=NULL,
        snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),updated_at=now_at
        WHERE request_id=p_request;
    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,recovery_not_before=now_at,updated_at=now_at
        WHERE (request_id,job_key)=(p_request,relationship_job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,relationship_job,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=2 AND d.dispatch_state='reserved') THEN
        RAISE EXCEPTION 'PAID_BASIC_1843_SHORTFALL_REARM_DISPATCH_DRIFT';
    END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_basic_1843_shortfall_counts(uuid,integer,integer),
    public.analysis_v2_basic_1843_shortfall_side(uuid,text,text,text,integer,integer),
    public.earlybird_basic_1843_shortfall_approved(uuid),
    public.resume_paid_basic_1843_following_shortfall_v1(uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.analysis_v2_basic_1843_shortfall_counts(uuid,integer,integer),
    public.analysis_v2_basic_1843_shortfall_side(uuid,text,text,text,integer,integer) TO service_role;

ALTER TABLE public.analysis_v2_relationship_sides
    DROP CONSTRAINT analysis_v2_relationship_sides_count_check,
    ADD CONSTRAINT analysis_v2_relationship_sides_count_check CHECK (
        declared_count BETWEEN 0 AND 1200 AND collected_count BETWEEN 0 AND declared_count AND (
            (declared_count=0 AND collected_count=0 AND coverage_bps=10000)
            OR (declared_count>0 AND coverage_bps=(collected_count::integer*10000)/declared_count AND (
                public.analysis_v2_relationship_coverage_met(relationship_coverage_policy,declared_count,collected_count)
                OR (relationship_coverage_policy IS NULL AND (
                    public.analysis_v2_basic_0251_coverage_exception(request_id,side,provider,provider_run_id,declared_count,collected_count)
                    OR public.analysis_v2_basic_1850_coverage_exception(request_id,side,provider,provider_run_id,declared_count,collected_count)
                ))
                OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND (
                    public.analysis_v2_standard_1053_union_side(request_id,side,provider,provider_run_id,declared_count,collected_count)
                    OR public.analysis_v2_plus_1037_union_side(request_id,side,provider,provider_run_id,declared_count,collected_count)
                    OR public.analysis_v2_basic_1843_shortfall_side(request_id,side,provider,provider_run_id,declared_count,collected_count)
                ))
            ))
        )
    ) NOT VALID;

ALTER TABLE public.analysis_v2_result_summaries
    DROP CONSTRAINT analysis_v2_result_summary_coverage_check,
    ADD CONSTRAINT analysis_v2_result_summary_coverage_check CHECK (
        followers_declared BETWEEN 0 AND 1200 AND followers_collected BETWEEN 0 AND followers_declared
        AND following_declared BETWEEN 0 AND 1200 AND following_collected BETWEEN 0 AND following_declared AND (
            public.analysis_v2_relationship_coverage_met(relationship_coverage_policy,followers_declared,followers_collected)
            OR (relationship_coverage_policy IS NULL AND (
                ((plan_id,following_declared,following_collected)=('basic',357,356)
                   AND public.analysis_v2_basic_0251_shortfall_request(request_id,followers_declared,followers_collected))
                OR ((plan_id,following_declared,following_collected)=('basic',343,341)
                   AND public.analysis_v2_basic_1850_shortfall_request(request_id,followers_declared,followers_collected))
            ))
            OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND (plan_id,following_declared,following_collected)=('standard',318,315)
                AND public.analysis_v2_standard_1053_union_counts(request_id,followers_declared,followers_collected))
            OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND (plan_id,following_declared,following_collected)=('plus',340,339)
                AND public.analysis_v2_plus_1037_union_counts(request_id,followers_declared,followers_collected))
        )
        AND (public.analysis_v2_relationship_coverage_met(relationship_coverage_policy,following_declared,following_collected)
            OR (relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1' AND (plan_id,followers_declared,followers_collected)=('basic',204,204)
                AND public.analysis_v2_basic_1843_shortfall_counts(request_id,following_declared,following_collected)))
    ) NOT VALID;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        ) THEN '{"paidStandardRetainedAbortedProfile":true}'::jsonb ELSE '{}'::jsonb END;$old$,
         $new$        ) THEN '{"paidStandardRetainedAbortedProfile":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_1843_shortfall_approved(p_request_id)
            THEN '{"paidBasic1843FollowingShortfall":true}'::jsonb ELSE '{}'::jsonb END;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_NEW_RUN_FORBIDDEN'; END IF;$old$,
         $new$    THEN RAISE EXCEPTION 'PAID_BASIC_RETAINED_TOLERANCE_NEW_RUN_FORBIDDEN'; END IF;
    IF p_job_key='track:relationships:collect'
       AND public.earlybird_basic_1843_shortfall_approved(p_request_id)
    THEN RAISE EXCEPTION 'PAID_BASIC_1843_SHORTFALL_NEW_RUN_FORBIDDEN'; END IF;$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)$old$,
         $new$           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
           AND NOT coalesce((
              public.analysis_v2_basic_1843_shortfall_side(
                  p_request_id,p_side,p_provider,p_provider_run_id,p_declared_count,v_collected_count)
              AND v_request.relationship_coverage_policy='allow_missing_10_v1'
              AND public.earlybird_basic_1843_shortfall_approved(p_request_id)
              AND (p_provider_operation_key,p_input_hash)=(
                  'relationship-following:7c1de5baf02f87fb5b383aae61098b38c97334f0fe596c4c88384f478f40c072',
                  '0db7e9590a9f7739d3afa3ad3e4ae560b66a3349eba72dde9c703925fd0d335d')
              AND '6bae510abb3e5949f49c1507a5ecf31c2c4187863cec7577ee16ea68892bf0f0'=(
                    SELECT encode(sha256(convert_to(string_agg(e.value->>'username',chr(10)
                        ORDER BY (e.value->>'username') COLLATE pg_catalog."C"),'UTF8')),'hex')
                    FROM jsonb_array_elements(p_rows) e(value))
           ),false)$new$),
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$old$,
         $new$                 WHEN public.analysis_v2_basic_1843_shortfall_side(p_side.request_id,p_side.side,p_side.provider,
                     p_side.provider_run_id,p_side.declared_count,p_side.collected_count)
                    AND p_side.relationship_coverage_policy IS NOT DISTINCT FROM 'allow_missing_10_v1'
                    AND public.earlybird_basic_1843_shortfall_approved(p_side.request_id)
                 THEN '{"paidBasic1843FollowingShortfall":true}'::jsonb
                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)
            AND NOT coalesce((public.analysis_v2_basic_1843_shortfall_side(p_request_id,v_following.side,v_following.provider,
                    v_following.provider_run_id,v_following.declared_count,v_following.collected_count)
                AND (v_followers.declared_count,v_followers.collected_count)=(204,204)
                AND v_request.relationship_coverage_policy='allow_missing_10_v1'
                AND public.earlybird_basic_1843_shortfall_approved(p_request_id)),false))$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$        ) || public.analysis_v2_relationship_coverage_policy_json(p_summary.relationship_coverage_policy),
        'detectedMutuals'$old$,
         $new$        ) || public.analysis_v2_relationship_coverage_policy_json(p_summary.relationship_coverage_policy)
          || CASE WHEN (p_summary.plan_id,p_summary.relationship_coverage_policy,
                     p_summary.followers_declared,p_summary.followers_collected)=('basic','allow_missing_10_v1',204,204)
                    AND public.analysis_v2_basic_1843_shortfall_counts(
                        p_summary.request_id,p_summary.following_declared,p_summary.following_collected)
                    AND public.earlybird_basic_1843_shortfall_approved(p_summary.request_id)
                 THEN '{"coverageWaiver":"approved_following_shortfall"}'::jsonb ELSE '{}'::jsonb END,
        'detectedMutuals'$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)
                         OR ((published_summary.plan_id,published_summary.relationship_coverage_policy,
                              bundle.followers_declared,bundle.followers_collected)=('basic','allow_missing_10_v1',204,204)
                            AND public.analysis_v2_basic_1843_shortfall_counts(
                                published_summary.request_id,bundle.following_declared,bundle.following_collected)
                            AND public.earlybird_basic_1843_shortfall_approved(published_summary.request_id)))$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1843_SHORTFALL_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
