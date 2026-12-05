BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '25s';

-- Read the retained original scheduler bodies with their actual receipt and
-- audit bindings. The operator's classification is a separate projection.
-- This routine does not authorize a new request, provider run or model call.
CREATE FUNCTION public.load_paid_basic_1939_retained_profile_source_v1(p_order uuid, p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' SET TimeZone = 'UTC' AS $$
    WITH source AS MATERIALIZED (
        SELECT r.id AS request_id, g.bundle_version, g.revision, g.decisions, g.operator_hash
        FROM public.earlybird_orders o
        JOIN public.analysis_requests r ON (r.id,r.user_id)=(p_source,o.user_id)
        JOIN public.analysis_preflights pf ON (pf.id,pf.user_id)=(r.preflight_id,o.user_id)
        JOIN public.users buyer ON (buyer.id,buyer.lifecycle)=(o.user_id,'active')
        JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id,g.revision)=(r.id,1)
        JOIN public.analysis_order_audit_bundles b ON (b.request_id,b.version)=(r.id,g.bundle_version)
        WHERE o.id=p_order
          AND o.paid_at>=timestamptz '2026-12-02 19:39:51+09'
          AND o.paid_at<timestamptz '2026-12-02 19:39:52+09'
          AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('basic',3900,3900)
          AND o.status IN ('paid','analysis_in_progress') AND NOT o.operator_paid_checkout_pilot
          AND o.seller_reference_confirmed_at IS NOT NULL AND o.payment_id IS NOT NULL
          AND o.actual_groble_product_id=o.expected_groble_product_id
          AND r.idempotency_key='earlybird:'||o.id::text
          AND (r.status,r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)
              =('failed','v2','production','basic')
          AND r.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
          AND r.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
          AND (pf.status,pf.access_mode,pf.consumed_request_id)=('consumed','production',r.id)
          AND pf.policy_versions_snapshot=r.policy_versions_snapshot
          AND public.paid_result_target_matches_v1(r.id,r.target_instagram_id,o.target_instagram_id,o.target_instagram_id)
          AND (r.exclusion_decision_snapshot,r.excluded_instagram_id) IS NOT DISTINCT FROM
              (o.exclusion_decision,o.excluded_instagram_id)
          AND (b.public_total,b.target_post_count,b.target_comments_collected,b.target_likes_collected)=(37,0,0,0)
          AND g.revision=(SELECT max(x.revision) FROM public.analysis_v2_paid_gender_reviews x WHERE x.request_id=r.id)
          AND b.version=(SELECT max(x.version) FROM public.analysis_order_audit_bundles x WHERE x.request_id=r.id)
          AND (SELECT sum(t.item_count) FROM public.analysis_v2_dag_batch_topology t
                WHERE (t.request_id,t.topology_kind)=(r.id,'profile'))=37
          AND EXISTS (SELECT FROM public.earlybird_webhook_events w
              WHERE (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.disposition,w.event_type)=
                  (o.id,o.payment_id,o.expected_groble_product_id,o.actual_amount_krw,'accepted','payment.completed'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id
              AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0
                   OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate WHERE duplicate.payment_id=o.payment_id AND duplicate.id<>o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries final WHERE final.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id)
    ), roster AS MATERIALIZED (
        SELECT c.*, source.decisions->>c.candidate_id AS operator_decision
        FROM source JOIN public.analysis_order_audit_candidates c
          ON (c.request_id,c.version)=(source.request_id,source.bundle_version)
        WHERE NOT c.is_private AND c.candidate_id=public.analysis_v2_result_candidate_id(c.username)
    ), settled_operations AS MATERIALIZED (
        SELECT s.job_key,s.operation_key,s.stage,s.result_json,a.status AS source_status,a.attempt AS source_attempt
        FROM source
        JOIN public.analysis_v2_scheduler_operations s ON s.request_id=source.request_id
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage)
          =(s.request_id,s.job_key,s.operation_key,s.stage)
        JOIN public.vertex_ai_budget_reservations b
          ON (b.run_id,b.order_id,b.operation_key,b.attempt,b.model_name,b.model_location)
           =(a.request_id::text,p_order::text,a.operation_key,a.attempt,a.model_name,a.location)
        WHERE s.status='ready' AND s.job_key~'^track:profile-ai:batch:[0-9]+$'
          AND s.stage IN ('genderTriage','featureAnalysis')
          AND s.result_json->>'operationKey'=s.operation_key
          AND a.finish_reason='STOP' AND a.usage_complete AND a.terminalized_at<=s.completed_at
          AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd=a.metered_estimated_cost_usd
          AND (a.status='success' OR (a.status='response_rejected' AND s.stage='featureAnalysis'
               AND public.analysis_v2_has_repaired_feature_lineage_v1(s.request_id,s.job_key,s.operation_key,s.result_json->>'resultHash')))
    ), recovered AS MATERIALIZED (
        SELECT c.candidate_id,c.username,c.final_gender_output,c.operator_decision,c.account_context,c.mutual_ordinal,
            c.gender_operation_key,c.gender_result_hash,c.feature_operation_key,c.feature_result_hash,
            triage.job_key,member.value AS triage_member,triage.source_attempt AS triage_source_attempt,
            feature.result_json AS feature_payload,feature.source_status AS feature_source_status,
            feature.source_attempt AS feature_source_attempt
        FROM roster c
        JOIN settled_operations triage ON (triage.stage,triage.operation_key)=('genderTriage',c.gender_operation_key)
          AND triage.source_status='success'
          AND public.analysis_v2_gender_scheduler_contains_hash(triage.result_json,triage.operation_key,c.gender_result_hash)
        CROSS JOIN LATERAL jsonb_array_elements(triage.result_json->'results') member(value)
        LEFT JOIN settled_operations feature ON (feature.job_key,feature.stage,feature.operation_key)
          =(triage.job_key,'featureAnalysis',c.feature_operation_key)
          AND feature.result_json->>'source'='checkpoint'
          AND feature.result_json->>'resultHash'=c.feature_result_hash
          AND public.analysis_v2_valid_ai_result_envelope(
            feature.result_json->'result'->'features',
            public.analysis_v2_ai_canonical_json_text(feature.result_json->'result'->'features'),c.feature_result_hash)
        WHERE member.value->>'accountId'~'^account:[a-f0-9]{64}$'
          AND member.value->>'source'='checkpoint'
          AND public.analysis_v2_valid_ai_result_envelope(
            member.value->'result'->'assessment',
            public.analysis_v2_ai_canonical_json_text(member.value->'result'->'assessment'),c.gender_result_hash)
    ), witnessed AS (
        SELECT recovered.*,jsonb_build_object(
            'candidateId',candidate_id,'username',username,'sourceGender',final_gender_output,
            'operatorGender',operator_decision,'accountContext',account_context,'mutualOrdinal',mutual_ordinal,
            'jobKey',job_key,'triageOperationKey',gender_operation_key,'triageResultHash',gender_result_hash,
            'triageMember',triage_member,'triageSourceAttempt',triage_source_attempt,
            'featureOperationKey',feature_operation_key,'featureResultHash',feature_result_hash,
            'featurePayload',feature_payload,'featureSourceStatus',feature_source_status,'featureSourceAttempt',feature_source_attempt
        ) AS witness
        FROM recovered
    ), accepted AS (
        SELECT jsonb_agg(witness ORDER BY candidate_id) AS people,
            string_agg(encode(extensions.digest(convert_to(public.analysis_v2_ai_canonical_json_text(witness),'UTF8'),
                'sha256'),'hex'),chr(10) ORDER BY candidate_id) AS witness_hashes
        FROM witnessed
        HAVING count(*)=37 AND count(DISTINCT candidate_id)=37
           AND count(DISTINCT (gender_operation_key,triage_member->>'accountId'))=37
           AND count(feature_payload)=27 AND count(DISTINCT feature_operation_key)=27
           AND count(*) FILTER (WHERE feature_source_status='response_rejected')=1
           AND count(*) FILTER (WHERE feature_operation_key IS NULL AND final_gender_output='male')=10
           AND count(*) FILTER (WHERE coalesce(operator_decision,final_gender_output)='female' AND feature_source_status='success')=12
           AND count(*) FILTER (WHERE coalesce(operator_decision,final_gender_output)='male')=20
           AND count(*) FILTER (WHERE coalesce(operator_decision,final_gender_output)='unknown')=5
    )
    SELECT jsonb_build_object('revision',source.revision,'bundleVersion',source.bundle_version,'people',accepted.people,
        'sourceDigest',encode(extensions.digest(convert_to(
            'paid-basic-1939-profile-source:v1'||chr(10)||p_order::text||chr(10)||p_source::text||chr(10)||
            source.operator_hash||chr(10)||source.bundle_version::text||chr(10)||source.revision::text||chr(10)||
            accepted.witness_hashes,'UTF8'),'sha256'),'hex'))
    FROM source CROSS JOIN accepted
    WHERE NOT EXISTS (SELECT FROM jsonb_each_text(source.decisions) decision
        WHERE decision.value NOT IN ('male','female','unknown') OR NOT EXISTS
            (SELECT FROM roster c WHERE c.candidate_id=decision.key));
