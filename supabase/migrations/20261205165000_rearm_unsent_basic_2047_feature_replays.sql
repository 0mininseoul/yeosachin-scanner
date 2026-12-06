BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

ALTER TABLE public.paid_basic_2047_feature_replays ADD COLUMN retry_started_at timestamptz;

-- The first auxiliary job refreshed the audit bundle. Keep the original signed
-- review and require all four approved candidate rows to match the current audit.
CREATE FUNCTION public.paid_basic_2047_feature_review_unchanged(p_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH current_bundle AS (
        SELECT max(b.version) AS version FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_request_id
    )
    SELECT EXISTS (SELECT FROM public.analysis_v2_paid_gender_reviews v
               WHERE (v.request_id,v.revision,v.bundle_version)=(p_request_id,1,4)
                 AND v.revision=(SELECT max(r.revision) FROM public.analysis_v2_paid_gender_reviews r WHERE r.request_id=p_request_id))
       AND (SELECT count(*) FROM public.paid_basic_2047_feature_replays p
            JOIN public.analysis_order_audit_candidates original
              ON (original.request_id,original.version,original.candidate_id)=(p.request_id,4,p.candidate_id)
            CROSS JOIN current_bundle b
            JOIN public.analysis_order_audit_candidates current_row
              ON (current_row.request_id,current_row.version,current_row.candidate_id)=(p.request_id,b.version,p.candidate_id)
            WHERE p.request_id=p_request_id AND b.version>=4
              AND (to_jsonb(original)-ARRAY['version','created_at'])=(to_jsonb(current_row)-ARRAY['version','created_at']))=4;
$$;
REVOKE ALL ON FUNCTION public.paid_basic_2047_feature_review_unchanged(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The older incident path requires ordinary analysis_in_progress fulfillment.
-- Only these already-approved aliases can use the auxiliary job's own fence.
DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_basic_2047_feature_replay_open(uuid,text,uuid)',
         $old$AND (SELECT max(v.version) FROM public.analysis_order_audit_bundles v WHERE v.request_id=r.id)=4$old$,
         $new$AND public.paid_basic_2047_feature_review_unchanged(r.id)$new$),
        ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
         $old$IF NOT EXISTS (SELECT FROM public.paid_basic_profile_2047_recoveries h WHERE h.request_id=p_request_id) THEN RETURN; END IF;$old$,
         $new$IF NOT EXISTS (SELECT FROM public.paid_basic_profile_2047_recoveries h WHERE h.request_id=p_request_id) THEN
        IF p_job_key='track:approved-feature-recovery:2047' OR EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key)) THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_FEATURE_REPLAY_NOT_APPROVED';
        END IF;
        RETURN;
    END IF;$new$),
        ('public.finish_paid_basic_2047_feature_replays(uuid,text,uuid,text)',
         $old$j.created_at<=clock_timestamp()-interval '20 minutes'$old$,
         $new$coalesce((SELECT min(p.retry_started_at) FROM public.paid_basic_2047_feature_replays p
              WHERE p.request_id=j.request_id),j.created_at)<=clock_timestamp()-interval '20 minutes'$new$),
        ('public.reap_stale_paid_basic_2047_feature_replays(uuid)',
         $old$j.created_at<=clock_timestamp()-interval '20 minutes'$old$,
         $new$coalesce((SELECT min(p.retry_started_at) FROM public.paid_basic_2047_feature_replays p
              WHERE p.request_id=j.request_id),j.created_at)<=clock_timestamp()-interval '20 minutes'$new$),
        ('public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)',
         $old$    IF public.paid_standard_capacity_lineage_v1(p_request_id) THEN$old$,
         $new$    IF p_job_key='track:approved-feature-recovery:2047' THEN
        RETURN public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF public.paid_standard_capacity_lineage_v1(p_request_id) THEN$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);$old$,
         $new$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.recovery_operation_key)=(v_run_id::UUID,v_operation_key)) THEN
            PERFORM public.assert_paid_basic_2047_feature_replay_reservation(v_run_id::UUID,v_operation_key,p_attempt,NULL,NULL,v_order_id);
        ELSE
            PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);
        END IF;$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$old$,
         $new$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
        WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key)) THEN
        PERFORM public.assert_paid_basic_2047_feature_replay_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token);
    ELSE
        PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);
    END IF;$new$)
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        -- The baseline database already finishes with a lease check. Only the
        -- production variant adds the Standard capacity branch below it.
        IF patch.signature='public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)'
           AND EXISTS (SELECT FROM pg_catalog.pg_proc p WHERE p.oid=patch.signature::regprocedure
                        AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=
                            '44538881d3a47e5619259ed94b5e1b24d26b8139772e22eb6315ce85ff8d8a27') THEN
            CONTINUE;
        END IF;
        IF length(definition)-length(replace(definition,patch.before_text,''))<>length(patch.before_text) THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_BUDGET_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

