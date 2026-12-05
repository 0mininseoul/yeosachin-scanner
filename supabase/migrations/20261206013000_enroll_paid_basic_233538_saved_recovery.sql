BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.load_paid_basic_233538_retained_source_v1(p_order uuid,p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    WITH source AS MATERIALIZED (
        SELECT r.id,g.bundle_version,g.revision,g.decisions,g.operator_hash,b.bundle_hash,b.mutual_list_hash
        FROM public.earlybird_orders o
        JOIN public.users u ON (u.id,u.lifecycle,u.account_class,u.traffic_class)=(o.user_id,'active','production','external')
        JOIN public.analysis_requests r ON (r.id,r.user_id,r.idempotency_key)=(p_source,o.user_id,'earlybird:'||o.id::text)
        JOIN public.analysis_preflights pf ON (pf.id,pf.user_id,pf.consumed_request_id)=(r.preflight_id,o.user_id,r.id)
        JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id,g.revision,g.bundle_version)=(r.id,1,3)
        JOIN public.analysis_order_audit_bundles b ON (b.request_id,b.version)=(r.id,g.bundle_version)
        WHERE o.id=p_order AND o.paid_at>=timestamptz '2026-12-02 23:35:38+09'
          AND o.paid_at<timestamptz '2026-12-02 23:35:39+09'
          AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('basic',3900,3900)
          AND o.status IN ('paid','analysis_in_progress') AND NOT o.operator_paid_checkout_pilot
          AND o.seller_reference_confirmed_at IS NOT NULL AND o.payment_id IS NOT NULL
          AND o.actual_groble_product_id=o.expected_groble_product_id
          AND (r.status,r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('failed','v2','production','basic')
          AND (r.policy_versions_snapshot->>'aiStage',r.policy_versions_snapshot->>'scheduler')=('ai-stage-policy-v2.11','ai-scheduler-v1')
          AND NOT r.public_display_name_triage
          AND (pf.status,pf.access_mode)=('consumed','production') AND pf.policy_versions_snapshot=r.policy_versions_snapshot
          AND public.paid_result_target_matches_v1(r.id,r.target_instagram_id,o.target_instagram_id,o.target_instagram_id)
          AND r.target_instagram_id='retained.'||substr(replace(r.id::text,'-',''),1,20)
          AND r.exclusion_decision_snapshot='skip' AND r.excluded_instagram_id IS NULL
          AND pf.pii_scrubbed_at IS NOT NULL AND o.exclusion_decision='exclude' AND o.excluded_instagram_id IS NOT NULL
          AND NOT EXISTS (SELECT FROM public.analysis_order_audit_candidates excluded
              WHERE (excluded.request_id,excluded.version)=(r.id,g.bundle_version)
                AND lower(excluded.username)=lower(o.excluded_instagram_id))
          AND (b.plan_id,b.access_mode,b.public_total,b.followers_collected,b.following_collected,b.target_post_count)=('basic','production',19,75,97,0)
          AND coalesce(b.target_comments_collected,0)=0 AND coalesce(b.target_likes_collected,0)=0
          AND (b.order_id IS NULL OR b.order_id=o.id)
          AND g.revision=(SELECT max(x.revision) FROM public.analysis_v2_paid_gender_reviews x WHERE x.request_id=r.id)
          AND g.bundle_version=(SELECT max(x.version) FROM public.analysis_order_audit_bundles x WHERE x.request_id=r.id)
          AND (SELECT count(*)=1 AND min(t.batch)=0 AND sum(t.item_count)=19 FROM public.analysis_v2_dag_batch_topology t
               WHERE (t.request_id,t.topology_kind)=(r.id,'profile')) IS TRUE
          AND EXISTS (SELECT FROM public.earlybird_webhook_events w
              WHERE (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.disposition,w.event_type)=
                  (o.id,o.payment_id,o.expected_groble_product_id,3900,'accepted','payment.completed'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id
              AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0
                   OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders duplicate WHERE duplicate.payment_id=o.payment_id AND duplicate.id<>o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results final WHERE final.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries final WHERE final.request_id=r.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=o.id)
    ), roster AS MATERIALIZED (
        SELECT c.*,source.decisions->>c.candidate_id AS operator_decision,
            coalesce(source.decisions->>c.candidate_id,c.final_gender_output) AS signed_gender
        FROM source JOIN public.analysis_order_audit_candidates c ON (c.request_id,c.version)=(source.id,source.bundle_version)
        WHERE NOT c.is_private AND c.mutual_ordinal IS NOT NULL AND c.candidate_id=public.analysis_v2_result_candidate_id(c.username)
    ), settled AS MATERIALIZED (
        SELECT s.operation_key,s.stage,s.result_json,a.status,a.attempt
        FROM source
        JOIN public.analysis_v2_scheduler_operations s ON s.request_id=source.id
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key,a.stage)=(s.request_id,s.job_key,s.operation_key,s.stage)
        JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt,b.model_name,b.model_location)=
            (a.request_id::text,p_order::text,a.operation_key,a.attempt,a.model_name,a.location)
        WHERE (s.status,s.job_key)=('ready','track:profile-ai:batch:0')
          AND s.stage IN ('genderTriage','featureAnalysis') AND s.result_json->>'operationKey'=s.operation_key
          AND a.finish_reason='STOP' AND a.usage_complete AND a.terminalized_at<=s.completed_at
          AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd=a.metered_estimated_cost_usd
          AND (a.status='success' OR (a.status='response_rejected' AND s.stage='featureAnalysis'
               AND public.analysis_v2_has_repaired_feature_lineage_v1(s.request_id,s.job_key,s.operation_key,s.result_json->>'resultHash')))
    ), witnesses AS MATERIALIZED (
        SELECT c.*,triage.member,triage.attempt AS triage_attempt,feature.result_json AS feature_payload,
            feature.status AS feature_status,feature.attempt AS feature_attempt,
            triage.member IS NULL AS manual_only
        FROM roster c
        LEFT JOIN LATERAL (
            SELECT s.attempt,x.member FROM settled s
            CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.result_json->'results')='array'
                THEN s.result_json->'results' ELSE '[]'::jsonb END) x(member)
            WHERE (s.stage,s.operation_key,s.status)=('genderTriage',c.gender_operation_key,'success')
              AND x.member->>'source'='checkpoint' AND x.member->>'accountId'~'^account:[a-f0-9]{64}$'
              AND public.analysis_v2_valid_ai_result_envelope(x.member->'result'->'assessment',
                  public.analysis_v2_ai_canonical_json_text(x.member->'result'->'assessment'),c.gender_result_hash)
        ) triage ON true
        LEFT JOIN settled feature ON (feature.stage,feature.operation_key)=('featureAnalysis',c.feature_operation_key)
          AND (feature.result_json->>'source',feature.result_json->>'resultHash')=('checkpoint',c.feature_result_hash)
          AND public.analysis_v2_valid_ai_result_envelope(feature.result_json->'result'->'features',
              public.analysis_v2_ai_canonical_json_text(feature.result_json->'result'->'features'),c.feature_result_hash)
        WHERE (triage.member IS NOT NULL OR (c.operator_decision='male' AND c.gender_operation_key IS NULL
            AND c.gender_result_hash IS NULL AND c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL))
          AND ((c.feature_operation_key IS NULL AND c.feature_result_hash IS NULL) OR feature.result_json IS NOT NULL)
    ), canonical AS (
        SELECT w.*,jsonb_build_object(
            'candidateId',candidate_id,'username',username,'sourceGender',final_gender_output,
            'operatorGender',operator_decision,'accountContext',account_context,'mutualOrdinal',mutual_ordinal,
            'jobKey','track:profile-ai:batch:0','manualOnly',manual_only,'signedGender',signed_gender,
            'triageOperationKey',gender_operation_key,'triageResultHash',gender_result_hash,
            'triageMember',member,'triageSourceAttempt',triage_attempt,
            'featureOperationKey',feature_operation_key,'featureResultHash',feature_result_hash,
            'featurePayload',feature_payload,'featureSourceStatus',feature_status,'featureSourceAttempt',feature_attempt
        ) AS witness FROM witnesses w
    ), accepted AS (
        SELECT jsonb_agg(witness ORDER BY candidate_id) AS people,
            string_agg(encode(sha256(convert_to(public.analysis_v2_ai_canonical_json_text(witness),'UTF8')),'hex'),
                chr(10) ORDER BY candidate_id) AS hashes
        FROM canonical
        HAVING (SELECT count(*) FROM roster)=19 AND count(*)=19
          AND count(DISTINCT candidate_id)=19 AND count(DISTINCT mutual_ordinal)=19
          AND count(*) FILTER (WHERE manual_only)=1
          AND count(DISTINCT (gender_operation_key,member->>'accountId')) FILTER (WHERE NOT manual_only)=18
          AND count(feature_payload)=14 AND count(DISTINCT feature_operation_key)=14
          AND count(*) FILTER (WHERE feature_status='response_rejected')=1
          AND count(*) FILTER (WHERE signed_gender='male')=14
          AND count(*) FILTER (WHERE signed_gender='female' AND feature_payload IS NOT NULL)=5
    )
    SELECT jsonb_build_object('revision',source.revision,'bundleVersion',source.bundle_version,'people',accepted.people,
        'sourceDigest',encode(sha256(convert_to(concat_ws(chr(10),'paid-basic-233538-profile-source:v1',p_order::text,p_source::text,
            source.operator_hash,source.bundle_version::text,source.revision::text,source.bundle_hash,source.mutual_list_hash,accepted.hashes),
            'UTF8')),'hex'))
    FROM source CROSS JOIN accepted
    WHERE NOT EXISTS (SELECT FROM jsonb_each_text(source.decisions) d
        WHERE d.value NOT IN ('male','female','unknown') OR NOT EXISTS (SELECT FROM roster c WHERE c.candidate_id=d.key));
