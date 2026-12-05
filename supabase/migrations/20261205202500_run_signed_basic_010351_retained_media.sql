BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Only the seven confirmed archived candidates of the paid 01:03:51 order.
CREATE FUNCTION public.paid_basic_010351_media_manifest() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path='' AS $function$
    SELECT $manifest$[{"candidateSha":"1d44f78382f1e412bba809970ebdbbe0124e42a7b265b1148337498bbfddbe7b","triage":"2f76e7126ade36be7a659bb44009a250ac1e903cc259afe5f9ed3a262e389443","featureRemainder":"94f5315d29d28fb2f14e3e9a57e9a8ce11bca23a2460735502d8560b8f679748","images":11},{"candidateSha":"38a389db2db86f3f9505f187ccf974eba25dd4e7d0613d0468039530610a90f9","triage":"d7a1e14f07342c7b029ecda2fcefec4cd26cc99454766fbd720f520516f627a9","featureRemainder":"6debb5e1ff4270c8fb800ee4ccab1027a886151db255a42d851bec91feaa6e93","images":11},{"candidateSha":"50fde15bb07a5951457017a672121c27153a7c70f5a6ec3232aae6b68735243d","triage":"df062c256fe43820c21be664dae7f463a89753ead5981bb65bd89263675e087a","featureRemainder":null,"images":1},{"candidateSha":"7621704dda2bdf02c64d390b102187961479e3d2eaef04309d8f5c8e778c1681","triage":"5904a2bb052b1f4ad65189c81974e024d8830b51e3e8dbf5e8f13adfa5d267ba","featureRemainder":"c95fc42252c0fa3eb3c48a235fde33087478df98d5c9dceffd682d3d17cb2549","images":11},{"candidateSha":"7a7f8122f5e337717798c7de76e8c5447417a07d4faa6ddd65c055376ebe1f2e","triage":"774971dc12abb079aeb97563069dd8d60c2392e435bfc1e354104edb120acd55","featureRemainder":"94a34f5ebd1a1fcbc2a81c06201fd3912742c0e50284f90da3c6c840b34498b7","images":11},{"candidateSha":"aecc4f54beb28aed2af1ff18c660fff3fc40f18c510edc54da27080ee087b603","triage":"83c8d3bd0ef482be793d2d9cdd897159e7851e818df39909f107b744b908e895","featureRemainder":"68d67705ae0fc0ba4eda5caebf4057a9b51c7d940f8a996884592f4da7369473","images":11},{"candidateSha":"e98627a75a495b62d7318bbaf7362f2708be6c2c17705a97b37a0bc48bb7c739","triage":"570aa87c6c10284239835c2ddfcc414f857c013766e1bac1f9044e85e61ec15a","featureRemainder":"8727f4689b82a4344916b8922b7d3156faf28955e769a664e39e20a8b272fcc2","images":11}]$manifest$::jsonb;
$function$;

CREATE TABLE public.paid_basic_010351_signed_recovery (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id),
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id),
    source_request_id uuid NOT NULL REFERENCES public.analysis_requests(id),
    protected_batch_sha text NOT NULL CHECK (protected_batch_sha ~ '^[a-f0-9]{64}$'),
    primary_task_sha text NOT NULL CHECK (primary_task_sha ~ '^[a-f0-9]{64}$'),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.paid_basic_010351_operations (
    request_id uuid NOT NULL REFERENCES public.paid_basic_010351_signed_recovery(request_id),
    stage text NOT NULL CHECK (stage IN ('genderTriage','featureAnalysis')),
    position smallint NOT NULL,
    candidate_hashes text[] NOT NULL,
    account_ids text[] NOT NULL,
    source_operation text NOT NULL,
    operation_key text NOT NULL,
    identity jsonb NOT NULL,
    outcome jsonb,
    bundle_artifact_key text CHECK (bundle_artifact_key ~ '^[a-f0-9]{64}$'),
    PRIMARY KEY(request_id,stage,position),
    UNIQUE(request_id,operation_key),
    CHECK (source_operation<>operation_key),
    CHECK (cardinality(candidate_hashes)=cardinality(account_ids)),
    CHECK ((stage='genderTriage' AND position BETWEEN 0 AND 3 AND cardinality(candidate_hashes) BETWEEN 1 AND 2 AND bundle_artifact_key IS NULL)
        OR (stage='featureAnalysis' AND position BETWEEN 0 AND 6 AND cardinality(candidate_hashes)=1
            AND ((outcome IS NULL)=(bundle_artifact_key IS NULL))))
);
ALTER TABLE public.paid_basic_010351_signed_recovery ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_basic_010351_operations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_basic_010351_signed_recovery,public.paid_basic_010351_operations
    FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.paid_basic_010351_protected_sha(p_request uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $function$
    SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(to_jsonb(a),to_jsonb(b))
        ORDER BY b.run_id,b.operation_key,b.attempt)::text,'UTF8')),'hex')
    FROM public.analysis_v2_ai_attempts a JOIN public.vertex_ai_budget_reservations b
        ON (b.run_id,b.operation_key,b.attempt)=(a.request_id::text,a.operation_key,a.attempt)
    WHERE a.request_id IN (p_request,p_source) AND a.stage='featureAnalysis'
        AND a.job_key='track:profile-ai:batch:2' AND (b.state='reserved' OR b.usage_unknown)
    HAVING count(*)=6;
$function$;