$$;

-- Materialize ready scheduler envelopes only after the normal paid successor
-- has a live profile claim. Store links to the original attempts, never copies
-- of the attempt or cost rows. This is safe to repeat under the same lineage.
CREATE FUNCTION public.rehydrate_paid_basic_1939_profile_batch_v1(
    p_order uuid,p_source uuid,p_successor uuid,p_job text,p_claim uuid,p_input_hash text,p_source_digest text
) RETURNS integer LANGUAGE plpgsql SET search_path='' SET TimeZone = 'UTC' AS $$
DECLARE
    evidence jsonb;
    batch_number integer;
    batch_people jsonb;
    expected_size integer;
    wanted_count integer;
    operation record;
    prior public.analysis_v2_scheduler_operations%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
BEGIN
    IF p_source IS NOT DISTINCT FROM p_successor OR coalesce(p_job,'')!~'^track:profile-ai:batch:[0-9]{1,2}$'
       OR coalesce(p_source_digest,'')!~'^[a-f0-9]{64}$' THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PROFILE_REPLAY_INVALID';
    END IF;
    evidence:=public.load_paid_basic_1939_retained_profile_source_v1(p_order,p_source);
    IF evidence->>'sourceDigest' IS DISTINCT FROM p_source_digest THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_SOURCE_DIGEST_DRIFT';
    END IF;

    job:=public.analysis_v2_assert_result_job_fence(p_successor,p_job,p_claim,p_input_hash);
    IF (job.claim_workload_role,job.claim_contract_version) IS DISTINCT FROM ('paid'::text,2) OR NOT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_successor)
        JOIN public.analysis_requests r ON (r.id,r.user_id)=(p_successor,paid.user_id)
        JOIN public.analysis_requests original ON (original.id,original.user_id)=(p_source,paid.user_id)
        WHERE (paid.id,paid.result_request_id,paid.preflight_id,paid.status)=(p_order,r.id,r.preflight_id,'analysis_in_progress')
          AND f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
          AND (r.pipeline_version,r.status,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','processing','production','basic')
          AND r.idempotency_key='earlybird:'||paid.id::text||'.r1'
          AND r.policy_versions_snapshot=original.policy_versions_snapshot
          AND (r.target_instagram_id,r.exclusion_decision_snapshot,r.excluded_instagram_id) IS NOT DISTINCT FROM
              (paid.target_instagram_id,paid.exclusion_decision,paid.excluded_instagram_id)
    ) THEN RAISE EXCEPTION 'PAID_BASIC_1939_SUCCESSOR_FENCE_INVALID'; END IF;

    batch_number:=split_part(p_job,':',4)::integer;
    SELECT current_batch.item_count INTO expected_size
    FROM public.analysis_v2_dag_batch_topology current_batch
    JOIN public.analysis_v2_dag_batch_topology old_batch
      ON (old_batch.request_id,old_batch.topology_kind,old_batch.batch,old_batch.input_hash,old_batch.item_count)
       =(p_source,current_batch.topology_kind,current_batch.batch,current_batch.input_hash,current_batch.item_count)
    WHERE (current_batch.request_id,current_batch.topology_kind,current_batch.batch)=(p_successor,'profile',batch_number);
    SELECT jsonb_agg(value) INTO batch_people FROM jsonb_array_elements(evidence->'people')
    WHERE value->>'jobKey'=p_job;
    IF expected_size IS NULL OR expected_size<=0 OR jsonb_array_length(batch_people) IS DISTINCT FROM expected_size THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PROFILE_TOPOLOGY_DRIFT';
    END IF;

    wanted_count:=0;
    FOR operation IN
        SELECT 'genderTriage' AS stage,b.value->>'triageOperationKey' AS key,
            (b.value->>'triageSourceAttempt')::smallint AS attempt,
            jsonb_agg(b.value->'triageMember' ORDER BY b.value->'triageMember'->>'accountId') AS payload
        FROM jsonb_array_elements(batch_people) b(value) GROUP BY 2,3
        UNION ALL
        SELECT 'featureAnalysis',b.value->>'featureOperationKey',(b.value->>'featureSourceAttempt')::smallint,b.value->'featurePayload'
        FROM jsonb_array_elements(batch_people) b(value) WHERE b.value->>'featureOperationKey' IS NOT NULL
    LOOP
        SELECT * INTO STRICT prior FROM public.analysis_v2_scheduler_operations s
        WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)=(p_source,p_job,operation.key,operation.stage,'ready');
        IF operation.payload IS DISTINCT FROM (CASE WHEN operation.stage='genderTriage' THEN
            (SELECT jsonb_agg(member ORDER BY member->>'accountId') FROM jsonb_array_elements(prior.result_json->'results') member)
            ELSE prior.result_json END) THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_OPERATION_PAYLOAD_DRIFT';
        END IF;
        INSERT INTO public.analysis_v2_scheduler_operations (
            request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,result_json,completed_at
        ) VALUES (p_successor,p_job,operation.key,operation.stage,'ready',p_claim,job.lease_expires_at,prior.result_json,clock_timestamp())
        ON CONFLICT (request_id,operation_key) DO NOTHING;
        IF NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations existing
            WHERE (existing.request_id,existing.job_key,existing.operation_key,existing.stage,existing.status,existing.result_json)
              =(p_successor,p_job,operation.key,operation.stage,'ready',prior.result_json)) THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_SUCCESSOR_OPERATION_CONFLICT';
        END IF;
        INSERT INTO public.paid_coupon_ai_result_reuses(request_id,operation_key,source_request_id,source_attempt)
        VALUES (p_successor,operation.key,p_source,operation.attempt) ON CONFLICT (request_id,operation_key) DO NOTHING;
        IF NOT EXISTS (SELECT FROM public.paid_coupon_ai_result_reuses saved
            WHERE (saved.request_id,saved.operation_key,saved.source_request_id,saved.source_attempt)
              =(p_successor,operation.key,p_source,operation.attempt)) THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_SUCCESSOR_ATTEMPT_CONFLICT';
        END IF;
        wanted_count:=wanted_count+1;
    END LOOP;
    IF job.lease_expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'ANALYSIS_V2_RESULT_FENCE_MISMATCH'; END IF;
    RETURN wanted_count;