$$;

CREATE FUNCTION public.paid_basic_233538_provider_digest_v1(p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(r) ORDER BY r.job_key,r.operation_key)::text,'UTF8')),'hex')
    FROM public.analysis_v2_provider_runs r
    WHERE r.request_id=p_source AND (r.logical_provider,r.status)=('apify','succeeded')
      AND r.run_id IS NOT NULL AND r.run_started_at IS NOT NULL AND r.terminalized_at IS NOT NULL
      AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL
    HAVING count(*)=4 AND count(DISTINCT r.run_id)=4
       AND (SELECT count(*) FROM public.analysis_v2_provider_runs total WHERE total.request_id=p_source)=4
       AND array_agg(r.job_key||'/'||split_part(r.operation_key,':',1) ORDER BY r.job_key,r.operation_key)=ARRAY[
           'track:profiles:batch:0/profile-fallback',
           'track:relationships:collect/relationship-followers',
           'track:relationships:collect/relationship-following',
           'track:target-evidence:collect/target-profile'];
$$;

-- Bind GCS content hashes to the exact saved per-candidate selection order.
CREATE FUNCTION public.paid_basic_233538_archive_manifest_matches_v1(p_source jsonb,p_media jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    WITH people AS (
        SELECT value->>'candidateId' AS id,value->'triageMember'->'result'->'analyzedSelectionIds' AS triage,
            value->'featurePayload'->'result'->'analyzedSelectionIds' AS feature
        FROM jsonb_array_elements(p_source->'people') WHERE value->>'manualOnly'='false'
    ), expected AS MATERIALIZED (
        SELECT id,'triage'::text AS stage,triage AS selections FROM people
        UNION ALL
        SELECT id,'feature_remainder',(
            SELECT jsonb_agg(f.selection_id ORDER BY f.position)
            FROM jsonb_array_elements_text(feature) WITH ORDINALITY f(selection_id,position)
            WHERE NOT triage ? f.selection_id)
        FROM people WHERE jsonb_typeof(feature)='array'
    ), matched AS (
        SELECT e.id,e.stage FROM expected e JOIN jsonb_array_elements(p_media) m(revision)
          ON (m.revision->>'candidateId',m.revision->>'stage')=(e.id,e.stage)
        WHERE e.selections IS NOT NULL AND jsonb_typeof(e.selections)='array' AND jsonb_array_length(e.selections)>0
          AND m.revision-ARRAY['candidateId','stage','contentSha256','artifactKeys']='{}'::jsonb
          AND m.revision->>'contentSha256'~'^[a-f0-9]{64}$'
          AND m.revision->'artifactKeys'=(SELECT jsonb_agg(encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||
                chr(10)||btrim(a.selection_id),'UTF8')),'hex') ORDER BY a.position)
                FROM jsonb_array_elements_text(e.selections) WITH ORDINALITY a(selection_id,position))
    )
    SELECT count(*)=jsonb_array_length(p_media) AND count(*)=count(DISTINCT (id,stage))
       AND count(*)=(SELECT count(*) FROM expected WHERE selections IS NOT NULL)
       AND count(*) FILTER (WHERE stage='triage')=18 FROM matched;