CREATE FUNCTION public.paid_basic_010351_signed_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid,candidate_id text,candidate_sha text,profile jsonb,manifest jsonb,original_outcome jsonb)
LANGUAGE sql STABLE SET search_path='' AS $function$
    SELECT o.id,s.source_request_id,c.candidate_id::text,ma.row->>'candidateSha',p.profile_snapshot,ma.row,saved.body
    FROM public.earlybird_basic_010351_scope(p_request) s
    JOIN public.earlybird_orders o ON o.id=s.order_id
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.preflight_id,r.user_id)=(p_request,o.preflight_id,o.user_id)
    JOIN public.users u ON u.id=o.user_id AND u.lifecycle='active'
    JOIN public.analysis_v2_paid_gender_reviews v ON (v.request_id,v.revision,v.bundle_version)=(r.id,1,1)
    JOIN public.analysis_v2_candidate_feature_rows c ON (c.request_id,c.batch,c.terminal_classification)=(r.id,2,'unavailable')
    JOIN LATERAL jsonb_array_elements(public.paid_basic_010351_media_manifest()) ma(row)
        ON ma.row->>'candidateSha'=encode(sha256(convert_to(c.candidate_id,'UTF8')),'hex')
    JOIN LATERAL (
        SELECT x.profile_snapshot
        FROM public.analysis_v2_profile_fetch_outcomes x
        WHERE x.request_id IN (r.id,s.source_request_id) AND (x.job_key,x.username,x.status)=
            ('track:profiles:batch:2',c.instagram_id,'success')
        ORDER BY (x.request_id=r.id) DESC,x.captured_at DESC LIMIT 1
    ) p ON true
    JOIN LATERAL (
        SELECT item.body FROM public.analysis_v2_ai_scoring_stage_checkpoints b
        CROSS JOIN LATERAL jsonb_array_elements(b.payload->'outcomes') item(body)
        WHERE (b.request_id,b.stage_kind,b.batch_key)=(r.id,'profile_ai_batch',2)
          AND (item.body->>'candidateId',item.body->>'instagramId',item.body->>'status')=
              (c.candidate_id,c.instagram_id,'analysis_unavailable')
          AND item.body->'profile'=p.profile_snapshot
    ) saved ON true
    WHERE (o.status,f.status,o.actual_amount_krw,o.expected_amount_krw)=('analysis_in_progress','manual_review',3900,3900)
      AND o.seller_reference_confirmed_at IS NOT NULL AND o.actual_groble_product_id=o.expected_groble_product_id
      AND NOT o.operator_paid_checkout_pilot AND o.payment_id IS NOT NULL
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE
          (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.event_type,w.disposition)=
          (o.id,o.payment_id,o.expected_groble_product_id,3900,'payment.completed','accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id
          AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0
            OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
      AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id)
      AND r.status IN ('failed','processing') AND r.error_message='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
      AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND v.revision=(SELECT max(newest.revision) FROM public.analysis_v2_paid_gender_reviews newest WHERE newest.request_id=r.id)
      AND (SELECT count(*) FROM jsonb_object_keys(v.decisions))=63
      AND v.decisions->>c.candidate_id='female' AND c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL
      AND (p.profile_snapshot->>'username',p.profile_snapshot->>'isPrivate')=(c.instagram_id,'false');
$function$;

CREATE FUNCTION public.paid_basic_010351_review_unchanged(p_request uuid,p_bundle integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $function$
    WITH current_bundle AS (
        SELECT max(b.version) version FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_request
    ), signed AS (
        SELECT a.* FROM public.analysis_order_audit_candidates a
        JOIN public.analysis_v2_candidate_feature_rows f USING (request_id,candidate_id)
        WHERE (a.request_id,a.version)=(p_request,1)
    ), current_rows AS (
        SELECT a.* FROM public.analysis_order_audit_candidates a CROSS JOIN current_bundle b
        JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id)=(a.request_id,a.candidate_id)
        WHERE (a.request_id,a.version)=(p_request,b.version)
    )
    SELECT p_bundle=1
      AND EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request
          AND public.paid_basic_010351_protected_sha(a.request_id,a.source_request_id)=a.protected_batch_sha)
      AND EXISTS (SELECT FROM current_bundle b WHERE b.version>=1)
      AND (SELECT count(*)=130 AND count(*) FILTER(WHERE s.candidate_id IS NOT NULL AND n.candidate_id IS NOT NULL
           AND (to_jsonb(s)-ARRAY['version','created_at'])=(to_jsonb(n)-ARRAY['version','created_at']))=130
           FROM signed s FULL JOIN current_rows n USING (candidate_id));
$function$;

-- A signed replay may cover a lost or uncertain prior call, but it must
-- stop before reserving a new call when the exact original result is available.
CREATE FUNCTION public.paid_basic_010351_original_result_available(
    p_request uuid,p_source_operation text,p_stage text
) RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $function$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_010351_signed_recovery scope WHERE scope.request_id=p_request
          AND (EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
               WHERE c.request_id IN (scope.request_id,scope.source_request_id)
                 AND (c.operation_key,c.stage)=(p_source_operation,p_stage) AND jsonb_typeof(c.result_json)='object')
            OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations o
               WHERE o.request_id IN (scope.request_id,scope.source_request_id)
                 AND (o.operation_key,o.stage,o.status)=(p_source_operation,p_stage,'ready')
                 AND o.result_json->>'source'='checkpoint' AND jsonb_typeof(o.result_json->'result')='object')
            OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations o
               WHERE o.request_id IN (scope.request_id,scope.source_request_id)
                 AND (o.operation_key,o.stage,o.status)=(p_source_operation,p_stage,'ready')
                 AND jsonb_typeof(o.result_json->'results')='array'
                 AND o.result_json->'results' @? '$[*] ? (@.source == "checkpoint")'))
    );
$function$;

