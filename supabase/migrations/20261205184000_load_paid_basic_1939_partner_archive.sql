BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Tie each preserved contact sheet to the candidate, exact original operation,
-- signed shortlist lineage, and its one fully settled original attempt.
CREATE FUNCTION public.paid_basic_1939_partner_archive_v1(p_request uuid)
RETURNS TABLE(source_request_id uuid,candidate_id text,operation_key text,result_hash text,
              archive_sha text,selection_artifact_key text,result_json jsonb,
              preparation jsonb)
LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT original.id,p.candidate_id::text,old.operation_key::text,body.result_hash::text,
           expected.archive_sha,expected.selection_artifact_key,body.result_json,
           CASE WHEN body.operation_key IS NOT NULL THEN
             jsonb_build_object('checkpoint',jsonb_set(public.analysis_v2_ai_result_checkpoint_json(body),
                  '{requestId}',to_jsonb(p_request)),'attempts',NULL)
           ELSE jsonb_build_object('checkpoint',NULL,'attempts',jsonb_build_array(
                  jsonb_set(public.analysis_v2_ai_attempt_json(old),'{requestId}',to_jsonb(p_request)))) END
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
    JOIN public.analysis_requests resumed ON (resumed.id,resumed.user_id,resumed.preflight_id,resumed.idempotency_key)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1')
    JOIN public.earlybird_vertex_incident_checkpoint_recoveries archive ON archive.order_id=paid.id
    JOIN public.analysis_requests original ON (original.id,original.user_id,original.idempotency_key,original.status)
        =(archive.source_request_id,paid.user_id,'earlybird:'||paid.id::text,'failed')
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision)=(original.id,1)
    JOIN public.analysis_v2_preliminary_score_rows p ON p.request_id=p_request
    JOIN (VALUES
        (4,'21c6394f3c94616a572f4052ef030d70469f50aad76cff373e92a12326969793','e114492bb862575dc7b8792160b518e0a3ba3fb2b8224cc2143b3885b6fb480e','aaa39a21189619827365029b8934c8a8176a0b0e3adb1f75b4f12bde2785d28a',true),
        (6,'0e36f5a0a32b0ced153ea4cbeec46f9206c18b2ceccb5208509f6a8877391f56','0e1c83e6fcea00b3022b5fe103aaf4a2d65476ed164414e7096b70126651a094','1c49c89e8d0b0f075420ae632d06a73fe8f9af5917aa330f1f434c6519cf03c2',true),
        (9,'35b205efcd5e396f69809e195c757de62e1782d341cd3b7340599712f239c417','c752d9c5f1f66789bf4213cd5b4a06e8e7747d969b95f5cb3d7cde570780252c','e213b8ccc4ebc49e745672a30a72128102b4590c2ff7b59465296c7fd84c89da',false)
    ) expected(rank,operation_sha,archive_sha,selection_artifact_key,successful)
        ON expected.rank=p.verification_shortlist_rank
    JOIN public.analysis_order_audit_candidates a ON (a.request_id,a.version,a.candidate_id)
        =(original.id,review.bundle_version,p.candidate_id)
    JOIN public.analysis_v2_ai_attempts old ON (old.request_id,old.job_key,old.stage,old.operation_key,old.attempt)
        =(original.id,'track:partner-safety:batch:0','partnerSafety',a.partner_safety_operation_key,1)
    JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt,b.model_name,b.model_location)
        =(original.id::text,paid.id::text,old.operation_key,old.attempt,old.model_name,old.location)
    LEFT JOIN public.analysis_v2_ai_result_checkpoints body ON (body.request_id,body.job_key,body.stage,body.operation_key)
        =(old.request_id,old.job_key,old.stage,old.operation_key)
    WHERE (paid.result_request_id,paid.status,paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw)
          =(p_request,'analysis_in_progress','basic',3900,3900)
      AND paid.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND paid.paid_at<timestamptz '2026-12-02 19:39:52+09'
      AND (resumed.status,f.status) IN (('failed','manual_review'),('processing','analysis_in_progress'))
      AND resumed.policy_versions_snapshot=original.policy_versions_snapshot
      AND public.paid_basic_1939_replay_marker_v1(paid.id,original.id) IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
        AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
      AND encode(sha256(convert_to(old.operation_key,'UTF8')),'hex')=expected.operation_sha
      AND old.status=CASE WHEN expected.successful THEN 'success' ELSE 'response_rejected' END
      AND old.finish_reason='STOP' AND old.usage_complete AND old.usage_metadata_status='complete'
      AND old.terminalized_at IS NOT NULL
      AND (b.state,b.usage_unknown,b.actual_cost_usd)=('settled',false,old.metered_estimated_cost_usd)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts duplicate
          WHERE (duplicate.request_id,duplicate.operation_key)=(original.id,old.operation_key)
            AND duplicate.attempt<>1)
      AND CASE WHEN expected.successful THEN
         body.result_hash=a.partner_safety_result_hash AND body.attempt=old.attempt
         AND body.reservation_token=old.reservation_token
         AND public.analysis_v2_valid_ai_result_envelope(body.result_json,body.result_canonical_json,body.result_hash)
         ELSE body.operation_key IS NULL AND a.partner_safety_result_hash IS NULL END;
$$;

