BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE TABLE public.paid_basic_1952_profile_only_pins (
    request_id uuid PRIMARY KEY REFERENCES public.paid_basic_010351_signed_recovery(request_id),
    candidate_id text NOT NULL CHECK (candidate_id ~ '^candidate:[a-f0-9]{40}$'),
    archive_sha text NOT NULL CHECK (archive_sha ~ '^[a-f0-9]{64}$'),
    rejected_feature_sha text NOT NULL CHECK (rejected_feature_sha ~ '^[a-f0-9]{64}$')
);
ALTER TABLE public.paid_basic_1952_profile_only_pins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_basic_1952_profile_only_pins FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.paid_basic_1952_profile_only_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id,r.idempotency_key)=(p_request,o.user_id,o.preflight_id,'earlybird:'||o.id::text||'.r1')
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,r.id)
    JOIN public.users u ON (u.id,u.lifecycle)=(o.user_id,'active')
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)=(r.id,2,4)
    WHERE (o.result_request_id,o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.paid_at)=
        (p_request,'analysis_in_progress','basic',3900,3900,timestamptz '2026-12-02 19:52:01.171059+09')
      AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot,r.policy_versions_snapshot->>'aiStage')=
          ('v2','production','basic','ai-stage-policy-v2.11')
      AND r.target_instagram_id=o.target_instagram_id
      AND o.seller_reference_confirmed_at IS NOT NULL AND NOT o.operator_paid_checkout_pilot
      AND o.actual_groble_product_id=o.expected_groble_product_id
      AND (SELECT count(*) FROM jsonb_object_keys(review.decisions))=33
      AND NOT EXISTS (SELECT FROM public.analysis_v2_paid_gender_reviews newer WHERE newer.request_id=r.id AND newer.revision>2)
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE
         (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.event_type,w.disposition)=
         (o.id,o.payment_id,o.expected_groble_product_id,3900,'payment.completed','accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id AND
         (w.event_type IN ('payment.refunded','payment.cancel_requested') OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0));
$$;

CREATE FUNCTION public.paid_basic_1952_profile_only_roster_unchanged(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH latest AS (SELECT max(b.version) AS version FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_request),
    saved AS MATERIALIZED (
        SELECT a.* FROM public.analysis_order_audit_candidates a
        JOIN public.analysis_v2_candidate_feature_rows c USING (request_id,candidate_id)
        WHERE (a.request_id,a.version)=(p_request,4)
    ), current_rows AS MATERIALIZED (
        SELECT a.* FROM public.analysis_order_audit_candidates a CROSS JOIN latest b
        JOIN public.analysis_v2_candidate_feature_rows c USING (request_id,candidate_id)
        WHERE (a.request_id,a.version)=(p_request,b.version)
    )
    SELECT public.paid_basic_1952_profile_only_order(p_request) IS NOT NULL
      AND (SELECT version>=4 FROM latest) IS TRUE
      AND (SELECT count(*)=45 AND count(*) FILTER (WHERE s.candidate_id IS NOT NULL AND n.candidate_id IS NOT NULL
          AND (to_jsonb(s)-ARRAY['version','created_at'])=(to_jsonb(n)-ARRAY['version','created_at']))=45
         FROM saved s FULL JOIN current_rows n USING (candidate_id));
$$;

CREATE FUNCTION public.paid_basic_1952_profile_only_candidate(p_request uuid)
RETURNS TABLE(candidate_id text,profile jsonb,original_outcome jsonb)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT f.candidate_id::text,p.profile_snapshot,entry.outcome
    FROM public.analysis_v2_candidate_feature_rows f
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)=(f.request_id,2,4)
    JOIN public.analysis_v2_profile_fetch_outcomes p ON (p.request_id,p.job_key,p.username,p.status)=
        (f.request_id,'track:profiles:batch:1',f.instagram_id,'success')
    JOIN public.analysis_v2_ai_scoring_stage_checkpoints b ON (b.request_id,b.stage_kind,b.batch_key)=(f.request_id,'profile_ai_batch',1)
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.completion_token,j.status)=
        (b.request_id,b.producer_job_key,b.producer_input_hash,b.producer_claim_token,'completed')
    CROSS JOIN LATERAL jsonb_array_elements(b.payload->'outcomes') entry(outcome)
    WHERE (f.request_id,f.batch,f.terminal_classification,f.unavailable_reason)=(p_request,1,'unavailable','ai_response')
      AND review.decisions->>f.candidate_id='female' AND f.pre_feature_admission IS NULL
      AND f.gender_operation_key IS NULL AND f.gender_result_hash IS NULL
      AND f.feature_operation_key IS NULL AND f.feature_result_hash IS NULL
      AND (entry.outcome->>'candidateId',entry.outcome->>'instagramId',entry.outcome->>'status',entry.outcome->>'unavailableReason')=
          (f.candidate_id,f.instagram_id,'analysis_unavailable','ai_response')
      AND entry.outcome->'feature'='null'::jsonb AND entry.outcome->'triage'='null'::jsonb
      AND entry.outcome->'profile'=p.profile_snapshot
      AND (p.profile_snapshot->>'username',p.profile_snapshot->>'isPrivate',p.profile_snapshot->>'postsCount')=(f.instagram_id,'false','0')
      AND coalesce(p.profile_snapshot->'latestPosts','[]'::jsonb) IN ('[]'::jsonb,'null'::jsonb)
      AND coalesce(nullif(btrim(p.profile_snapshot->>'profilePicUrlHD'),''),nullif(btrim(p.profile_snapshot->>'profilePicUrl'),'')) LIKE 'https://%';