CREATE FUNCTION public.paid_basic_010351_claim_open(p_request uuid,p_job text,p_claim uuid,p_hash text DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $function$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_010351_signed_recovery a
        JOIN public.analysis_requests r ON (r.id,r.status)=(a.request_id,'processing')
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.lease_token,j.status)=(r.id,p_job,p_claim,'processing')
        WHERE a.request_id=p_request AND p_job='track:approved-feature-recovery:010351'
          AND j.claim_workload_role='paid' AND j.claim_contract_version=2 AND j.dispatch_generation=1
          AND j.lease_expires_at>statement_timestamp() AND (p_hash IS NULL OR p_hash=j.input_hash)
          AND public.paid_basic_010351_protected_sha(r.id,a.source_request_id)=a.protected_batch_sha
          AND public.paid_basic_010351_review_unchanged(r.id,1)
          AND (SELECT count(*) FROM public.paid_basic_010351_signed_scope(r.id) c WHERE c.order_id=a.order_id)=7
          AND NOT EXISTS (
              SELECT FROM public.paid_basic_010351_operations op WHERE op.request_id=r.id AND op.outcome IS NULL
                AND public.paid_basic_010351_original_result_available(r.id,op.source_operation,op.stage))
    );
$function$;

CREATE FUNCTION public.start_paid_basic_010351_signed_recovery(p_request uuid,p_primary_task_sha text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $function$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    source_request uuid;
    protected_sha text;
BEGIN
    IF coalesce(p_primary_task_sha,'') !~ '^[a-f0-9]{64}$' THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.status)=(p_request,'failed')
    WHERE o.result_request_id=p_request AND f.status='manual_review' FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request) THEN RETURN 'already_started'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request) OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
        OR (SELECT count(*) FROM public.paid_basic_010351_signed_scope(p_request))<>7
        OR (SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_request)<>1
        OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
        OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.status IN ('pending','processing'))
        OR NOT EXISTS (
            SELECT FROM public.analysis_v2_failure_receipts e
            JOIN public.analysis_v2_provider_cleanup_intents c
               ON (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
                  =(e.request_id,e.failed_job_key,e.failed_job_input_hash,e.failed_claim_token,e.error_code)
            JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(e.request_id,e.failed_job_key,e.failed_job_input_hash)
            WHERE e.request_id=p_request AND j.job_key='coordinator:join:primary-evidence'
                AND j.status='failed' AND e.error_code='ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'
                AND c.completed_at IS NOT NULL AND j.lease_token IS NULL
                AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_primary_task_sha)
    THEN RETURN 'blocked'; END IF;
    SELECT s.source_request_id INTO STRICT source_request FROM public.earlybird_basic_010351_scope(p_request) s;
    protected_sha:=public.paid_basic_010351_protected_sha(p_request,source_request);
    IF protected_sha IS NULL THEN RETURN 'blocked'; END IF;
    INSERT INTO public.paid_basic_010351_signed_recovery(request_id,order_id,source_request_id,protected_batch_sha,primary_task_sha)
    VALUES(p_request,paid.id,source_request,protected_sha,p_primary_task_sha);
    INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,track,kind,input_hash)
    VALUES(p_request,'track:approved-feature-recovery:010351','relationship_ai','approved_feature_recovery',
        encode(sha256(convert_to('paid-basic-010351-signed-recovery-v1'||chr(10)||p_request::text||chr(10)||protected_sha,'UTF8')),'hex'));
    UPDATE public.analysis_requests SET status='processing',background_processing=true WHERE id=p_request;
    RETURN 'started';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$function$;

CREATE FUNCTION public.load_paid_basic_010351_signed_recovery(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $function$
    SELECT jsonb_build_object('orderId',a.order_id,'candidates',
        (SELECT jsonb_agg(s.manifest||jsonb_build_object('profile',s.profile,'candidateId',s.candidate_id,'originalOutcome',s.original_outcome) ORDER BY s.candidate_sha)
         FROM public.paid_basic_010351_signed_scope(a.request_id) s))
    FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request_id
       AND public.paid_basic_010351_claim_open(p_request_id,p_job_key,p_claim_token,p_input_hash);
$function$;

CREATE FUNCTION public.paid_basic_010351_settled_checkpoint(p_request uuid,p_operation text)
RETURNS SETOF public.analysis_v2_ai_result_checkpoints
LANGUAGE sql STABLE SET search_path='' AS $function$
    SELECT c.* FROM public.paid_basic_010351_operations op
    JOIN public.paid_basic_010351_signed_recovery scope USING (request_id)
    JOIN public.analysis_v2_ai_result_checkpoints c ON (c.request_id,c.operation_key,c.stage,c.attempt)=(op.request_id,op.operation_key,op.stage,1)
    JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.attempt,a.reservation_token)
         =(c.request_id,c.job_key,c.operation_key,c.attempt,c.reservation_token)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)
         =(a.request_id::text,scope.order_id::text,a.operation_key,a.attempt)
    WHERE (op.request_id,op.operation_key)=(p_request,p_operation)
      AND (c.job_key,c.source,c.input_hash,c.media_snapshot_hash,c.prompt_version)
          =('track:approved-feature-recovery:010351','generated',op.identity->>'input_hash',
             op.identity->>'media_snapshot_hash',op.identity->>'prompt_version')
      AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
      AND b.actual_cost_usd IS NOT NULL
      AND b.reservation_key=b.run_id||':'||b.operation_key||':1';
$function$;

