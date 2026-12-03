BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Reconstruct the two original requests from the permanent score evidence
-- and this request's retained profile checkpoints. Only exact Actor inputs
-- with usage already settled can cover a current post.
CREATE FUNCTION public.earlybird_standard_reverse_like_sources(p_request_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH recovery AS MATERIALIZED (
        SELECT h.source_request_id, h.predecessor_request_id, lower(trim(o.target_instagram_id)) AS target
        FROM public.earlybird_standard_narrative_replays h
        JOIN public.earlybird_orders o ON (o.id,o.result_request_id) = (h.order_id,p_request_id)
        WHERE o.plan_id = 'standard' AND o.actual_amount_krw = 6900
          AND o.paid_at >= timestamptz '2026-12-02 16:36:20+09'
          AND o.paid_at < timestamptz '2026-12-02 16:36:21+09'
    ), sources AS (
        SELECT v.id, v.priority, r.target
        FROM recovery r
        CROSS JOIN LATERAL (VALUES (r.source_request_id,1), (r.predecessor_request_id,2)) v(id,priority)
    ), historical AS MATERIALIZED (
        SELECT s.id, s.priority, s.target, c.candidate_id,
            row_number() OVER (PARTITION BY s.id ORDER BY least(95::double precision,greatest(0::double precision,
                (c.risk_components->>'candidateToTargetLikes')::double precision
                + (c.risk_components->>'candidateToTargetComments')::double precision
                + (c.risk_components->>'candidateToTargetTagOrCaptionMention')::double precision
                + (c.risk_components->>'targetToCandidateTagOrCaptionMention')::double precision
                + (c.risk_components->>'recentMutual')::double precision
                + (c.risk_components->>'appearanceExposure')::double precision
            )) DESC, c.candidate_id COLLATE "C") AS rank
        FROM sources s JOIN public.analysis_order_audit_candidates c ON c.request_id = s.id
        WHERE c.version = (SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id = s.id)
          AND c.final_gender_output = 'female' AND c.pre_score IS NOT NULL
    ), shortlist AS MATERIALIZED (
        SELECT id,priority,target,candidate_id,rank FROM historical WHERE rank <= 10
        UNION ALL
        SELECT p_request_id,0,r.target,c.value->>'candidateId',(c.value->>'verificationShortlistRank')::int
        FROM recovery r JOIN public.analysis_v2_ai_scoring_stage_checkpoints s
          ON s.request_id = p_request_id AND s.stage_kind = 'screening'
        CROSS JOIN LATERAL jsonb_array_elements(s.payload->'candidates') c(value)
        WHERE c.value->>'verificationShortlistRank' IS NOT NULL
    ), profiles AS MATERIALIZED (
        SELECT x.value->>'candidateId' AS candidate_id, x.value->'profile' AS profile
        FROM public.analysis_v2_ai_scoring_stage_checkpoints s
        CROSS JOIN LATERAL jsonb_array_elements(s.payload->'outcomes') x(value)
        WHERE s.request_id = p_request_id AND s.stage_kind = 'profile_ai_batch'
    ), posts AS MATERIALIZED (
        SELECT s.*, 'https://www.instagram.com/' || CASE p.value->>'type' WHEN 'reel' THEN 'reel' ELSE 'p' END
            || '/' || (p.value->>'shortCode') || '/' AS url, (p.value->>'likesCount')::integer::text AS likes,
            (coalesce((p.value->>'likesCountHidden')::boolean,false) IS FALSE)::text AS known
        FROM shortlist s JOIN profiles x ON x.candidate_id = s.candidate_id
        CROSS JOIN LATERAL (
            SELECT y.value FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(x.profile->'latestPosts') = 'array' THEN x.profile->'latestPosts' ELSE '[]'::jsonb END
            ) y(value)
            ORDER BY (y.value->>'timestamp')::timestamptz DESC, (y.value->>'id') COLLATE "C" LIMIT 1
        ) p
        WHERE p.value->>'shortCode' ~ '^[A-Za-z0-9_-]{1,64}$'
          AND p.value->>'likesCount' ~ '^[0-9]{1,10}$'
    ), inputs AS (
        SELECT id,priority,target, array_agg(part.value ORDER BY rank,part.ordinal) AS parts,
            array_to_json(array_agg(candidate_id ORDER BY rank) FILTER (WHERE part.ordinal = 1))::text AS member_ids,
            jsonb_agg(url ORDER BY rank) FILTER (WHERE part.ordinal = 1) AS source_urls
        FROM posts
        CROSS JOIN LATERAL unnest(ARRAY[candidate_id,url,likes,known]) WITH ORDINALITY part(value,ordinal)
        GROUP BY id,priority,target
        HAVING count(*) = 40 AND count(DISTINCT url) = 10 AND count(DISTINCT candidate_id) = 10
    ), source_operations AS MATERIALIZED (
        SELECT i.priority, i.id, i.source_urls, key.operation_key, key.input_hash
        FROM inputs i
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'candidate-likers', ARRAY['candidate-likers-v3',i.target,'100'] || i.parts
        ) key
        WHERE i.priority = 0 OR (
            EXISTS (SELECT 1 FROM public.analysis_v2_dag_stage_manifests d
                WHERE d.request_id = i.id AND d.stage_kind = 'screening'
                AND d.shortlist_hash = encode(extensions.digest(
                    'analysis-v2-verification-shortlist-v1' || chr(10) || i.member_ids,'sha256'),'hex'))
            AND EXISTS (SELECT 1 FROM public.analysis_v2_provider_runs r
                WHERE r.request_id = i.id AND r.job_key = 'track:reverse-likes:collect'
                AND (r.operation_key,r.input_hash) = (key.operation_key,key.input_hash)
                AND r.status = 'succeeded' AND r.logical_provider = 'apify'
                AND r.run_id IS NOT NULL AND r.terminalized_at IS NOT NULL
                AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL)
        )
    ), coverage AS (
        SELECT c.url,min(s.priority) AS priority
        FROM posts c JOIN posts old ON (old.candidate_id,old.url,old.likes,old.known)
            = (c.candidate_id,c.url,c.likes,c.known)
        JOIN source_operations s ON s.id = old.id AND s.priority > 0
        WHERE c.priority = 0 GROUP BY c.url
    )
    SELECT CASE WHEN (SELECT count(*) FROM source_operations) = 3
          AND (SELECT count(*) FROM coverage) = 10 THEN
        (SELECT jsonb_build_object('operationKey',current.operation_key,'inputHash',current.input_hash,
            'sources', (SELECT jsonb_agg(jsonb_build_object(
                'operationKey',source.operation_key, 'inputHash',source.input_hash, 'postUrls',source.source_urls,
                'coveredUrls',(SELECT jsonb_agg(c.url ORDER BY c.url) FROM coverage c WHERE c.priority = source.priority)
            ) ORDER BY source.priority) FROM source_operations source WHERE source.priority > 0))
         FROM source_operations current WHERE current.priority = 0)
        END;