$$;

-- Freeze the original and current ledgers independently of this auxiliary job.
CREATE FUNCTION public.paid_basic_1952_profile_only_ledger(p_request uuid,p_source uuid,p_order uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(
        (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.request_id,a.operation_key,a.attempt),'[]'::jsonb)
         FROM public.analysis_v2_ai_attempts a WHERE a.request_id IN (p_request,p_source)
              AND a.job_key<>'track:approved-feature-recovery:010351'),
        (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.run_id,b.operation_key,b.attempt),'[]'::jsonb)
         FROM public.vertex_ai_budget_reservations b WHERE b.order_id=p_order::text
              AND b.run_id IN (p_request::text,p_source::text)
              AND NOT EXISTS (SELECT FROM public.paid_basic_010351_operations t
                  WHERE (t.request_id::text,t.operation_key)=(b.run_id,b.operation_key)))
    )::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.paid_basic_1952_profile_only_open(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_1952_profile_only_pins p
        JOIN public.paid_basic_010351_signed_recovery a USING (request_id)
        WHERE p.request_id=p_request AND a.order_id=public.paid_basic_1952_profile_only_order(p_request)
          AND public.paid_basic_1952_profile_only_roster_unchanged(p_request)
          AND public.paid_basic_1952_profile_only_ledger(a.request_id,a.source_request_id,a.order_id)=a.protected_batch_sha);
$$;

CREATE FUNCTION public.paid_basic_1952_profile_only_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid,candidate_id text,candidate_sha text,profile jsonb,manifest jsonb,original_outcome jsonb)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT a.order_id,a.source_request_id,c.candidate_id,d.sha,c.profile,
        jsonb_build_object('candidateSha',d.sha,'triage',pin.archive_sha,'featureRemainder',NULL,'images',1),c.original_outcome
    FROM public.paid_basic_1952_profile_only_pins pin JOIN public.paid_basic_010351_signed_recovery a USING (request_id)
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id,f.status)=(a.order_id,p_request,'manual_review')
    JOIN public.analysis_requests r ON (r.id,r.error_message)=(p_request,'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
    CROSS JOIN LATERAL public.paid_basic_1952_profile_only_candidate(p_request) c
    CROSS JOIN LATERAL (SELECT encode(sha256(convert_to(c.candidate_id,'UTF8')),'hex') sha) d
    WHERE pin.request_id=p_request AND pin.candidate_id=c.candidate_id
      AND r.status IN ('failed','processing') AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND public.paid_basic_1952_profile_only_open(p_request);
$$;

-- The only repeatable source is the exact completed response rejection whose
-- real charge is already known. An absent, successful or unresolved attempt
-- is not authorization for the scoped replacement.
CREATE FUNCTION public.paid_basic_1952_profile_only_rejected_feature_sha(p_request uuid,p_operation text)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    WITH lineage AS MATERIALIZED (
        SELECT original.id,paid.id AS order_id
        FROM public.earlybird_orders paid JOIN public.analysis_requests original
          ON (original.user_id,original.idempotency_key,original.pipeline_version)=
             (paid.user_id,'earlybird:'||paid.id::text,'v2')
        WHERE paid.id=public.paid_basic_1952_profile_only_order(p_request)
    )
    SELECT encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b),to_jsonb(s))::text,'UTF8')),'hex')
    FROM lineage l JOIN public.analysis_v2_ai_attempts a ON a.request_id IN (p_request,l.id)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)=
        (a.request_id::text,l.order_id::text,a.operation_key,a.attempt)
    JOIN public.analysis_v2_scheduler_operations s ON (s.request_id,s.job_key,s.operation_key,s.stage)=
        (a.request_id,a.job_key,a.operation_key,'featureAnalysis')
    WHERE (a.job_key,a.operation_key,a.stage,a.attempt,a.status,a.finish_reason,a.usage_complete)=
          ('track:profile-ai:batch:1',p_operation,'featureAnalysis',1,'response_rejected','STOP',true)
      AND a.reservation_token IS NOT NULL AND a.terminalized_at IS NOT NULL
      AND b.reservation_key=b.run_id||':'||b.operation_key||':1'
      AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL
      AND s.status='terminal_unavailable' AND s.result_json IS NULL
      AND (SELECT count(*) FROM public.analysis_v2_ai_attempts x WHERE x.request_id IN (p_request,l.id)
           AND x.operation_key=p_operation)=1
      AND (SELECT count(*) FROM public.vertex_ai_budget_reservations x WHERE x.order_id=l.order_id::text
           AND x.run_id IN (p_request::text,l.id::text) AND x.operation_key=p_operation)=1
      AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations x WHERE x.request_id IN (p_request,l.id)
           AND x.operation_key=p_operation)=1
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints x WHERE x.request_id IN (p_request,l.id)
           AND x.operation_key=p_operation);