CREATE FUNCTION public.bind_paid_basic_010351_operation(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text,
    p_stage text,p_position smallint,p_candidates text[],p_accounts text[],
    p_source_operation text,p_source_identity jsonb,p_identity jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $function$
DECLARE
    v_scope public.paid_basic_010351_signed_recovery%ROWTYPE;
    v_op public.paid_basic_010351_operations%ROWTYPE;
    v_operation text;
    v_candidates text[];
    v_offset integer;
    v_count integer;
BEGIN
    IF NOT public.paid_basic_010351_claim_open(p_request_id,p_job_key,p_claim_token,p_input_hash)
       OR public.analysis_v2_valid_ai_result_identity(p_identity) IS NOT TRUE
       OR public.analysis_v2_valid_ai_result_identity(p_source_identity) IS NOT TRUE
       OR public.analysis_v2_ai_result_operation_key(p_source_identity) IS DISTINCT FROM p_source_operation
       OR jsonb_set(p_source_identity,'{prompt_version}',p_identity->'prompt_version') IS DISTINCT FROM p_identity
       OR (p_identity->>'stage',p_identity->>'prompt_version',p_identity->>'cache_scope')
         IS DISTINCT FROM (p_stage,'paid-basic-010351-signed-recovery-v1','request')
       OR p_stage NOT IN ('genderTriage','featureAnalysis')
       OR p_source_operation !~ '^(gender-triage|feature-analysis):[a-f0-9]{64}$'
       OR cardinality(p_accounts) IS DISTINCT FROM cardinality(p_candidates)
       OR EXISTS (SELECT FROM unnest(p_accounts) id WHERE coalesce(id,'') !~ '^account:[a-f0-9]{64}$')
    THEN RETURN '{"action":"blocked"}'; END IF;
    v_operation:=public.analysis_v2_ai_result_operation_key(p_identity);
    IF v_operation IS NULL OR v_operation=p_source_operation OR split_part(v_operation,':',1)<>split_part(p_source_operation,':',1)
    THEN RETURN '{"action":"blocked"}'; END IF;
    IF p_stage='genderTriage' THEN
        IF p_position NOT BETWEEN 0 AND 3 THEN RETURN '{"action":"blocked"}'; END IF;
        v_offset:=2*p_position;
        v_count:=least(2,7-v_offset);
    ELSE
        IF p_position NOT BETWEEN 0 AND 6 THEN RETURN '{"action":"blocked"}'; END IF;
        v_offset:=p_position;
        v_count:=1;
    END IF;
    SELECT array_agg(c.candidate_sha ORDER BY c.candidate_sha) INTO v_candidates FROM (
        SELECT candidate_sha FROM public.paid_basic_010351_signed_scope(p_request_id)
        ORDER BY candidate_sha OFFSET v_offset LIMIT v_count
    ) c;
    IF p_candidates IS DISTINCT FROM v_candidates OR cardinality(v_candidates)<>v_count
       OR (SELECT count(DISTINCT x) FROM unnest(p_accounts) x)<>v_count
    THEN RETURN '{"action":"blocked"}'; END IF;
    IF p_stage='featureAnalysis' AND NOT EXISTS (
        SELECT FROM public.paid_basic_010351_operations seen
        WHERE (seen.request_id,seen.stage,seen.position)=(p_request_id,'genderTriage',p_position/2)
          AND seen.outcome IS NOT NULL
          AND (seen.candidate_hashes[1+p_position%2],seen.account_ids[1+p_position%2])=(p_candidates[1],p_accounts[1])
          AND seen.outcome->(p_position%2)->'result'->>'routingDecision'='route_to_feature_analysis'
          AND EXISTS (SELECT FROM public.paid_basic_010351_settled_checkpoint(p_request_id,seen.operation_key))
    ) THEN RETURN '{"action":"blocked"}'; END IF;
    IF public.paid_basic_010351_original_result_available(p_request_id,p_source_operation,p_stage)
    THEN RETURN '{"action":"blocked"}'; END IF;
    SELECT * INTO STRICT v_scope FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request_id;
    INSERT INTO public.paid_basic_010351_operations(request_id,stage,position,candidate_hashes,account_ids,source_operation,operation_key,identity)
    VALUES (p_request_id,p_stage,p_position,p_candidates,p_accounts,p_source_operation,v_operation,p_identity)
    ON CONFLICT (request_id,stage,position) DO NOTHING;
    SELECT * INTO STRICT v_op FROM public.paid_basic_010351_operations op
    WHERE (op.request_id,op.stage,op.position)=(p_request_id,p_stage,p_position) FOR UPDATE NOWAIT;
    IF (v_op.candidate_hashes,v_op.account_ids,v_op.source_operation,v_op.operation_key,v_op.identity)
         IS DISTINCT FROM (p_candidates,p_accounts,p_source_operation,v_operation,p_identity)
    THEN RETURN '{"action":"blocked"}'; END IF;
    IF EXISTS (SELECT FROM public.paid_basic_010351_settled_checkpoint(p_request_id,v_operation)) THEN
        RETURN CASE WHEN v_op.outcome IS NULL THEN '{"action":"restore"}'
            ELSE jsonb_build_object('action','done','outcome',v_op.outcome) END;
    END IF;
    IF v_op.outcome IS NOT NULL OR public.paid_basic_010351_original_result_available(p_request_id,v_op.source_operation,v_op.stage)
       OR EXISTS (
         SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id IN (p_request_id,v_scope.source_request_id) AND a.operation_key=v_operation)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE c.request_id IN (p_request_id,v_scope.source_request_id) AND c.operation_key=v_operation)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.order_id=v_scope.order_id::text AND b.operation_key=v_operation)
    THEN RETURN '{"action":"blocked"}'; END IF;
    RETURN '{"action":"generate"}';
END;
$function$;

CREATE FUNCTION public.assert_paid_basic_010351_reservation(
    p_request uuid,p_operation text,p_attempt integer,p_job text,p_claim uuid,p_order text
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $function$
BEGIN
    IF NOT EXISTS (
        SELECT FROM public.paid_basic_010351_signed_recovery a
        JOIN public.paid_basic_010351_operations op USING (request_id)
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(a.request_id,'track:approved-feature-recovery:010351')
        WHERE (a.request_id,op.operation_key,p_attempt)=(p_request,p_operation,1)
          AND op.outcome IS NULL
          AND (p_job,p_claim) IS NOT DISTINCT FROM (CASE WHEN p_order IS NULL THEN j.job_key END,
              CASE WHEN p_order IS NULL THEN j.lease_token END)
          AND (p_order IS NULL OR p_order=a.order_id::text)
          AND public.paid_basic_010351_claim_open(a.request_id,j.job_key,j.lease_token)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts x
              WHERE x.request_id IN (a.request_id,a.source_request_id) AND x.operation_key=p_operation)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints x
              WHERE x.request_id IN (a.request_id,a.source_request_id) AND x.operation_key=p_operation)
          AND (p_order IS NULL OR NOT EXISTS (
              SELECT FROM public.vertex_ai_budget_reservations b WHERE b.order_id=p_order AND b.operation_key=p_operation))
    ) THEN RAISE EXCEPTION 'PAID_BASIC_010351_OPERATION_RESERVATION_DENIED'; END IF;