END;
$$;

-- Both the profile writer and partner writer already verify byte-equivalent
-- scheduler results using analysis_v2_feature_reuse_matches. Add only the new
-- payment lineage to that existing check, without granting a wider replay source.
CREATE FUNCTION public.paid_basic_1939_reused_feature_source_v1(p_successor uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_successor)
        JOIN public.analysis_requests successor ON (successor.id,successor.user_id)=(p_successor,paid.user_id)
        JOIN public.analysis_requests original ON (original.id,original.user_id)=(p_source,paid.user_id)
        JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id,g.revision)=(original.id,1)
        WHERE paid.result_request_id=successor.id AND paid.preflight_id=successor.preflight_id
          AND paid.paid_at>=timestamptz '2026-12-02 19:39:51+09'
          AND paid.paid_at<timestamptz '2026-12-02 19:39:52+09'
          AND (paid.status,paid.plan_id,paid.actual_amount_krw)=('analysis_in_progress','basic',3900)
          AND f.status='analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
          AND (original.status,successor.status)=('failed','processing')
          AND successor.policy_versions_snapshot=original.policy_versions_snapshot
          AND original.idempotency_key='earlybird:'||paid.id::text
          AND successor.idempotency_key=original.idempotency_key||'.r1'
          AND g.revision=(SELECT max(r.revision) FROM public.analysis_v2_paid_gender_reviews r WHERE r.request_id=original.id)
          AND g.bundle_version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=original.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
              AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0
                   OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
    );
$$;

DO $migration$
DECLARE
    definition text:=pg_get_functiondef('public.analysis_v2_feature_reuse_matches(uuid,text,text,text,text,uuid[])'::regprocedure);
    prior constant text:='AND reuse.source_request_id = ANY(p_verified_sources)';
BEGIN
    IF cardinality(string_to_array(definition,prior))<>2 THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_FEATURE_PROOF_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition,prior,$new$AND (reuse.source_request_id = ANY(p_verified_sources)
              OR (p_stage='featureAnalysis' AND public.paid_basic_1939_reused_feature_source_v1(p_request_id,reuse.source_request_id)))$new$);
END;
$migration$;

REVOKE ALL ON FUNCTION public.load_paid_basic_1939_retained_profile_source_v1(uuid,uuid),
    public.rehydrate_paid_basic_1939_profile_batch_v1(uuid,uuid,uuid,text,uuid,text,text),
    public.paid_basic_1939_reused_feature_source_v1(uuid,uuid)
FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