$$;

CREATE FUNCTION public.paid_basic_1952_profile_only_feature_approved(p_request uuid,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (SELECT FROM public.paid_basic_1952_profile_only_pins p WHERE p.request_id=p_request
        AND p.rejected_feature_sha=public.paid_basic_1952_profile_only_rejected_feature_sha(p_request,p_operation));
$$;

CREATE FUNCTION public.paid_basic_1952_profile_only_original_used(p_request uuid,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_1952_profile_only_pins p
        JOIN public.paid_basic_010351_signed_recovery a USING (request_id)
        WHERE p.request_id=p_request AND NOT public.paid_basic_1952_profile_only_feature_approved(p_request,p_operation) AND (
            EXISTS (SELECT FROM public.analysis_v2_ai_attempts t WHERE t.request_id IN (a.request_id,a.source_request_id)
                AND t.operation_key=p_operation)
            OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.order_id=a.order_id::text
                AND b.run_id IN (a.request_id::text,a.source_request_id::text) AND b.operation_key=p_operation)
            OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id IN (a.request_id,a.source_request_id)
                AND s.operation_key=p_operation)));
$$;

CREATE FUNCTION public.start_paid_basic_1952_profile_only(p_request uuid,p_primary_task_sha text,p_archive_sha text,p_rejected_feature_sha text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    source_request uuid;
    protected_sha text;
    candidate text;
BEGIN
    IF p_request IS NULL OR coalesce(p_primary_task_sha,'') !~ '^[a-f0-9]{64}$'
       OR coalesce(p_archive_sha,'') !~ '^[a-f0-9]{64}$'
       OR coalesce(p_rejected_feature_sha,'') !~ '^[a-f0-9]{64}$' THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    IF EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request) THEN
        IF EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a
            JOIN public.paid_basic_1952_profile_only_pins p USING (request_id)
            WHERE (a.request_id,a.order_id,a.primary_task_sha,p.archive_sha,p.rejected_feature_sha)=
                (p_request,public.paid_basic_1952_profile_only_order(p_request),p_primary_task_sha,p_archive_sha,p_rejected_feature_sha))
        THEN RETURN 'already_started'; END IF;
        RETURN 'blocked';
    END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.status,r.error_message)=(p_request,'failed','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE')
    WHERE o.id=public.paid_basic_1952_profile_only_order(p_request) AND f.status='manual_review'
      AND f.capacity_first_started_at IS NOT NULL AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request) OR NOT public.paid_basic_1952_profile_only_roster_unchanged(p_request)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request
            AND (j.status IN ('pending','processing') OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request
            AND l.state IN ('leased','quarantined') AND l.expires_at>statement_timestamp())
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR (SELECT count(*)=2 AND sum(b.item_count)=45 FROM public.analysis_v2_ai_scoring_stage_checkpoints b
            WHERE (b.request_id,b.stage_kind)=(p_request,'profile_ai_batch')) IS NOT TRUE
       OR NOT EXISTS (
            SELECT FROM public.analysis_v2_failure_receipts e
            JOIN public.analysis_v2_provider_cleanup_intents c
               ON (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
                  =(e.request_id,e.failed_job_key,e.failed_job_input_hash,e.failed_claim_token,e.error_code)
            JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(e.request_id,e.failed_job_key,e.failed_job_input_hash)
            WHERE e.request_id=p_request AND j.job_key='coordinator:join:primary-evidence'
                AND (j.status,j.dispatch_state,j.dispatch_workload_role,j.dispatch_contract_version)=('failed','delivered','paid',2)
                AND e.error_code='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE' AND c.completed_at IS NOT NULL
                AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_primary_task_sha)
    THEN RETURN 'blocked'; END IF;
    SELECT r.id INTO STRICT source_request FROM public.analysis_requests r
    WHERE (r.user_id,r.idempotency_key,r.pipeline_version)=(paid.user_id,'earlybird:'||paid.id::text,'v2');
    SELECT c.candidate_id INTO STRICT candidate FROM public.paid_basic_1952_profile_only_candidate(p_request) c;
    IF (SELECT count(*) FROM public.analysis_v2_ai_attempts a
        WHERE a.request_id IN (p_request,source_request) AND a.stage='featureAnalysis' AND a.status='response_rejected'
          AND public.paid_basic_1952_profile_only_rejected_feature_sha(p_request,a.operation_key)=p_rejected_feature_sha)<>1
    THEN RETURN 'blocked'; END IF;
    protected_sha:=public.paid_basic_1952_profile_only_ledger(p_request,source_request,paid.id);
    INSERT INTO public.paid_basic_010351_signed_recovery(request_id,order_id,source_request_id,protected_batch_sha,primary_task_sha)
    VALUES(p_request,paid.id,source_request,protected_sha,p_primary_task_sha);
    INSERT INTO public.paid_basic_1952_profile_only_pins(request_id,candidate_id,archive_sha,rejected_feature_sha)
    VALUES(p_request,candidate,p_archive_sha,p_rejected_feature_sha);
    INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,track,kind,input_hash)
    VALUES(p_request,'track:approved-feature-recovery:010351','relationship_ai','approved_feature_recovery',
        encode(sha256(convert_to(concat_ws(chr(10),'paid-basic-1952-profile-only-v1',p_request::text,
            protected_sha,p_archive_sha,p_rejected_feature_sha),'UTF8')),'hex'));
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    RETURN 'started';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
          WHEN no_data_found OR too_many_rows THEN RETURN 'blocked';