END;
$function$;

-- Mirror the visual microbatch's evidence ID projection and confidence
-- downgrade before the raw receipt can unlock a candidate's feature stage.
CREATE FUNCTION public.paid_basic_010351_triage_projection_matches(p_native jsonb,p_projected jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $function$
    WITH selections AS (
        SELECT value AS original_id,n,
            'batch-media:'||right(p_native->>'accountId',16)||':'||n::text AS model_id
        FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_projected->'analyzedSelectionIds')='array'
            THEN p_projected->'analyzedSelectionIds' ELSE '[]'::jsonb END) WITH ORDINALITY source(value,n)
    ), mapped AS (
        SELECT s.original_id,min(e.n) AS first_position
        FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_native->'assessment'->'evidenceSelectionIds')='array'
            THEN p_native->'assessment'->'evidenceSelectionIds' ELSE '[]'::jsonb END)
            WITH ORDINALITY e(value,n) JOIN selections s ON s.model_id=e.value
        GROUP BY s.original_id
    ), evidence AS (
        SELECT count(*) AS evidence_count,coalesce(jsonb_agg(original_id ORDER BY first_position),'[]'::jsonb) AS ids
        FROM mapped
    ), normalized AS (
        SELECT CASE WHEN p_native->>'status'='uncertain' OR evidence_count=0 THEN 'unknown'
                 ELSE p_native->'assessment'->>'inferredGender' END AS gender,
               CASE WHEN p_native->>'status'='uncertain' OR evidence_count=0 THEN 'low'
                    WHEN p_native->'assessment'->>'confidence'='high' AND evidence_count<2 THEN 'medium'
                    ELSE p_native->'assessment'->>'confidence' END AS confidence,
               CASE WHEN p_native->>'status'='uncertain' OR evidence_count=0 THEN 'not_visible'
                    ELSE p_native->'assessment'->>'ownerConsistency' END AS owner,
               CASE WHEN p_native->>'status'='uncertain' THEN 'uncertain' ELSE p_native->>'accountContext' END AS context,
               CASE WHEN p_native->>'status'='uncertain' THEN '[]'::jsonb ELSE ids END AS ids
        FROM evidence
    )
    SELECT coalesce((SELECT p_native->>'status' IN ('ok','uncertain')
        AND (SELECT count(*) BETWEEN 1 AND 5 AND count(*)=count(DISTINCT original_id) FROM selections)
        AND p_projected=jsonb_build_object(
          'assessment',jsonb_build_object('inferredGender',gender,'confidence',confidence,'ownerConsistency',owner,'evidenceSelectionIds',ids),
          'routingDecision',CASE WHEN gender='male' AND confidence='high' AND owner='same_person'
                  THEN 'exclude_high_confidence_male' ELSE 'route_to_feature_analysis' END,
          'routingReason',CASE WHEN gender='male' AND confidence='high' AND owner='same_person'
                  THEN 'high_confidence_same_owner_male' ELSE 'conserve_female_recall' END,
          'analyzedSelectionIds',p_projected->'analyzedSelectionIds','v29AccountContext',context)
      FROM normalized),false);
$function$;