-- Reissue only the first, fully unsent auxiliary delivery. Never reopen an
-- alias once either ledger or the result store has seen it.
CREATE FUNCTION public.rearm_unsent_paid_basic_2047_feature_replays(p_request_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    capacity integer;
    marked integer;
    recovery_job constant text := 'track:approved-feature-recovery:2047';
BEGIN
    SELECT max_active INTO capacity FROM public.paid_analysis_capacity_policy WHERE singleton FOR UPDATE NOWAIT;
    IF capacity IS NULL OR capacity<=0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request_id::text,0)) THEN RETURN 'retry'; END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,o.result_request_id)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(f.request_id,o.user_id,o.preflight_id)
    WHERE o.result_request_id=p_request_id AND o.paid_at=timestamptz '2026-12-02 20:47:48.572369+09'
      AND (o.plan_id,o.actual_amount_krw,o.expected_amount_krw,o.status)=('basic',3900,3900,'analysis_in_progress')
      AND f.status='manual_review' AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND (r.status,r.error_message)=('failed','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
      AND r.idempotency_key='earlybird:'||o.id::text||'.r1'
    FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND OR NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR NOT public.paid_basic_2047_feature_review_unchanged(p_request_id)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,capacity) THEN RETURN 'waiting'; END IF;

    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key,j.status)=(p_request_id,recovery_job,'completed')
      AND (j.dispatch_state,j.dispatch_generation,j.attempt_count,j.claim_workload_role,j.claim_contract_version)=('delivered',1,1,'paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    IF EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request_id)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request_id AND j.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases g WHERE g.request_id=p_request_id
               AND g.state IN ('leased','quarantined') AND g.expires_at>statement_timestamp())
       OR EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p WHERE (p.request_id,p.order_id)=(p_request_id,paid.id)
            AND (p.result_hash IS NOT NULL OR p.retry_started_at IS NOT NULL OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
                      WHERE (a.request_id,a.operation_key)=(p.request_id,p.recovery_operation_key))
                 OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
                      WHERE (b.run_id,b.operation_key)=(p.request_id::text,p.recovery_operation_key))
                 OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
                      WHERE (c.request_id,c.operation_key)=(p.request_id,p.recovery_operation_key))))
    THEN RETURN 'blocked'; END IF;

    UPDATE public.paid_basic_2047_feature_replays SET retry_started_at=statement_timestamp()
    WHERE (request_id,order_id)=(p_request_id,paid.id) AND retry_started_at IS NULL;
    GET DIAGNOSTICS marked=ROW_COUNT;
    IF marked<>4 THEN RAISE EXCEPTION 'PAID_BASIC_2047_REARM_SCOPE_DRIFT'; END IF;
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request_id;
    UPDATE public.analysis_pipeline_jobs SET status='pending',completed_at=NULL,completion_token=NULL,
        completion_fanout_hash=NULL,updated_at=clock_timestamp()
    WHERE (request_id,job_key)=(p_request_id,recovery_job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request_id,recovery_job,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) r
        WHERE r.rearmed AND r.dispatch_generation=2 AND r.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_REARM_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;
REVOKE ALL ON FUNCTION public.rearm_unsent_paid_basic_2047_feature_replays(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.rearm_unsent_paid_basic_2047_feature_replays(uuid) TO service_role;

COMMIT;