END;
$$;

CREATE FUNCTION public.paid_basic_010351_feature_scope_size(p_request uuid)
RETURNS integer LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN EXISTS (SELECT FROM public.paid_basic_1952_profile_only_pins p WHERE p.request_id=p_request)
                THEN 1 ELSE 7 END;
$$;

-- Use the actual prior model result and its original scheduler projection.
-- An existing alias will record the projection, but must never become the
-- evidence key or authorize another provider attempt for the first stage.
CREATE FUNCTION public.paid_basic_1952_profile_only_source_triage(p_request uuid,p_operation text,p_account text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN count(*)=1 THEN jsonb_agg(projected.item) END
    FROM public.paid_basic_1952_profile_only_pins pin
    JOIN public.paid_basic_010351_signed_recovery scope USING (request_id)
    JOIN public.analysis_v2_ai_result_checkpoints c ON c.request_id IN (scope.request_id,scope.source_request_id)
         AND (c.operation_key,c.stage,c.source)=(p_operation,'genderTriage','generated')
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt,a.reservation_token)=
        (c.request_id,c.job_key,c.operation_key,c.attempt,c.reservation_token)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)=
        (a.request_id::text,scope.order_id::text,a.operation_key,a.attempt)
    JOIN public.analysis_v2_scheduler_operations s ON (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=
        (c.request_id,c.job_key,c.operation_key,'genderTriage','ready')
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.result_json->'accounts')='array'
        THEN c.result_json->'accounts' ELSE '[]'::jsonb END) native(item)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.result_json->'results')='array'
        THEN s.result_json->'results' ELSE '[]'::jsonb END) projected(item)
    WHERE pin.request_id=p_request AND c.job_key='track:profile-ai:batch:1'
      AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
      AND b.actual_cost_usd IS NOT NULL
      AND public.analysis_v2_valid_ai_result_envelope(c.result_json,c.result_canonical_json,c.result_hash) IS TRUE
      AND (native.item->>'accountId',projected.item->>'accountId',projected.item->>'source')=(p_account,p_account,'checkpoint')
      AND public.paid_basic_010351_triage_projection_matches(native.item,projected.item->'result');