$$;

CREATE FUNCTION public.load_earlybird_standard_reverse_like_sources(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF p_job_key IS DISTINCT FROM 'track:reverse-likes:collect' OR NOT EXISTS (
        SELECT 1 FROM public.earlybird_standard_profile_rearms h
        WHERE h.request_id = p_request_id AND h.rearm_no = 3 AND h.resumed_at IS NOT NULL
    ) THEN RETURN NULL; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.analysis_pipeline_jobs j
        WHERE j.request_id = p_request_id AND j.job_key = p_job_key AND j.status = 'processing'
          AND j.lease_token = p_claim_token AND j.input_hash = p_job_input_hash
          AND j.lease_expires_at > clock_timestamp() AND j.dispatch_workload_role = 'paid'
          AND j.dispatch_contract_version = 2
    ) OR public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NULL
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_FENCE_MISMATCH'; END IF;
    RETURN public.earlybird_standard_reverse_like_sources(p_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_reverse_like_sources(uuid),
    public.load_earlybird_standard_reverse_like_sources(uuid,text,uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_earlybird_standard_reverse_like_sources(uuid,text,uuid,text) TO service_role;

ALTER TABLE public.earlybird_standard_profile_rearms
    DROP CONSTRAINT earlybird_standard_profile_rearms_rearm_no_check,
    ADD CHECK (rearm_no IN (1,2,3));

CREATE FUNCTION public.earlybird_standard_reverse_like_task_fingerprint(p_request_id uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*) = 2 AND count(j.dispatch_task_name) = 2 THEN encode(extensions.digest(convert_to(
        string_agg(j.job_key || ':' || j.dispatch_generation || ':' || j.dispatch_task_name, chr(10) ORDER BY j.job_key),
        'UTF8'),'sha256'),'hex') END
    FROM public.analysis_pipeline_jobs j WHERE j.request_id = p_request_id
      AND (j.job_key,j.status,j.last_error_code) IN (
          ('track:reverse-likes:collect','failed','ANALYSIS_V2_JOB_HANDLER_FAILED'),
          ('track:partner-safety:batch:0','cancelled','REQUEST_TERMINATED')
      )
      AND j.dispatch_state = 'delivered' AND j.dispatch_generation = 1
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2;
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_reverse_like_rearm(p_order_id uuid,p_task_fingerprint text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders;
    f public.earlybird_fulfillments;
    prior public.earlybird_standard_profile_rearms;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    now_at timestamptz := clock_timestamp();
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id = p_order_id FOR UPDATE NOWAIT;
    SELECT * INTO STRICT f FROM public.earlybird_fulfillments WHERE order_id = paid.id FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h
        WHERE h.order_id = paid.id AND h.rearm_no = 3) THEN RETURN false; END IF;
    SELECT * INTO STRICT prior FROM public.earlybird_standard_profile_rearms h
    WHERE h.order_id = paid.id AND h.request_id = paid.result_request_id
      AND h.rearm_no = 2 AND h.resumed_at IS NOT NULL;
    SELECT * INTO STRICT failure FROM public.analysis_v2_failure_receipts r WHERE r.request_id = prior.request_id;
    SELECT * INTO STRICT cleanup FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = prior.request_id;
    IF paid.status <> 'analysis_in_progress' OR f.status <> 'manual_review' OR f.lease_token IS NOT NULL
       OR f.request_id IS DISTINCT FROM prior.request_id
       OR NOT EXISTS (SELECT FROM public.earlybird_standard_narrative_replays h WHERE h.order_id = paid.id
            AND public.earlybird_standard_narrative_replay_proven(paid.id,h.source_request_id))
       OR (f.capacity_acquired_at IS NOT NULL AND f.capacity_acquired_at IS DISTINCT FROM prior.resumed_at)
       OR NOT EXISTS (SELECT FROM public.analysis_requests r WHERE r.id = prior.request_id AND r.status = 'failed'
            AND r.error_message = failure.error_code AND r.preflight_id = paid.preflight_id AND r.user_id = paid.user_id)
       OR failure.created_at <= prior.resumed_at OR failure.failed_job_key <> 'track:reverse-likes:collect'
       OR failure.error_code <> 'ANALYSIS_V2_JOB_HANDLER_FAILED'
       OR (cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code) IS DISTINCT FROM
          (failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
       OR cleanup.completed_at IS NULL
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = prior.request_id
            AND j.job_key = failure.failed_job_key AND j.input_hash = failure.failed_job_input_hash AND j.status = 'failed')
       OR p_task_fingerprint IS NULL
       OR p_task_fingerprint IS DISTINCT FROM public.earlybird_standard_reverse_like_task_fingerprint(prior.request_id)
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id = prior.request_id AND j.status = 'completed') <> 27
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id = prior.request_id AND j.status <> 'completed') <> 2
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id = prior.request_id::text
            AND b.state <> 'cancelled' AND (b.state = 'reserved' OR b.usage_unknown))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = prior.request_id AND l.expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = prior.request_id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = prior.request_id AND s.status = 'claimed')
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id = prior.request_id AND q.purged_at IS NULL)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id = prior.request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id = prior.request_id)
       OR EXISTS (SELECT FROM public.analysis_results s WHERE s.request_id = prior.request_id)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id = paid.id)
       OR public.earlybird_standard_reverse_like_sources(prior.request_id) IS NULL
    THEN RAISE EXCEPTION 'PAID_STANDARD_REVERSE_LIKE_REARM_NOT_ELIGIBLE'; END IF;

    INSERT INTO public.earlybird_standard_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at,rearm_no)
    VALUES (paid.id,prior.request_id,failure,cleanup,p_task_fingerprint,now_at,3);
    UPDATE public.earlybird_orders SET status = 'paid', updated_at = now_at WHERE id = paid.id;
    UPDATE public.earlybird_fulfillments SET status = 'admission_pending', next_attempt_at = now_at,
        manual_review_at = NULL, updated_at = now_at WHERE order_id = paid.id;
    UPDATE public.earlybird_fulfillments SET capacity_queued_at = now_at, capacity_waited = true, capacity_acquired_at = NULL
    WHERE order_id = paid.id AND (capacity_acquired_at IS NULL OR capacity_acquired_at = prior.resumed_at);
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_REVERSE_LIKE_QUEUE_NOT_READY'; END IF;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_reverse_like_task_fingerprint(uuid),
    public.enqueue_earlybird_standard_reverse_like_rearm(uuid,text) FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$AND p.status = 'failed' AND p.tracks->'relationshipAi'->>'stageCode' = 'PROFILE_SCREENING'$old$,
         $new$AND p.status = 'failed' AND p.tracks->'relationshipAi'->>'stageCode'
        = CASE WHEN scope.rearm_no = 3 THEN 'PARTNER_CONTEXT_CHECKING' ELSE 'PROFILE_SCREENING' END$new$),
        ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$scope.task_fingerprint IS DISTINCT FROM public.earlybird_standard_profile_task_fingerprint(scope.request_id)$old$,
         $new$scope.task_fingerprint IS DISTINCT FROM (CASE WHEN scope.rearm_no = 3
            THEN public.earlybird_standard_reverse_like_task_fingerprint(scope.request_id)
            ELSE public.earlybird_standard_profile_task_fingerprint(scope.request_id) END)
       OR (scope.rearm_no = 3 AND public.earlybird_standard_reverse_like_sources(scope.request_id) IS NULL)$new$),
        ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$AND j.job_key ~ '^track:profile-ai:batch:[0-8]$' ORDER BY j.job_key FOR UPDATE NOWAIT LOOP$old$,
         $new$AND (CASE WHEN scope.rearm_no = 3
            THEN j.job_key IN ('track:reverse-likes:collect','track:partner-safety:batch:0')
            ELSE j.job_key ~ '^track:profile-ai:batch:[0-8]$' END)
        ORDER BY j.job_key FOR UPDATE NOWAIT LOOP$new$),
        ('public.earlybird_standard_narrative_repeat_missing(uuid,uuid,text)',
         $old$OR (a.request_id = replay.predecessor_request_id AND a.stage = 'genderResolution'
                    AND a.job_key ~ '^track:profile-ai:batch:[0-8]$')$old$,
         $new$OR (a.request_id = replay.predecessor_request_id AND (
                    (a.stage = 'genderResolution' AND a.job_key ~ '^track:profile-ai:batch:[0-8]$')
                    OR (a.stage = 'partnerSafety' AND a.job_key = 'track:partner-safety:batch:0' AND EXISTS (
                        SELECT FROM public.earlybird_standard_profile_rearms h
                        WHERE h.request_id = p_request_id AND h.rearm_no = 3 AND h.resumed_at IS NOT NULL
                    ))
                ))$new$)
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_STANDARD_REVERSE_LIKE_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
