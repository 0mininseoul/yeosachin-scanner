BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- Static fence independent of usable source receipts. Loss of any receipt must
-- not restore permission to start fresh relation or target collection.
CREATE FUNCTION public.earlybird_paid_basic_coregent_retained_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT paid.id FROM public.earlybird_orders paid
    JOIN public.analysis_requests r ON (r.id,r.user_id)=(paid.result_request_id,paid.user_id)
    WHERE r.id=p_request AND paid.paid_at>=timestamptz '2026-12-03 00:49:58+09'
      AND paid.paid_at<timestamptz '2026-12-03 00:49:59+09'
      AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
          =('basic',3900,313,297)
      AND r.idempotency_key='earlybird:'||paid.id::text||'.r1';
$$;

CREATE FUNCTION public.earlybird_paid_basic_coregent_retained_target_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        JOIN public.analysis_v2_target_evidence_manifests m ON (m.request_id,m.job_key)=(j.request_id,j.job_key)
        WHERE (j.request_id,j.job_key,j.status)=(p_request,'track:target-evidence:collect','completed')
          AND m.frozen_at IS NOT NULL
    );
$$;

CREATE FUNCTION public.earlybird_paid_basic_coregent_retained_ready(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.analysis_requests r ON r.id=paid.result_request_id AND r.id=p_request
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,r.id)
        JOIN public.analysis_preflights p ON (p.id,p.consumed_request_id,p.user_id)=(r.preflight_id,r.id,r.user_id)
        JOIN public.earlybird_paid_checkpoint_recovery_enrollments e ON e.order_id=paid.id
        JOIN public.earlybird_relationship_evidence_recoveries scope
            ON (scope.order_id,scope.source_request_id,scope.queued_at)=(e.order_id,e.source_request_id,e.queued_at)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'following',297,'basic',NULL) following_key
        JOIN public.analysis_v2_relationship_sides s ON
            (s.request_id,s.job_key,s.side,s.provider_operation_key,s.input_hash)
            =(r.id,'track:relationships:collect','following',following_key.operation_key,following_key.input_hash)
        WHERE paid.id=public.earlybird_paid_basic_coregent_retained_order(p_request)
          AND (paid.status,f.status,r.status)=('analysis_in_progress','analysis_in_progress','processing')
          AND f.capacity_acquired_at IS NOT NULL AND paid.concierge_apify_credential_slot='secondary'
          AND scope.follower_completion AND NOT scope.following_completion
          AND (p.status,p.admission_status,p.admission_target_followers_count,p.admission_target_following_count)
              =('consumed','ready',313,297)
          AND public.earlybird_relationship_evidence_recovery_ready(paid.id,e.source_request_id)
          AND public.earlybird_paid_basic_coregent_retained_target_ready(p_request)
          AND (s.source_status,s.provider,s.provider_credential_slot,s.declared_count,s.collected_count)
              =('collected','apify','secondary',297,297)
          AND s.completed_at IS NOT NULL AND s.coverage_bps=10000
          AND EXISTS (
              SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
              WHERE (a.request_id,a.job_key,a.operation_key,a.destination_input_hash,a.source_request_id,a.source_run_id)
                  =(r.id,s.job_key,s.provider_operation_key,s.input_hash,e.source_request_id,s.provider_run_id))
          AND (SELECT count(DISTINCT (a.source_job_key,a.source_operation_key))
              FROM public.analysis_v2_recovery_provider_run_adoptions a
              JOIN public.analysis_v2_provider_runs old ON (old.request_id,old.job_key,old.operation_key,old.run_id)
                  =(a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id)
              WHERE a.request_id=r.id AND a.source_request_id=e.source_request_id AND a.job_key=a.source_job_key
                AND a.job_key IN ('track:relationships:collect','track:target-evidence:collect')
                AND (old.logical_provider,old.credential_slot,old.status)=('apify','secondary','succeeded')
                AND old.terminalized_at IS NOT NULL AND old.actual_usage_usd IS NOT NULL AND old.usage_reconciled_at IS NOT NULL)=6
    );
$$;
REVOKE ALL ON FUNCTION public.earlybird_paid_basic_coregent_retained_order(uuid),
    public.earlybird_paid_basic_coregent_retained_target_ready(uuid),
    public.earlybird_paid_basic_coregent_retained_ready(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    charge constant text := 'public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)';
    reserve constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_paid_basic_standalone_admitted_followers(timestamptz,text,integer)',
         $old$(timestamptz '2026-12-03 00:49:08+09',358,358)$old$,
         $new$(timestamptz '2026-12-03 00:49:08+09',358,358),
        (timestamptz '2026-12-03 00:49:58+09',313,313)$new$),
        ('public.earlybird_follower_recovery_scope_attempts(timestamptz,text,integer,integer,integer,timestamptz,boolean)',
         $old$(timestamptz '2026-12-03 00:49:08+09','basic',3900,358,331,4,timestamptz '2026-12-03 02:42:53+09',true)$old$,
         $new$(timestamptz '2026-12-03 00:49:08+09','basic',3900,358,331,4,timestamptz '2026-12-03 02:42:53+09',true),
        (timestamptz '2026-12-03 00:49:58+09','basic',3900,313,297,4,timestamptz '2026-12-03 02:57:58+09',false)$new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidBasicCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN '{"paidBasicCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_paid_basic_coregent_retained_order(p_request_id) IS NOT NULL
          THEN jsonb_build_object('paidBasicCoregentRetainedFollowers',
            CASE WHEN public.earlybird_paid_basic_coregent_retained_target_ready(p_request_id)
                 THEN 'ready' ELSE 'awaiting_target' END)
          ELSE '{}'::jsonb END$new$),
        (charge,
         $old$OR public.earlybird_paid_standard_coregent_followers_ready(p_request))$old$,
         $new$OR public.earlybird_paid_standard_coregent_followers_ready(p_request)
           OR public.earlybird_paid_basic_coregent_retained_ready(p_request))$new$),
        (charge,
         $old$AND j.dispatch_generation>=2 AND j.lease_expires_at>clock_timestamp()$old$,
         $new$AND (j.dispatch_generation>=2 OR j.dispatch_generation=1
                 AND public.earlybird_paid_basic_coregent_retained_ready(p_request))
             AND j.lease_expires_at>clock_timestamp()$new$),
        (reserve,
         $old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND NOT v_coregent_follower_allowed
       AND public.earlybird_paid_basic_coregent_retained_order(p_request_id) IS NOT NULL
    THEN RAISE EXCEPTION 'PAID_BASIC_COREGENT_RETAINED_NEW_CALL_FORBIDDEN'; END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_COREGENT_RETAINED_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