$$;

DO $migration$
DECLARE patch record; definition text; matcher regprocedure;
    resume constant text:='public.resume_saved_paid_gender_review(uuid,integer,integer,text)';
    apply_review constant text:='public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)';
    materialize constant text:='public.materialize_paid_basic_010351_results(uuid,integer,integer)';
    envelopes constant text:='public.paid_basic_010351_results_for_batch(uuid,jsonb)';
    scope_size constant text:='public.paid_basic_010351_feature_scope_size';
    resume_scope constant text:=$new$o.id=public.paid_basic_1952_profile_only_order(p_request_id)
           AND (p_revision,p_bundle_version)=(2,4) AND EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a
             WHERE (a.request_id,a.order_id,a.primary_task_sha)=(p_request_id,o.id,p_task_fingerprint))$new$;
    apply_scope constant text:=$new$WHEN (p_revision,p_bundle_version)=(2,4)
             AND o.id=public.paid_basic_1952_profile_only_order(p_request_id)
             AND public.paid_basic_010351_feature_scope_size(p_request_id)=1 THEN 45$new$;
    matcher_anchor constant text:='(applied.request_id,applied.revision,applied.bundle_version)=(op.request_id,1,1)';
    matcher_update constant text:=$new$(applied.request_id,applied.revision,applied.bundle_version)=(op.request_id,
        CASE WHEN public.paid_basic_010351_feature_scope_size(op.request_id)=1 THEN 2 ELSE 1 END,
        CASE WHEN public.paid_basic_010351_feature_scope_size(op.request_id)=1 THEN 4 ELSE 1 END)$new$;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.paid_basic_010351_signed_scope(uuid)',
       $old$AND (p.profile_snapshot->>'username',p.profile_snapshot->>'isPrivate')=(c.instagram_id,'false');$old$,
       $new$AND (p.profile_snapshot->>'username',p.profile_snapshot->>'isPrivate')=(c.instagram_id,'false')
       UNION ALL SELECT * FROM public.paid_basic_1952_profile_only_scope(p_request);$new$),
      ('public.paid_basic_010351_review_unchanged(uuid,integer)',
       'FROM signed s FULL JOIN current_rows n USING (candidate_id));',
       'FROM signed s FULL JOIN current_rows n USING (candidate_id))'
          ||' OR (p_bundle=4 AND public.paid_basic_1952_profile_only_open(p_request));'),
      ('public.paid_basic_010351_original_result_available(uuid,text,text)',
       '    SELECT EXISTS (',
       '    SELECT public.paid_basic_1952_profile_only_original_used(p_request,p_source_operation) OR EXISTS ('),
      ('public.paid_basic_010351_claim_open(uuid,text,uuid,text)',
       $old$AND public.paid_basic_010351_protected_sha(r.id,a.source_request_id)=a.protected_batch_sha
          AND public.paid_basic_010351_review_unchanged(r.id,1)
          AND (SELECT count(*) FROM public.paid_basic_010351_signed_scope(r.id) c WHERE c.order_id=a.order_id)=7$old$,
       $new$AND (CASE WHEN public.paid_basic_010351_feature_scope_size(r.id)=1
                    THEN public.paid_basic_1952_profile_only_open(r.id)
                    ELSE public.paid_basic_010351_protected_sha(r.id,a.source_request_id)=a.protected_batch_sha
                      AND public.paid_basic_010351_review_unchanged(r.id,1) END)
          AND (SELECT count(*) FROM public.paid_basic_010351_signed_scope(r.id) c WHERE c.order_id=a.order_id)
                =public.paid_basic_010351_feature_scope_size(r.id)$new$),
      ('public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb)',
       $old$OR p_stage NOT IN ('genderTriage','featureAnalysis')$old$,
       $new$OR p_stage NOT IN ('genderTriage','featureAnalysis')
       OR (public.paid_basic_010351_feature_scope_size(p_request_id)=1
            AND (p_position IS DISTINCT FROM 0 OR (p_stage='featureAnalysis'
                AND NOT public.paid_basic_1952_profile_only_feature_approved(p_request_id,p_source_operation))))$new$),
      ('public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb)',
       'v_count:=least(2,7-v_offset);','v_count:=least(2,public.paid_basic_010351_feature_scope_size(p_request_id)-v_offset);'),
      ('public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb)',
       '    v_count integer;', '    v_count integer;'||chr(10)||'    v_retained_triage jsonb;'),
      ('public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb)',
       $old$    IF p_stage='featureAnalysis' AND NOT EXISTS ($old$,
       $new$    IF public.paid_basic_010351_feature_scope_size(p_request_id)=1 AND p_stage='genderTriage' THEN
        v_retained_triage:=public.paid_basic_1952_profile_only_source_triage(p_request_id,p_source_operation,p_accounts[1]);
        IF v_retained_triage IS NULL THEN RETURN '{"action":"blocked"}'; END IF;
        INSERT INTO public.paid_basic_010351_operations(request_id,stage,position,candidate_hashes,account_ids,
            source_operation,operation_key,identity,outcome)
        VALUES (p_request_id,p_stage,p_position,p_candidates,p_accounts,p_source_operation,v_operation,p_identity,v_retained_triage)
        ON CONFLICT (request_id,stage,position) DO NOTHING;
        SELECT * INTO STRICT v_op FROM public.paid_basic_010351_operations op
        WHERE (op.request_id,op.stage,op.position)=(p_request_id,p_stage,p_position) FOR UPDATE NOWAIT;
        IF (v_op.candidate_hashes,v_op.account_ids,v_op.source_operation,v_op.operation_key,v_op.identity,v_op.outcome)
           IS DISTINCT FROM (p_candidates,p_accounts,p_source_operation,v_operation,p_identity,v_retained_triage)
        THEN RETURN '{"action":"blocked"}'; END IF;
        RETURN jsonb_build_object('action','done','outcome',v_retained_triage,'evidenceOperationKey',p_source_operation);
    END IF;
    IF p_stage='featureAnalysis' AND NOT EXISTS ($new$),
      ('public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb)',
       'AND EXISTS (SELECT FROM public.paid_basic_010351_settled_checkpoint(p_request_id,seen.operation_key))',
       $new$AND (CASE WHEN public.paid_basic_010351_feature_scope_size(p_request_id)=1 THEN
              public.paid_basic_1952_profile_only_source_triage(p_request_id,seen.source_operation,seen.account_ids[1])=seen.outcome
              ELSE EXISTS (SELECT FROM public.paid_basic_010351_settled_checkpoint(p_request_id,seen.operation_key)) END)$new$),
      ('public.seal_paid_basic_010351_operation(uuid,text,uuid,text,text,jsonb,text)',
       $old$(t.request_id,t.stage,t.position,t.operation_key)=(p_request_id,'genderTriage',v_op.position/2,p_outcome->>'triageOperationKey')$old$,
       $new$(t.request_id,t.stage,t.position)=(p_request_id,'genderTriage',v_op.position/2)
                   AND (CASE WHEN public.paid_basic_010351_feature_scope_size(p_request_id)=1 THEN t.source_operation ELSE t.operation_key END)
                         =p_outcome->>'triageOperationKey'
                   AND (public.paid_basic_010351_feature_scope_size(p_request_id)<>1
                        OR public.paid_basic_1952_profile_only_source_triage(p_request_id,t.source_operation,t.account_ids[1])=t.outcome)$new$),
      ('public.seal_paid_basic_010351_operation(uuid,text,uuid,text,text,jsonb,text)',
       'OR public.analysis_v2_result_valid_media_context(p_outcome',
       $new$OR (public.paid_basic_010351_feature_scope_size(p_request_id)=1 AND NOT EXISTS (
                SELECT FROM public.paid_basic_1952_profile_only_pins pin
                CROSS JOIN LATERAL public.paid_basic_1952_profile_only_scope(p_request_id) s
                WHERE (pin.request_id,pin.candidate_id)=(p_request_id,v_candidate)
                  AND pin.archive_sha=p_outcome->>'bundleContentSha'
                  AND p_outcome->'feature'->'analyzedSelectionIds'=
                    jsonb_build_array('profile:'||(s.profile->>'username'))))
           OR public.analysis_v2_result_valid_media_context(p_outcome$new$),
      (materialize,'(p_revision,p_bundle) IS DISTINCT FROM (1,1)',
       $new$(p_revision,p_bundle) IS DISTINCT FROM (
         CASE WHEN public.paid_basic_010351_feature_scope_size(p_request)=1 THEN 2 ELSE 1 END,
         CASE WHEN public.paid_basic_010351_feature_scope_size(p_request)=1 THEN 4 ELSE 1 END)$new$),
      (materialize,'(review.request_id,review.revision,review.bundle_version)=(op.request_id,1,1)',
       '(review.request_id,review.revision,review.bundle_version)=(op.request_id,p_revision,p_bundle)'),
      (materialize,'IF affected<>7 THEN','IF affected<>public.paid_basic_010351_feature_scope_size(p_request) THEN'),
      (envelopes,'(a.request_id,a.revision,a.bundle_version)=(op.request_id,1,1)',
       $new$(a.request_id,a.revision,a.bundle_version)=(op.request_id,
            CASE WHEN public.paid_basic_010351_feature_scope_size(p_request)=1 THEN 2 ELSE 1 END,
            CASE WHEN public.paid_basic_010351_feature_scope_size(p_request)=1 THEN 4 ELSE 1 END)$new$),
      (envelopes,$old$p_envelope->>'batch'='2'$old$,
       $new$p_envelope->>'batch'=CASE WHEN public.paid_basic_010351_feature_scope_size(p_request)=1 THEN '1' ELSE '2' END$new$),
      (envelopes,'HAVING count(*)=7','HAVING count(*)=public.paid_basic_010351_feature_scope_size(p_request)'),
      (resume,$old$OR o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'$old$,
       'OR ('||resume_scope||$new$)
           OR o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'$new$),
      (resume,$old$OR o.paid_at < timestamp with time zone '2026-12-02 20:47:49+09'$old$,
       'OR ('||resume_scope||$new$)
           OR o.paid_at < timestamp with time zone '2026-12-02 20:47:49+09'$new$),
      (resume,'IF paid.id=public.paid_basic_1700_signed_review_order(p_request_id,p_revision,p_bundle_version) THEN',
       $new$IF paid.id=public.paid_basic_1952_profile_only_order(p_request_id)
        AND (p_revision,p_bundle_version)=(2,4) AND public.paid_basic_010351_feature_scope_size(p_request_id)=1 THEN
        selected_count := 45;
        publication_floor := 25;
    ELSIF paid.id=public.paid_basic_1700_signed_review_order(p_request_id,p_revision,p_bundle_version) THEN$new$),
      (resume,'WHEN selected_count=53 THEN 2','WHEN selected_count IN (45,53) THEN 2'),
      (apply_review,'    SELECT CASE'||chr(10)||'        WHEN o.id=public.paid_basic_1700_signed_review_order',
       '    SELECT CASE'||chr(10)||'        '||apply_scope||chr(10)||'        WHEN o.id=public.paid_basic_1700_signed_review_order'),
      (apply_review,'WHEN 148 THEN 82 END','WHEN 148 THEN 82 WHEN 45 THEN 25 END')
    ) AS changes(signature,anchor,replacement) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.anchor))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1952_PROFILE_ONLY_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.anchor,patch.replacement);
    END LOOP;
    FOREACH matcher IN ARRAY ARRAY[
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::regprocedure,
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb,uuid[])'::regprocedure
    ] LOOP
        definition:=pg_get_functiondef(matcher);
        IF cardinality(string_to_array(definition,matcher_anchor))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1952_PROFILE_ONLY_PARTNER_DRIFT %',matcher;
        END IF;
        EXECUTE replace(definition,matcher_anchor,matcher_update);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_1952_profile_only_order(uuid),
    public.paid_basic_1952_profile_only_roster_unchanged(uuid),public.paid_basic_1952_profile_only_candidate(uuid),
    public.paid_basic_1952_profile_only_ledger(uuid,uuid,uuid),public.paid_basic_1952_profile_only_open(uuid),
    public.paid_basic_1952_profile_only_scope(uuid),public.paid_basic_1952_profile_only_original_used(uuid,text),
    public.paid_basic_1952_profile_only_rejected_feature_sha(uuid,text),public.paid_basic_1952_profile_only_feature_approved(uuid,text),
    public.paid_basic_1952_profile_only_source_triage(uuid,text,text),
    public.start_paid_basic_1952_profile_only(uuid,text,text,text),public.paid_basic_010351_feature_scope_size(uuid)
FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