CREATE FUNCTION public.seal_paid_basic_010351_operation(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text,p_operation_key text,
    p_outcome jsonb,p_bundle_artifact_key text DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $function$
DECLARE
    v_op public.paid_basic_010351_operations%ROWTYPE;
    v_receipt public.analysis_v2_ai_result_checkpoints%ROWTYPE;
    v_candidate text;
BEGIN
    IF NOT public.paid_basic_010351_claim_open(p_request_id,p_job_key,p_claim_token,p_input_hash) THEN RETURN false; END IF;
    SELECT * INTO v_op FROM public.paid_basic_010351_operations
    WHERE (request_id,operation_key)=(p_request_id,p_operation_key) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    IF v_op.outcome IS NOT NULL
    THEN RETURN (v_op.outcome,v_op.bundle_artifact_key) IS NOT DISTINCT FROM (p_outcome,p_bundle_artifact_key); END IF;
    SELECT * INTO v_receipt FROM public.paid_basic_010351_settled_checkpoint(p_request_id,p_operation_key);
    IF NOT FOUND THEN RETURN false; END IF;
    IF v_op.stage='genderTriage' THEN
        IF jsonb_typeof(p_outcome) IS DISTINCT FROM 'array' OR p_bundle_artifact_key IS NOT NULL
           OR (SELECT array_agg(row.value->>'accountId' ORDER BY row.n) FROM jsonb_array_elements(p_outcome) WITH ORDINALITY row(value,n))
               IS DISTINCT FROM v_op.account_ids
           OR (SELECT array_agg(row->>'accountId' ORDER BY row->>'accountId')
               FROM jsonb_array_elements(v_receipt.result_json->'accounts') row)
               IS DISTINCT FROM (SELECT array_agg(id ORDER BY id) FROM unnest(v_op.account_ids) id)
           OR EXISTS (
               SELECT FROM jsonb_array_elements(p_outcome) item
               LEFT JOIN LATERAL (SELECT row FROM jsonb_array_elements(v_receipt.result_json->'accounts') row
                   WHERE row->>'accountId'=item->>'accountId') prior ON true
               WHERE item->>'source' IS DISTINCT FROM 'checkpoint' OR prior.row IS NULL
                 OR NOT public.paid_basic_010351_triage_projection_matches(prior.row,item->'result'))
        THEN RETURN false; END IF;
    ELSE
        SELECT c.candidate_id INTO STRICT v_candidate FROM public.paid_basic_010351_signed_scope(p_request_id) c
        WHERE c.candidate_sha=v_op.candidate_hashes[1];
        IF jsonb_typeof(p_outcome) IS DISTINCT FROM 'object'
           OR (p_outcome->>'scope',p_outcome->>'candidateId',p_outcome->>'sourceOperationKey',
               p_outcome->>'operationKey',p_outcome->>'bundleArtifactKey') IS DISTINCT FROM
               ('paid-basic-010351-signed-recovery-v1',v_candidate,v_op.source_operation,v_op.operation_key,p_bundle_artifact_key)
           OR public.analysis_v2_result_valid_media_context(p_outcome->'mediaContext') IS NOT TRUE
           OR jsonb_typeof(p_outcome->'isBusinessAccount') IS DISTINCT FROM 'boolean'
           OR (p_outcome->'mediaContext'->'selectionIds',p_outcome->'mediaContext'->'featureAnalyzedSelectionIds',
               p_outcome->'mediaContext'->'triageAnalyzedSelectionIds') IS DISTINCT FROM
               (p_outcome->'feature'->'analyzedSelectionIds',p_outcome->'feature'->'analyzedSelectionIds',
                p_outcome->'triage'->'analyzedSelectionIds')
           OR (p_outcome->'feature'->'features',p_outcome->>'resultHash') IS DISTINCT FROM
                 (v_receipt.result_json,v_receipt.result_hash)
           OR NOT public.analysis_v2_result_valid_public_copy(v_receipt.result_json->>'oneLineOverview',180)
           OR NOT EXISTS (SELECT FROM public.paid_basic_010351_operations t
                 WHERE (t.request_id,t.stage,t.position,t.operation_key)=(p_request_id,'genderTriage',v_op.position/2,p_outcome->>'triageOperationKey')
                   AND t.candidate_hashes[1+v_op.position%2]=v_op.candidate_hashes[1] AND t.outcome IS NOT NULL
                   AND (t.outcome->(v_op.position%2))->'result'=p_outcome->'triage')
           OR NOT EXISTS (
               SELECT FROM public.analysis_v2_media_artifacts m
               WHERE (m.request_id,m.registration_job_key,m.artifact_kind,m.artifact_key,m.content_sha256)
                   =(p_request_id,p_job_key,'media_bundle',p_bundle_artifact_key,p_outcome->>'bundleContentSha')
                 AND m.deleted_at IS NULL AND m.expires_at>statement_timestamp()
                 AND m.artifact_key IN (
                      encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||'bundle:'||
                         encode(sha256(convert_to('analysis-v2-candidate-bundle-v1'||chr(10)||v_candidate,'UTF8')),'hex'),'UTF8')),'hex'),
                      (SELECT encode(sha256(convert_to('analysis-v2-media-bundle-key:v2'||chr(10)||'["bundle:'||
                         encode(sha256(convert_to('analysis-v2-candidate-bundle-v1'||chr(10)||v_candidate,'UTF8')),'hex')||
                         '",['||string_agg('"'||encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||chr(10)||id,'UTF8')),'hex')||'"',',' ORDER BY n)||
                         ']]','UTF8')),'hex')
                       FROM jsonb_array_elements_text(p_outcome->'feature'->'analyzedSelectionIds') WITH ORDINALITY selected(id,n))))
        THEN RETURN false; END IF;
    END IF;
    UPDATE public.paid_basic_010351_operations SET outcome=p_outcome,bundle_artifact_key=p_bundle_artifact_key
    WHERE (request_id,operation_key)=(p_request_id,p_operation_key);
    RETURN true;
END;
$function$;

CREATE FUNCTION public.finish_paid_basic_010351_signed_recovery(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_input_hash text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $function$
BEGIN
    IF p_job_key IS DISTINCT FROM 'track:approved-feature-recovery:010351'
       OR NOT EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request_id)
    THEN RETURN false; END IF;
    PERFORM FROM public.analysis_requests r WHERE (r.id,r.status,r.error_message)
        =(p_request_id,'processing','ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j JOIN public.paid_basic_010351_signed_recovery a USING (request_id)
    WHERE (j.request_id,j.job_key,j.input_hash)=(p_request_id,p_job_key,p_input_hash)
      AND (CASE WHEN p_claim_token IS NOT NULL THEN
          (j.lease_token,j.status,j.claim_workload_role,j.claim_contract_version)=(p_claim_token,'processing','paid',2)
          AND j.lease_expires_at>clock_timestamp()
        ELSE j.status IN ('pending','processing') AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())
          AND (j.attempt_count>=7 OR a.started_at<=clock_timestamp()-interval '20 minutes')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request_id
                AND l.state IN ('leased','quarantined') AND l.expires_at>clock_timestamp()) END)
    FOR UPDATE OF j NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.analysis_pipeline_jobs SET status='completed',completed_at=clock_timestamp(),updated_at=clock_timestamp(),
        completion_token=coalesce(p_claim_token,gen_random_uuid()),completion_fanout_hash=md5('[]'),lease_token=NULL,lease_expires_at=NULL
    WHERE (request_id,job_key)=(p_request_id,p_job_key);
    UPDATE public.analysis_requests SET status='failed',background_processing=false WHERE id=p_request_id;
    RETURN true;
EXCEPTION WHEN lock_not_available THEN RETURN false;
END;
$function$;

CREATE FUNCTION public.reap_stale_paid_basic_010351_signed_recovery(p_request_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $function$
    SELECT coalesce((
        SELECT public.finish_paid_basic_010351_signed_recovery(j.request_id,j.job_key,NULL,j.input_hash)
        FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request_id,'track:approved-feature-recovery:010351')
          AND j.status IN ('pending','processing') AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())
    ),false);