$$;

-- Partners are bound to the three original operation identities, whose
-- archive inputs are re-derived by the worker before the first reservation.
CREATE FUNCTION public.paid_basic_233538_partner_operations_v1(p_order uuid,p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT jsonb_agg(a.operation_key ORDER BY a.operation_key)
    FROM public.analysis_v2_ai_attempts a
    JOIN public.vertex_ai_budget_reservations b
      ON (b.run_id,b.order_id,b.operation_key,b.attempt)=(a.request_id::text,p_order::text,a.operation_key,a.attempt)
    WHERE (a.request_id,a.job_key,a.stage,a.attempt)=(p_source,'track:partner-safety:batch:0','partnerSafety',1)
      AND a.operation_key~'^partner-safety:[0-9a-f]{64}$' AND a.media_count=1
      AND a.status IN ('success','rejected') AND a.terminalized_at IS NOT NULL
    HAVING count(*)=3 AND count(DISTINCT a.operation_key)=3
       AND count(*) FILTER (WHERE a.status='success' AND b.state='settled' AND NOT b.usage_unknown)=2
       AND count(*) FILTER (WHERE a.status='rejected' AND b.usage_unknown)=1
       AND (SELECT count(*) FROM public.analysis_v2_ai_attempts old
            WHERE (old.request_id,old.stage)=(p_source,'partnerSafety'))=3;
$$;

CREATE FUNCTION public.paid_basic_233538_partner_manifest_matches_v1(p_source jsonb,p_partner jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    WITH parts AS (
        SELECT m->>'candidateId' AS id,m->>'stage' AS stage
        FROM jsonb_array_elements(p_partner) m
        JOIN jsonb_array_elements(p_source->'people') candidate
          ON (candidate->>'candidateId',candidate->>'signedGender')=(m->>'candidateId','female')
        WHERE m-ARRAY['candidateId','stage','artifactKeys','contentSha256']='{}'::jsonb
          AND candidate->'featurePayload' IS NOT NULL AND candidate->'featurePayload'<>'null'::jsonb
          AND m->>'contentSha256'~'^[a-f0-9]{64}$'
          AND CASE WHEN jsonb_typeof(m->'artifactKeys')='array' THEN
                 (m->>'stage'='partner_contact_sheet' AND jsonb_array_length(m->'artifactKeys')=1)
                 OR (m->>'stage'='partner_contact_remainder' AND jsonb_array_length(m->'artifactKeys') BETWEEN 1 AND 17)
              ELSE false END
          AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(m->'artifactKeys') k WHERE k!~'^[a-f0-9]{64}$')
    )
    SELECT jsonb_array_length(p_partner)=6 AND count(*)=6 AND count(DISTINCT id)=3
       AND count(DISTINCT (id,stage))=6
    FROM parts;
$$;

CREATE FUNCTION public.paid_basic_233538_ledger_sha_v1(p_order uuid,p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(
        (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.operation_key,a.attempt),'[]'::jsonb)
         FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_source),
        (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.operation_key,b.attempt),'[]'::jsonb)
         FROM public.vertex_ai_budget_reservations b WHERE (b.order_id,b.run_id)=(p_order::text,p_source::text))
    )::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.paid_basic_233538_replay_marker_v1(p_order uuid,p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT m.payload
    FROM public.earlybird_vertex_incident_checkpoint_recoveries archive
    JOIN public.earlybird_orders o ON o.id=archive.order_id
    JOIN public.maintenance_jobs m ON (m.kind,m.target_key_hash,m.state)=('replay',
        encode(sha256(convert_to('paid-basic-233538-replay:v1'||chr(10)||archive.order_id::text,'UTF8')),'hex'),'succeeded')
    JOIN public.analysis_v2_paid_gender_reviews g ON (g.request_id,g.revision,g.bundle_version)=(archive.source_request_id,1,3)
    WHERE (archive.order_id,archive.source_request_id)=(p_order,p_source)
      AND (o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('basic',3900,3900)
      AND o.paid_at>=timestamptz '2026-12-02 23:35:38+09' AND o.paid_at<timestamptz '2026-12-02 23:35:39+09'
      AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
      AND m.payload->>'sourceDigest'~'^[a-f0-9]{64}$'
      AND m.payload->>'mediaDigest'=encode(sha256(convert_to(archive.media_manifest::text,'UTF8')),'hex')
      AND m.payload->>'reviewSignature'=g.operator_hash
      AND g.revision=(SELECT max(x.revision) FROM public.analysis_v2_paid_gender_reviews x WHERE x.request_id=p_source)
      AND g.bundle_version=(SELECT max(x.version) FROM public.analysis_order_audit_bundles x WHERE x.request_id=p_source)
      AND m.payload->>'providerDigest'=public.paid_basic_233538_provider_digest_v1(p_source)
      AND m.payload->>'ledgerDigest'=public.paid_basic_233538_ledger_sha_v1(p_order,p_source)
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id
          AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0
               OR w.event_type IN ('payment.refunded','payment.cancel_requested')));