CREATE FUNCTION public.load_paid_basic_1939_partner_archive_v1(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
    job public.analysis_pipeline_jobs%ROWTYPE;
    evidence jsonb;
BEGIN
    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;
    job:=public.analysis_v2_assert_result_job_fence(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
    IF (job.job_key,job.dispatch_generation,job.attempt_count) IS DISTINCT FROM ('track:partner-safety:batch:0',3,2) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_ARCHIVE_CLAIM_DRIFT';
    END IF;
    SELECT jsonb_build_object('sourceRequestId',min(a.source_request_id::text),
        'entries',jsonb_agg(jsonb_build_object('candidateId',a.candidate_id,'operationKey',a.operation_key,
         'resultHash',a.result_hash,'archiveSha',a.archive_sha,'selectionArtifactKey',a.selection_artifact_key) ORDER BY a.candidate_id))
        INTO evidence FROM public.paid_basic_1939_partner_archive_v1(p_request_id) a
        HAVING count(*)=3 AND count(DISTINCT a.source_request_id)=1 AND count(a.result_hash)=2;
    IF evidence IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_ARCHIVE_UNAVAILABLE'; END IF;
    RETURN evidence;
END;
$$;

DO $migration$
DECLARE
    routine regprocedure;
    definition text;
    anchor text;
    addition text;
BEGIN
    routine:='public.load_analysis_v2_ai_preparation(uuid,text)'::regprocedure;
    definition:=pg_get_functiondef(routine);
    anchor:='    SELECT checkpoint.*';
    addition:=$prep$    IF p_operation_key LIKE 'partner-safety:%' AND public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN
        SELECT archived.preparation INTO v_attempts FROM public.paid_basic_1939_partner_archive_v1(p_request_id) archived
        WHERE archived.operation_key=p_operation_key AND EXISTS (
            SELECT FROM public.analysis_pipeline_jobs j
            WHERE (j.request_id,j.job_key,j.status,j.dispatch_generation,j.attempt_count)
                =(p_request_id,'track:partner-safety:batch:0','processing',3,2)
              AND j.lease_expires_at>statement_timestamp());
        IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_ARCHIVE_OPERATION_BLOCKED'; END IF;
        RETURN v_attempts;
    END IF;
$prep$;
    IF cardinality(string_to_array(definition,anchor))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_PREPARATION_DRIFT'; END IF;
    EXECUTE replace(definition,anchor,addition||anchor);

    routine:='public.analysis_v2_ai_fallback_evidence_matches(uuid,text,text,text)'::regprocedure;
    definition:=pg_get_functiondef(routine);
    anchor:='    ), FALSE);';
    addition:=$fallback$    ), FALSE) OR (
        p_stage='partnerSafety' AND p_job_key='track:partner-safety:batch:0'
        AND EXISTS (SELECT FROM public.paid_basic_1939_partner_archive_v1(p_request_id) a
          WHERE a.operation_key=p_operation_key AND a.result_hash IS NULL)
    );$fallback$;
    IF cardinality(string_to_array(definition,anchor))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_FALLBACK_DRIFT'; END IF;
    EXECUTE replace(definition,anchor,addition);

    FOREACH routine IN ARRAY ARRAY[
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::regprocedure,
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb,uuid[])'::regprocedure
    ] LOOP
        definition:=pg_get_functiondef(routine);
        anchor:=$anchor$          AND ai_result.result_hash = p_value->>'aiResultHash';
        IF NOT FOUND THEN$anchor$;
        addition:=$read$          AND ai_result.result_hash = p_value->>'aiResultHash';
        IF NOT FOUND AND p_partner_job_key='track:partner-safety:batch:0' THEN
            SELECT archive.result_json INTO v_partner_ai.result_json
            FROM public.paid_basic_1939_partner_archive_v1(p_request_id) archive
            WHERE (archive.candidate_id,archive.operation_key,archive.result_hash)=
                (p_value->>'candidateId',p_value->>'operationKey',p_value->>'aiResultHash');
        END IF;
        IF NOT FOUND THEN$read$;
        IF cardinality(string_to_array(definition,anchor))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_WRITER_DRIFT'; END IF;
        definition:=replace(definition,anchor,addition);
        anchor:='    v_source := p_value->>''source'';';
        addition:=$source$
    IF p_partner_job_key='track:partner-safety:batch:0'
       AND public.paid_basic_1939_replay_was_registered_v1(p_request_id)
       AND (EXISTS (SELECT FROM public.paid_basic_1939_partner_archive_v1(p_request_id) archive
              WHERE archive.candidate_id=p_value->>'candidateId')
           IS DISTINCT FROM (v_source IN ('gemini','safe_fallback'))
         OR (v_source IN ('gemini','safe_fallback') AND NOT EXISTS (
             SELECT FROM public.paid_basic_1939_partner_archive_v1(p_request_id) archive
             WHERE (archive.candidate_id,archive.operation_key)=(p_value->>'candidateId',p_value->>'operationKey')
               AND archive.result_hash IS NOT DISTINCT FROM p_value->>'aiResultHash'
               AND (archive.result_hash IS NULL)=(v_source='safe_fallback')))) THEN
        RETURN FALSE;
    END IF;$source$;
        IF cardinality(string_to_array(definition,anchor))<>2 THEN RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_WRITER_SOURCE_DRIFT'; END IF;
        EXECUTE replace(definition,anchor,anchor||addition);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_1939_partner_archive_v1(uuid),
    public.load_paid_basic_1939_partner_archive_v1(uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_1939_partner_archive_v1(uuid,text,uuid,text) TO service_role;
COMMIT;