$function$;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)',
         $old$    IF p_job_key='track:approved-feature-recovery:2047' THEN$old$,
         $new$    IF p_job_key='track:approved-feature-recovery:010351' THEN
        RETURN public.paid_basic_010351_claim_open(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
    END IF;
    IF p_job_key='track:approved-feature-recovery:2047' THEN$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.recovery_operation_key)=(v_run_id::UUID,v_operation_key))$old$,
         $new$IF EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a
             JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(a.request_id,'track:approved-feature-recovery:010351')
             WHERE a.request_id=v_run_id::uuid AND (j.status IN ('pending','processing') OR EXISTS (
                 SELECT FROM public.paid_basic_010351_operations p WHERE (p.request_id,p.operation_key)=(a.request_id,v_operation_key)))) THEN
            PERFORM public.assert_paid_basic_010351_reservation(v_run_id::uuid,v_operation_key,p_attempt,NULL,NULL,v_order_id);
        ELSIF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.recovery_operation_key)=(v_run_id::UUID,v_operation_key))$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$IF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
        WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key))$old$,
         $new$IF p_job_key='track:approved-feature-recovery:010351' OR EXISTS (
       SELECT FROM public.paid_basic_010351_operations p WHERE (p.request_id,p.operation_key)=(p_request_id,p_operation_key)) THEN
        PERFORM public.assert_paid_basic_010351_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token,NULL);
    ELSIF EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p
        WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key))$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_010351_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_010351_media_manifest(),
    public.paid_basic_010351_protected_sha(uuid,uuid),public.paid_basic_010351_signed_scope(uuid),
    public.paid_basic_010351_claim_open(uuid,text,uuid,text),public.start_paid_basic_010351_signed_recovery(uuid,text),
    public.load_paid_basic_010351_signed_recovery(uuid,text,uuid,text),public.paid_basic_010351_settled_checkpoint(uuid,text),
    public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb),
    public.assert_paid_basic_010351_reservation(uuid,text,integer,text,uuid,text),
    public.seal_paid_basic_010351_operation(uuid,text,uuid,text,text,jsonb,text),
    public.finish_paid_basic_010351_signed_recovery(uuid,text,uuid,text),public.reap_stale_paid_basic_010351_signed_recovery(uuid)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_010351_signed_recovery(uuid,text,uuid,text),
    public.bind_paid_basic_010351_operation(uuid,text,uuid,text,text,smallint,text[],text[],text,jsonb,jsonb),
    public.seal_paid_basic_010351_operation(uuid,text,uuid,text,text,jsonb,text),
    public.finish_paid_basic_010351_signed_recovery(uuid,text,uuid,text),public.reap_stale_paid_basic_010351_signed_recovery(uuid)
TO service_role;


CREATE FUNCTION public.materialize_paid_basic_010351_results(p_request uuid,p_revision integer,p_bundle integer)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $function$
DECLARE affected integer;
BEGIN
    IF NOT EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery a WHERE a.request_id=p_request) THEN RETURN; END IF;
    IF (p_revision,p_bundle) IS DISTINCT FROM (1,1)
       OR NOT public.paid_basic_010351_review_unchanged(p_request,p_bundle)
       OR NOT public.admin_paid_gender_review_eligible_v1(p_request)
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key,j.status)
           =(p_request,'track:approved-feature-recovery:010351','completed'))
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;

    UPDATE public.analysis_v2_candidate_feature_rows f
    SET terminal_classification='verified_female',classification_source='manual_review',unavailable_reason=NULL,
        media_context=op.outcome->'mediaContext',gender_operation_key=op.outcome->>'triageOperationKey',
        gender_result_hash=op.outcome->>'triageResultHash',feature_operation_key=op.operation_key,
        feature_result_hash=receipt.result_hash,appearance_grade=(receipt.result_json->>'appearanceGrade')::smallint,
        exposure_score=(receipt.result_json->>'exposureScore')::smallint,is_business_account=(op.outcome->>'isBusinessAccount')::boolean,
        feature_partner_evidence_strong=coalesce(receipt.result_json->>'partnerExclusionContext'='none' AND
            (receipt.result_json->>'marriageEvidence'='strong' OR receipt.result_json->>'partnerEvidence'='strong'),false),
        one_line_overview=receipt.result_json->>'oneLineOverview'
    FROM public.paid_basic_010351_operations op
    CROSS JOIN LATERAL public.paid_basic_010351_settled_checkpoint(p_request,op.operation_key) receipt
    JOIN public.analysis_v2_media_artifacts m ON (m.request_id,m.registration_job_key,m.artifact_kind,m.artifact_key,m.content_sha256)=
        (op.request_id,'track:approved-feature-recovery:010351','media_bundle',op.bundle_artifact_key,op.outcome->>'bundleContentSha')
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision,review.bundle_version)=(op.request_id,1,1)
    WHERE (op.request_id,op.stage)=(p_request,'featureAnalysis') AND op.outcome IS NOT NULL
      AND (receipt.result_json,receipt.result_hash)=(op.outcome->'feature'->'features',op.outcome->>'resultHash')
      AND (f.request_id,f.candidate_id,f.terminal_classification,f.unavailable_reason)=
          (op.request_id,op.outcome->>'candidateId','unavailable','ai_response')
      AND m.deleted_at IS NULL AND m.expires_at>statement_timestamp()
      AND review.decisions->>f.candidate_id='female'
      AND f.feature_operation_key IS NULL AND f.feature_result_hash IS NULL AND f.pre_feature_admission IS NULL
      AND encode(sha256(convert_to(f.candidate_id,'UTF8')),'hex')=op.candidate_hashes[1];
    GET DIAGNOSTICS affected=ROW_COUNT;
    IF affected<>7 THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;
END;
$function$;