$$;

CREATE FUNCTION public.paid_basic_233538_replay_was_registered_v1(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_requests r
        JOIN public.earlybird_orders o ON (r.user_id,r.idempotency_key)=(o.user_id,'earlybird:'||o.id::text||'.r1')
        WHERE r.id=p_request AND o.paid_at>=timestamptz '2026-12-02 23:35:38+09' AND o.paid_at<timestamptz '2026-12-02 23:35:39+09'
          AND (EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries e WHERE e.order_id=o.id)
            OR EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('replay',
                encode(sha256(convert_to('paid-basic-233538-replay:v1'||chr(10)||o.id::text,'UTF8')),'hex'))))
    );
$$;

CREATE FUNCTION public.paid_basic_233538_replay_scope_v1(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid,marker jsonb) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT e.order_id,e.source_request_id,proof.marker
    FROM public.earlybird_vertex_incident_checkpoint_recoveries e
    JOIN public.earlybird_orders o ON (o.id,o.result_request_id,o.status)=(e.order_id,p_request,'analysis_in_progress')
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id,f.status)=(o.id,p_request,'analysis_in_progress')
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id,r.idempotency_key)=
        (p_request,o.user_id,o.preflight_id,'earlybird:'||o.id::text||'.r1')
    JOIN public.analysis_requests original ON (original.id,original.user_id,original.idempotency_key,original.status)=
        (e.source_request_id,o.user_id,'earlybird:'||o.id::text,'failed')
    CROSS JOIN LATERAL (SELECT public.paid_basic_233538_replay_marker_v1(e.order_id,e.source_request_id) AS marker) proof
    WHERE proof.marker IS NOT NULL AND f.capacity_acquired_at IS NOT NULL
      AND (r.status,r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('processing','v2','production','basic')
      AND r.policy_versions_snapshot=original.policy_versions_snapshot AND NOT r.public_display_name_triage
      AND (r.target_instagram_id,r.exclusion_decision_snapshot,r.excluded_instagram_id) IS NOT DISTINCT FROM
          (o.target_instagram_id,o.exclusion_decision,o.excluded_instagram_id);
$$;

CREATE FUNCTION public.enqueue_paid_basic_233538_archive_successor_v1(
    p_order uuid,p_source uuid,p_source_digest text,p_provider_digest text,p_task_digest text,p_media jsonb,p_partner jsonb
) RETURNS boolean LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    evidence jsonb;
    media jsonb;
    signature text;
    marker jsonb;
BEGIN
    IF p_order IS NULL OR p_source IS NULL
       OR (p_source_digest~'^[a-f0-9]{64}$' AND p_provider_digest~'^[a-f0-9]{64}$' AND p_task_digest~'^[a-f0-9]{64}$') IS NOT TRUE
       OR jsonb_typeof(p_media) IS DISTINCT FROM 'array' OR octet_length(p_media::text)>150000
       OR jsonb_typeof(p_partner) IS DISTINCT FROM 'array' OR octet_length(p_partner::text)>24000
    THEN RETURN false; END IF;
    IF jsonb_array_length(p_media) NOT BETWEEN 18 AND 32
       OR EXISTS (SELECT FROM jsonb_array_elements(p_media) m(item) WHERE jsonb_typeof(item) IS DISTINCT FROM 'object')
    THEN RETURN false; END IF;

    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_source::text,0)) THEN RETURN false; END IF;
    PERFORM FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_source)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id,r.status)=(p_source,o.user_id,o.preflight_id,'failed')
    WHERE (o.id,o.result_request_id,o.status,f.status)=(p_order,p_source,'analysis_in_progress','manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND f.next_attempt_at<timestamptz '2099-01-01+00' AND public.paid_result_email_recipient(o.id,o.user_id) IS NOT NULL
    FOR UPDATE OF o,f,r NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;

    evidence:=public.load_paid_basic_233538_retained_source_v1(p_order,p_source);
    IF evidence->>'sourceDigest' IS DISTINCT FROM p_source_digest
       OR public.paid_basic_233538_archive_manifest_matches_v1(evidence,p_media) IS NOT TRUE
       OR public.paid_basic_233538_provider_digest_v1(p_source) IS DISTINCT FROM p_provider_digest
       OR public.paid_basic_233538_partner_manifest_matches_v1(evidence,p_partner) IS NOT TRUE
       OR public.paid_basic_233538_partner_operations_v1(p_order,p_source) IS NULL
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments other
           WHERE other.order_id=p_order OR other.source_request_id=p_source)
       OR EXISTS (SELECT FROM public.maintenance_jobs other WHERE other.kind='recovery'
           AND other.payload->>'legacy_source_table'='earlybird_schema_failure_recoveries'
           AND other.payload->'legacy_primary_key'->>'order_id'=p_order::text)
       OR EXISTS (SELECT FROM public.paid_narrative_recoveries other WHERE other.order_id=p_order)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_source
           AND (j.status NOT IN ('completed','cancelled','failed') OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_source
          AND l.state IN ('leased','quarantined') AND l.expires_at>statement_timestamp())
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_source AND l.state<>'released')
       OR NOT EXISTS (
           SELECT FROM public.analysis_requests r
           JOIN public.analysis_v2_failure_receipts failure ON (failure.request_id,failure.error_code)=(r.id,r.error_message)
           JOIN public.analysis_v2_provider_cleanup_intents cleanup ON
               (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)=
               (failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=
               (failure.request_id,failure.failed_job_key,failure.failed_job_input_hash)
           WHERE r.id=p_source AND j.job_key='track:partner-safety:batch:0' AND cleanup.completed_at IS NOT NULL
             AND (j.status,j.dispatch_state,j.dispatch_workload_role,j.dispatch_contract_version)=('failed','delivered','paid',2)
             AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_task_digest)
    THEN RAISE EXCEPTION 'PAID_BASIC_233538_ADMISSION_PROOF_INCOMPLETE'; END IF;

    SELECT jsonb_agg(value ORDER BY value->>'candidateId',value->>'stage') INTO media FROM jsonb_array_elements(p_media);
    SELECT operator_hash INTO STRICT signature FROM public.analysis_v2_paid_gender_reviews
        WHERE (request_id,revision,bundle_version)=(p_source,1,3);
    marker:=jsonb_build_object('version',1,'sourceDigest',p_source_digest,'providerDigest',p_provider_digest,
        'ledgerDigest',public.paid_basic_233538_ledger_sha_v1(p_order,p_source),'reviewSignature',signature,
        'mediaDigest',encode(sha256(convert_to(media::text,'UTF8')),'hex'),'oldTaskDigest',p_task_digest,
        'partnerMedia',p_partner,'partnerOperations',public.paid_basic_233538_partner_operations_v1(p_order,p_source));
    INSERT INTO public.earlybird_vertex_incident_checkpoint_recoveries(order_id,source_request_id,media_manifest)
    VALUES (p_order,p_source,media);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('replay',encode(sha256(convert_to('paid-basic-233538-replay:v1'||chr(10)||p_order::text,'UTF8')),'hex'),
        'succeeded',clock_timestamp(),marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));

    -- Reuse the original paid fulfillment queue and its priority/capacity rules.
    IF NOT EXISTS (SELECT FROM public.recover_earlybird_schema_failed_fulfillment(p_order) admitted
        WHERE (admitted.order_id,admitted.fulfillment_status)=(p_order,'admission_pending'))
    THEN RAISE EXCEPTION 'PAID_BASIC_233538_ADMISSION_TRANSITION_DRIFT'; END IF;
    RETURN true;