CREATE FUNCTION public.paid_basic_010351_results_for_batch(p_request uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $function$
    SELECT coalesce((
        SELECT jsonb_set(p_envelope,'{paidGenderReview,retained010351Features}',
            jsonb_agg(op.outcome-ARRAY['mediaContext','isBusinessAccount','bundleContentSha'] ORDER BY op.position))
        FROM public.paid_basic_010351_operations op
        JOIN public.analysis_v2_paid_gender_applications a ON (a.request_id,a.revision,a.bundle_version)=(op.request_id,1,1)
        JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id,f.feature_operation_key,f.feature_result_hash)=
            (op.request_id,op.outcome->>'candidateId',op.operation_key,op.outcome->>'resultHash')
        WHERE (op.request_id,op.stage)=(p_request,'featureAnalysis') AND op.outcome IS NOT NULL
          AND p_envelope->'paidGenderReview'->'decisions'->>f.candidate_id='female'
          AND p_envelope->>'batch'='2'
          AND EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') item
            WHERE (item->>'candidateId',item->>'status')=(f.candidate_id,'analysis_unavailable'))
        HAVING count(*)=7
    ),p_envelope);
$function$;

DO $publication$
DECLARE patch record; definition text; matcher regprocedure;
    native_feature constant text := '      AND ai_result.result_hash = v_feature.feature_result_hash;';
    approved_feature constant text := $proof$
    IF NOT FOUND AND v_feature.classification_source='manual_review' THEN
        SELECT c.* INTO v_feature_ai
        FROM public.paid_basic_010351_operations op
        JOIN public.analysis_v2_paid_gender_applications applied ON (applied.request_id,applied.revision,applied.bundle_version)=(op.request_id,1,1)
        JOIN public.analysis_pipeline_jobs auxiliary ON (auxiliary.request_id,auxiliary.job_key,auxiliary.status)=
            (op.request_id,'track:approved-feature-recovery:010351','completed')
        JOIN LATERAL public.paid_basic_010351_settled_checkpoint(p_request_id,op.operation_key) c ON true
        WHERE (op.request_id,op.stage,op.outcome->>'candidateId')=(p_request_id,'featureAnalysis',v_feature.candidate_id)
          AND (c.result_hash,c.result_json)=(op.outcome->>'resultHash',op.outcome->'feature'->'features')
          AND (v_feature.feature_operation_key,v_feature.feature_result_hash,v_feature.media_context)=
              (c.operation_key,c.result_hash,op.outcome->'mediaContext');
    END IF;$proof$;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    END INTO STRICT selected FROM public.earlybird_orders o$old$,
         $new$        WHEN EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery s
              WHERE (s.request_id,s.order_id)=(p_request_id,o.id)) AND (p_revision,p_bundle_version)=(1,1) THEN 130
    END INTO STRICT selected FROM public.earlybird_orders o$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         'WHEN 121 THEN 67 END;','WHEN 121 THEN 67 WHEN 130 THEN 72 END;'),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    WITH outcomes AS MATERIALIZED ($old$,
         $new$    PERFORM public.materialize_paid_basic_010351_results(p_request_id,p_revision,p_bundle_version);

    WITH outcomes AS MATERIALIZED ($new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$               AND (p_revision,p_bundle_version)=(1,3)))$old$,
         $new$               AND (p_revision,p_bundle_version)=(1,3))
           OR ((p_revision,p_bundle_version)=(1,1) AND EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery s
                WHERE (s.request_id,s.order_id,s.primary_task_sha)=(p_request_id,o.id,p_task_fingerprint))))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$    ELSIF paid.paid_at < timestamp with time zone '2026-12-02 20:47:49+09' THEN$old$,
         $new$    ELSIF EXISTS (SELECT FROM public.paid_basic_010351_signed_recovery s WHERE (s.request_id,s.order_id)=(p_request_id,paid.id)) THEN
        selected_count := 130;
        publication_floor := 72;
    ELSIF paid.paid_at < timestamp with time zone '2026-12-02 20:47:49+09' THEN$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         'WHEN selected_count=121 THEN 5 ELSE 3 END)','WHEN selected_count IN (121,130) THEN 5 ELSE 3 END)'),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$AND NOT coalesce(public.paid_basic_2047_signed_review_matches(p_request_id,p_bundle_version),false))$old$,
         $new$AND NOT coalesce(public.paid_basic_2047_signed_review_matches(p_request_id,p_bundle_version),false)
           AND NOT coalesce(public.paid_basic_010351_review_unchanged(p_request_id,p_bundle_version),false))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$AND NOT coalesce(public.paid_basic_2047_signed_review_matches(p_request_id,p_bundle_version),false))$old$,
         $new$AND NOT coalesce(public.paid_basic_2047_signed_review_matches(p_request_id,p_bundle_version),false)
           AND NOT coalesce(public.paid_basic_010351_review_unchanged(p_request_id,p_bundle_version),false))$new$),
        ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
         $old$public.paid_basic_1601_feature_replay_for_batch(p_request_id,
                    public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint)))$old$,
         $new$public.paid_basic_010351_results_for_batch(p_request_id,public.paid_basic_1601_feature_replay_for_batch(p_request_id,
                    public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))))$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_010351_PUBLICATION_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
    FOREACH matcher IN ARRAY ARRAY[
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::regprocedure,
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb,uuid[])'::regprocedure
    ] LOOP
        definition:=pg_get_functiondef(matcher);
        IF cardinality(string_to_array(definition,native_feature))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_010351_PARTNER_ROUTINE_DRIFT %',matcher;
        END IF;
        EXECUTE replace(definition,native_feature,native_feature||approved_feature);
    END LOOP;
END;
$publication$;

REVOKE ALL ON FUNCTION public.paid_basic_010351_review_unchanged(uuid,integer),public.paid_basic_010351_original_result_available(uuid,text,text),
    public.paid_basic_010351_triage_projection_matches(jsonb,jsonb),
    public.materialize_paid_basic_010351_results(uuid,integer,integer),public.paid_basic_010351_results_for_batch(uuid,jsonb)
FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