EXCEPTION WHEN lock_not_available THEN RETURN false;
END;
$$;

DO $migration$
DECLARE
    routine constant regprocedure:='public.earlybird_checkpoint_recovery_proven(uuid,uuid)';
    definition text:=pg_get_functiondef(routine);
    anchor constant text:='    SELECT public.paid_basic_1939_replay_marker_v1($1,$2)';
BEGIN
    IF cardinality(string_to_array(definition,anchor))<>2
    THEN RAISE EXCEPTION 'PAID_BASIC_233538_ADMISSION_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(definition,anchor,'    SELECT public.paid_basic_233538_replay_marker_v1($1,$2) IS NOT NULL OR public.paid_basic_1939_replay_marker_v1($1,$2)');
END;
$migration$;

REVOKE ALL ON FUNCTION public.load_paid_basic_233538_retained_source_v1(uuid,uuid),
    public.paid_basic_233538_provider_digest_v1(uuid),public.paid_basic_233538_archive_manifest_matches_v1(jsonb,jsonb),
    public.paid_basic_233538_partner_operations_v1(uuid,uuid),public.paid_basic_233538_partner_manifest_matches_v1(jsonb,jsonb),
    public.paid_basic_233538_ledger_sha_v1(uuid,uuid),public.paid_basic_233538_replay_marker_v1(uuid,uuid),
    public.paid_basic_233538_replay_was_registered_v1(uuid),public.paid_basic_233538_replay_scope_v1(uuid),
    public.enqueue_paid_basic_233538_archive_successor_v1(uuid,uuid,text,text,text,jsonb,jsonb)
FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
