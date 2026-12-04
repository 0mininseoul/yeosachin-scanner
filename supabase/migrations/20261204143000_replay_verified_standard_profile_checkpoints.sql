BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.earlybird_standard_profile_0109_source(p_order uuid, p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT
        FROM public.earlybird_orders paid
        JOIN public.users owner ON owner.id = paid.user_id AND owner.lifecycle = 'active'
        JOIN public.analysis_requests src ON src.id = p_source AND src.user_id = paid.user_id
        JOIN public.analysis_preflights pre ON pre.id = src.preflight_id AND pre.user_id = paid.user_id
        JOIN public.analysis_v2_failure_receipts failure ON failure.request_id = src.id
        JOIN public.analysis_v2_provider_cleanup_intents cleanup
          ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
           = (failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
        JOIN public.analysis_pipeline_jobs failed
          ON (failed.request_id,failed.job_key,failed.input_hash)
           = (src.id,failure.failed_job_key,failure.failed_job_input_hash)
        WHERE paid.id = p_order
          AND paid.paid_at >= timestamptz '2026-12-03 01:09:51+09'
          AND paid.paid_at < timestamptz '2026-12-03 01:09:52+09'
          AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
            = ('standard',6900,6900,'secondary')
          AND paid.status IN ('paid','analysis_in_progress') AND NOT paid.operator_paid_checkout_pilot
          AND paid.disclosure_version = 'earlybird-auto-email-v4'
          AND paid.payment_id IS NOT NULL AND paid.seller_reference_confirmed_at IS NOT NULL
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND (paid.target_followers_count,paid.target_following_count) = (426,431)
          AND src.idempotency_key = 'earlybird:' || paid.id::text
          AND src.status = 'failed' AND src.pipeline_version = 'v2'
          AND src.plan_access_mode_snapshot = 'production' AND src.selected_plan_id_snapshot = 'standard'
          AND src.error_message = 'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR'
          AND src.policy_versions_snapshot->>'aiStage' = 'ai-stage-policy-v2.11'
          AND src.policy_versions_snapshot->>'scheduler' = 'ai-scheduler-v1'
          AND pre.status = 'consumed' AND pre.consumed_request_id = src.id AND pre.pii_scrubbed_at IS NOT NULL
          AND pre.access_mode = 'production' AND pre.admission_status = 'ready'
          AND pre.admission_selected_plan_id = 'standard' AND pre.admission_refreshed_at IS NOT NULL
          AND pre.policy_versions_snapshot = src.policy_versions_snapshot
          AND (pre.admission_target_followers_count,pre.admission_target_following_count) = (426,431)
          AND (failure.failed_job_key,failure.error_code) = ('track:profile-ai:batch:7',src.error_message)
          AND failure.created_at >= timestamptz '2026-12-03 04:08:10+09'
          AND failure.created_at < timestamptz '2026-12-03 04:08:11+09'
          AND cleanup.completed_at IS NOT NULL AND failed.status = 'failed' AND failed.attempt_count = 1
          AND EXISTS (
              SELECT FROM public.earlybird_webhook_events w
              WHERE w.order_id = paid.id AND w.payment_id = paid.payment_id
                AND w.product_id = paid.expected_groble_product_id AND w.amount_krw = 6900
                AND w.event_type = 'payment.completed' AND w.disposition = 'accepted'
          )
          AND NOT EXISTS (
              SELECT FROM public.earlybird_webhook_events w
              WHERE w.payment_id = paid.payment_id
                AND (w.event_type IN ('payment.refunded','payment.cancel_requested')
                     OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0) > 0)
          )
          AND NOT EXISTS (SELECT FROM public.earlybird_orders d WHERE d.payment_id = paid.payment_id AND d.id <> paid.id)
          AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds h WHERE h.order_id = paid.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients m WHERE m.order_id = paid.id AND m.expires_at > statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox m WHERE m.order_id = paid.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries published WHERE published.request_id = src.id)
          AND NOT EXISTS (
              SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = src.id
                AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL
                     OR j.status NOT IN ('completed','failed','cancelled'))
          )
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs p WHERE p.request_id = src.id) = 13
          AND (SELECT count(DISTINCT (p.job_key,split_part(p.operation_key,':',1)))
               FROM public.analysis_v2_provider_runs p WHERE p.request_id=src.id) = 13
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs p WHERE p.request_id = src.id
              AND (p.logical_provider,p.credential_slot,p.status)=('apify','secondary','succeeded')
              AND p.run_id IS NOT NULL AND p.run_started_at IS NOT NULL AND p.terminalized_at IS NOT NULL
              AND p.actual_usage_usd IS NOT NULL AND p.usage_reconciled_at IS NOT NULL
              AND (
                (p.job_key ~ '^track:profiles:batch:[0-7]$' AND split_part(p.operation_key,':',1)='profile-fallback'
                 AND p.actor_id='apify/instagram-profile-scraper')
                OR (p.job_key,split_part(p.operation_key,':',1),p.actor_id) IN (
                    ('track:relationships:collect','relationship-followers','scraping_solutions/instagram-scraper-followers-following-no-cookies'),
                    ('track:relationships:collect','relationship-following','scraping_solutions/instagram-scraper-followers-following-no-cookies'),
                    ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper'),
                    ('track:target-evidence:collect','target-comments','apify/instagram-comment-scraper'),
                    ('track:target-evidence:collect','target-likers','datadoping/instagram-likes-scraper')
                )
              )
          ) = 13
          AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id = src.id::text
              AND b.order_id = paid.id::text AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL) = 280
          AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id = src.id::text) = 280
          AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations a WHERE a.request_id = src.id
              AND a.status = 'ready' AND a.result_json IS NOT NULL) = 245
          AND EXISTS (
              SELECT FROM public.analysis_order_audit_bundles audit WHERE audit.request_id = src.id
                AND audit.version = (SELECT max(x.version) FROM public.analysis_order_audit_bundles x WHERE x.request_id=src.id)
                AND (audit.followers_declared,audit.followers_collected,audit.following_declared,audit.following_collected,
                     audit.public_total,audit.private_total,audit.screened_total) = (426,426,431,431,229,84,229)
          )
    );
$$;

-- The retained response digest matches the original accepted checkpoint.
-- The original media reconstruction must independently reproduce the operation key.
CREATE FUNCTION public.earlybird_standard_profile_0109_resolver_evidence(p_order uuid,p_source uuid)
RETURNS TABLE (
    operation_key text,job_key text,result_hash text,media_count smallint
)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT a.operation_key::text,a.job_key::text,verified.gender_resolution_result_hash::text,a.media_count
    FROM public.analysis_v2_ai_attempts a
    JOIN public.vertex_ai_budget_reservations b ON b.run_id=a.request_id::text AND b.order_id=p_order::text
      AND (b.operation_key,b.attempt,b.model_name,b.model_location)=(a.operation_key,a.attempt,a.model_name,a.location)
    LEFT JOIN public.analysis_order_audit_candidates verified ON verified.request_id=a.request_id
      AND verified.gender_resolution_operation_key=a.operation_key AND NOT verified.is_private
      AND verified.version=(SELECT max(x.version) FROM public.analysis_order_audit_bundles x WHERE x.request_id=a.request_id)
    WHERE a.request_id=p_source AND a.job_key ~ '^track:profile-ai:batch:[0-7]$'
      AND a.stage='genderResolution' AND a.status='success' AND a.finish_reason='STOP'
      AND a.usage_complete AND a.terminalized_at IS NOT NULL AND b.state='settled' AND NOT b.usage_unknown
      AND b.actual_cost_usd=a.metered_estimated_cost_usd;
$$;

CREATE FUNCTION public.earlybird_standard_profile_0109_validate_resolver_results(
    p_order uuid,p_source uuid,p_results jsonb
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH expected AS MATERIALIZED (
        SELECT * FROM public.earlybird_standard_profile_0109_resolver_evidence(p_order,p_source)
    ), supplied AS MATERIALIZED (
        SELECT result.value->'identity' identity,result.value->'assessment' assessment,
               result.value->>'canonical' canonical,result.value->>'hash' hash
        FROM pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(p_results)='array' THEN p_results ELSE '[]'::jsonb END
        ) result
    )
    SELECT (SELECT count(*) FROM expected) = 32
       AND (SELECT count(*) FROM expected WHERE result_hash IS NULL AND job_key='track:profile-ai:batch:2') = 3
       AND (SELECT count(*) FROM expected WHERE result_hash ~ '^[a-f0-9]{64}$') = 29
       AND (SELECT count(*) FROM supplied) = 29
       AND (SELECT count(*) FROM supplied s JOIN expected e
            ON e.operation_key=public.analysis_v2_ai_result_operation_key(s.identity)
           AND e.result_hash=s.hash
            JOIN public.analysis_v2_ai_attempts a ON a.request_id=p_source AND a.operation_key=e.operation_key
           AND (a.model_name,a.thinking_level,a.media_resolution,a.prompt_version,a.schema_version,a.max_output_tokens)
               IS NOT DISTINCT FROM (
                   s.identity->>'model_name',s.identity->>'thinking_level',s.identity->>'media_resolution',
                   s.identity->>'prompt_version',(s.identity->>'schema_version')::smallint,(s.identity->>'max_output_tokens')::integer
               )
            WHERE public.analysis_v2_valid_ai_result_identity(s.identity) IS TRUE
              AND s.identity->>'stage'='genderResolution' AND s.identity->>'cache_scope'='request'
              AND public.analysis_v2_valid_ai_result_envelope(s.assessment,s.canonical,s.hash) IS TRUE
              AND pg_catalog.jsonb_typeof(s.assessment)='object'
              AND s.assessment->>'inferredGender' IN ('male','female','unknown')
              AND s.assessment->>'confidence' IN ('low','medium','high')
              AND s.assessment->>'ownerConsistency' IN ('same_person','mixed_people','not_visible')
              AND pg_catalog.jsonb_typeof(s.assessment->'evidenceSelectionIds')='array'
              AND NOT EXISTS (
                  SELECT FROM pg_catalog.jsonb_array_elements_text(s.assessment->'evidenceSelectionIds') item(id)
                  WHERE item.id !~ '^resolver-media:[1-5]$'
                     OR right(item.id,1)::smallint > e.media_count
              )
        ) = 29
       AND (SELECT count(DISTINCT public.analysis_v2_ai_result_operation_key(s.identity)) FROM supplied s) = 29;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_source(uuid,uuid),
    public.earlybird_standard_profile_0109_resolver_evidence(uuid,uuid),
    public.earlybird_standard_profile_0109_validate_resolver_results(uuid,uuid,jsonb)
FROM PUBLIC,anon,authenticated,service_role;

ALTER TABLE public.earlybird_standard_narrative_replays
    ADD COLUMN replay_kind text NOT NULL DEFAULT 'narrative'
    CHECK (replay_kind IN ('narrative','profile_schema_0109')),
    ADD COLUMN profile_resolver_keys jsonb;

CREATE FUNCTION public.earlybird_standard_profile_0109_enrolled(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        -- The full original proof was verified in the enrollment transaction.
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders paid ON paid.id=replay.order_id
        JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
        JOIN public.analysis_requests src ON src.id=replay.source_request_id AND src.user_id=buyer.id
        WHERE replay.order_id=p_order AND replay.source_request_id=p_source
          AND replay.predecessor_request_id=p_source AND replay.replay_kind='profile_schema_0109'
          AND paid.status IN ('paid','analysis_in_progress') AND src.status='failed'
          AND NOT EXISTS (
              SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
                AND (w.event_type IN ('payment.refunded','payment.cancel_requested')
                     OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0)
          )
    );
$$;

CREATE FUNCTION public.earlybird_standard_profile_0109_destination_source(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT replay.source_request_id
    FROM public.earlybird_standard_narrative_replays replay
    JOIN public.earlybird_orders paid ON paid.id=replay.order_id
    JOIN public.earlybird_fulfillments f ON f.order_id=paid.id
    JOIN public.analysis_requests dst ON dst.id=p_request AND dst.user_id=paid.user_id
    JOIN public.analysis_requests src ON src.id=replay.source_request_id AND src.user_id=paid.user_id
    JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
    WHERE replay.replay_kind='profile_schema_0109'
      AND paid.status='analysis_in_progress' AND paid.result_request_id=dst.id
      AND f.status='analysis_in_progress' AND f.request_id=dst.id AND f.capacity_acquired_at IS NOT NULL
      AND dst.status='processing' AND dst.idempotency_key='earlybird:'||paid.id::text||'.r1'
      AND dst.preflight_id=paid.preflight_id AND dst.pipeline_version='v2'
      AND dst.policy_versions_snapshot=src.policy_versions_snapshot
      AND public.earlybird_standard_profile_0109_enrolled(paid.id,src.id);
$$;

CREATE FUNCTION public.earlybird_standard_profile_0109_task_fingerprint(p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*)=2 AND count(job.dispatch_task_name)=2
      AND count(*) FILTER (WHERE job.job_key='track:profile-ai:batch:2' AND job.status='cancelled')=1
      AND count(*) FILTER (WHERE job.job_key='track:profile-ai:batch:7' AND job.status='failed')=1
    THEN encode(extensions.digest(convert_to(
        string_agg(job.job_key||':'||job.dispatch_generation||':'||job.dispatch_task_name,chr(10) ORDER BY job.job_key),
        'UTF8'),'sha256'),'hex') END
    FROM public.analysis_pipeline_jobs job WHERE job.request_id=p_source
      AND job.status IN ('cancelled','failed') AND job.dispatch_state='delivered'
      AND job.lease_token IS NULL AND job.lease_expires_at IS NULL;
$$;

CREATE FUNCTION public.earlybird_standard_profile_0109_media_verified(p_source uuid,p_media jsonb)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH candidates AS MATERIALIZED (
        SELECT 'candidate:'||substr(encode(extensions.digest(convert_to(
            'analysis-v2-candidate-id-v1'||chr(10)||lower(btrim(c.username)),'UTF8'),'sha256'),'hex'),1,40) AS candidate,
            row_number() OVER (ORDER BY c.mutual_ordinal)-1 AS ordinal
        FROM public.analysis_order_audit_candidates c WHERE c.request_id=p_source AND NOT c.is_private
          AND c.version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_source)
    ), revisions AS MATERIALIZED (
        SELECT j.key AS job_key,rev->>'candidateId' candidate,rev->>'stage' stage,
               rev->>'contentSha256' digest,rev->'artifactKeys' keys
        FROM pg_catalog.jsonb_each(
            CASE WHEN pg_catalog.jsonb_typeof(p_media)='object' THEN p_media ELSE '{}'::jsonb END
        ) j CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(j.value)='array' THEN j.value ELSE '[]'::jsonb END
        ) rev
    )
    SELECT (SELECT count(*) FROM candidates) = 229
       AND (SELECT count(DISTINCT job_key) FROM revisions) = 8
       AND (SELECT count(*) FROM revisions) = 344
       AND (SELECT count(DISTINCT (job_key,candidate,stage)) FROM revisions) = 344
       AND (SELECT count(*) FROM public.analysis_v2_profile_media_inputs i WHERE i.request_id=p_source
             AND i.input->>'archiveSha256' ~ '^[a-f0-9]{64}$') = 344
       AND (SELECT count(*) FROM revisions r JOIN candidates c ON c.candidate=r.candidate
            JOIN public.analysis_v2_profile_media_inputs i ON i.request_id=p_source
              AND i.job_key=r.job_key AND i.stage=r.stage AND i.ordinal=c.ordinal%30
              AND r.job_key='track:profile-ai:batch:'||(c.ordinal/30)::text
              AND i.input->>'archiveSha256'=r.digest
            WHERE pg_catalog.jsonb_typeof(r.keys)='array'
              AND pg_catalog.jsonb_array_length(r.keys) BETWEEN 1 AND 11
              AND pg_catalog.jsonb_array_length(r.keys)=(i.input->>'selectedCount')::int
                  - pg_catalog.jsonb_array_length(i.input->'failures')
              AND NOT EXISTS (SELECT FROM pg_catalog.jsonb_array_elements_text(r.keys) k WHERE k !~ '^[a-f0-9]{64}$')
       ) = 344;
$$;

CREATE FUNCTION public.earlybird_standard_profile_0109_resolver_keys(
    p_order uuid,p_source uuid,p_missing jsonb
) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH evidence AS MATERIALIZED (
        SELECT * FROM public.earlybird_standard_profile_0109_resolver_evidence(p_order,p_source)
    ), cohort AS MATERIALIZED (
        SELECT c.candidate_id,c.gender_resolution_operation_key,
            'candidate:'||substr(encode(extensions.digest(convert_to(
                'analysis-v2-candidate-id-v1'||chr(10)||lower(btrim(c.username)),
                'UTF8'),'sha256'),'hex'),1,40) AS canonical_id,
            row_number() OVER (ORDER BY c.mutual_ordinal)-1 AS ordinal
        FROM public.analysis_order_audit_candidates c WHERE c.request_id=p_source AND NOT c.is_private
          AND c.version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_source)
    ), missing AS MATERIALIZED (
        SELECT bound->>'candidateId' AS candidate_id,bound->'identity' AS identity
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_missing)='array' THEN p_missing ELSE '[]'::jsonb END) bound
    ), maps AS MATERIALIZED (
        SELECT e.job_key,c.canonical_id AS candidate_id,e.operation_key,true AS has_result
        FROM evidence e JOIN cohort c ON c.gender_resolution_operation_key=e.operation_key
        WHERE e.result_hash IS NOT NULL AND c.candidate_id=c.canonical_id
          AND e.job_key='track:profile-ai:batch:'||(c.ordinal/30)::text

        UNION ALL

        SELECT e.job_key,m.candidate_id,e.operation_key,false
        FROM missing m JOIN cohort c ON c.canonical_id=m.candidate_id AND c.ordinal BETWEEN 60 AND 89
        JOIN evidence e ON e.operation_key=public.analysis_v2_ai_result_operation_key(m.identity)
            AND e.job_key='track:profile-ai:batch:2' AND e.result_hash IS NULL
        JOIN public.analysis_v2_profile_media_inputs i ON i.request_id=p_source
            AND i.job_key=e.job_key AND i.ordinal=c.ordinal%30 AND i.stage='feature_remainder'
        JOIN public.analysis_v2_scheduler_operations feature ON feature.request_id=p_source
            AND feature.job_key=e.job_key AND feature.operation_key=i.input->>'operationKey'
            AND feature.stage='featureAnalysis' AND feature.status='ready' AND feature.result_json IS NOT NULL
        WHERE public.analysis_v2_valid_ai_result_identity(m.identity) IS TRUE
          AND m.identity->>'stage'='genderResolution' AND m.identity->>'cache_scope'='request'
    ), batches AS (
        SELECT m.job_key,jsonb_agg(jsonb_build_object(
            'candidateId',m.candidate_id,'operationKey',m.operation_key,'hasResult',m.has_result
        ) ORDER BY m.candidate_id) AS bindings FROM maps m GROUP BY m.job_key
    )
    SELECT CASE WHEN (SELECT count(*) FROM missing)=3 AND (SELECT count(*) FROM maps)=32
           AND (SELECT count(DISTINCT operation_key) FROM maps)=32
           AND (SELECT count(DISTINCT candidate_id) FROM maps)=32
           AND (SELECT count(*) FROM maps WHERE has_result)=29
       THEN (SELECT jsonb_object_agg(job_key,bindings) FROM batches) END;
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_profile_0109_replay(
    p_order uuid,p_task_fingerprint text,p_media jsonb,p_resolver_results jsonb,p_missing_resolver jsonb
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders;
    fulfillment public.earlybird_fulfillments;
    source public.analysis_requests;
    pre public.analysis_preflights;
    new_preflight uuid := extensions.gen_random_uuid();
    now_at timestamptz := clock_timestamp();
    triage_map jsonb;
    resolver_map jsonb;
    restored int;
BEGIN
    IF p_media IS NULL OR octet_length(p_media::text)>256000
       OR p_resolver_results IS NULL OR octet_length(p_resolver_results::text)>64000
       OR p_missing_resolver IS NULL OR octet_length(p_missing_resolver::text)>8000 THEN
        RAISE EXCEPTION 'PAID_STANDARD_0109_INPUT_INVALID';
    END IF;
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_0109_CAPACITY_DISABLED'; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id=p_order FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_narrative_replays r WHERE r.order_id=paid.id) THEN RETURN false; END IF;
    SELECT * INTO STRICT fulfillment FROM public.earlybird_fulfillments WHERE order_id=paid.id FOR UPDATE NOWAIT;
    SELECT * INTO STRICT source FROM public.analysis_requests WHERE id=fulfillment.request_id FOR KEY SHARE;
    SELECT * INTO STRICT pre FROM public.analysis_preflights WHERE id=source.preflight_id FOR KEY SHARE;
    IF paid.status<>'analysis_in_progress' OR fulfillment.status<>'manual_review'
       OR fulfillment.request_id IS DISTINCT FROM paid.result_request_id OR fulfillment.lease_token IS NOT NULL
       OR fulfillment.last_error_code IS DISTINCT FROM 'ANALYSIS_FAILED' OR fulfillment.capacity_queued_at IS DISTINCT FROM paid.paid_at
       OR fulfillment.next_attempt_at>=timestamptz '2099-01-01 00:00+00'
       OR pre.id IS DISTINCT FROM paid.preflight_id
       OR NOT public.earlybird_standard_profile_0109_source(paid.id,source.id)
       OR p_task_fingerprint IS NULL OR p_task_fingerprint IS DISTINCT FROM public.earlybird_standard_profile_0109_task_fingerprint(source.id)
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments r WHERE r.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id
         AND (r.status IN ('pending','processing') OR r.idempotency_key LIKE 'earlybird:'||paid.id::text||'.r_'))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE c.request_id=source.id)
       OR NOT public.earlybird_standard_profile_0109_media_verified(source.id,p_media)
       OR NOT public.earlybird_standard_profile_0109_validate_resolver_results(paid.id,source.id,p_resolver_results)
    THEN RAISE EXCEPTION 'PAID_STANDARD_0109_SOURCE_INELIGIBLE'; END IF;

    resolver_map := public.earlybird_standard_profile_0109_resolver_keys(paid.id,source.id,p_missing_resolver);
    IF resolver_map IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_0109_RESOLVER_KEY_DRIFT'; END IF;

    INSERT INTO public.analysis_v2_ai_result_checkpoints (
        request_id,job_key,operation_key,cache_key,stage,model_name,thinking_level,media_resolution,prompt_version,
        schema_version,max_output_tokens,input_hash,media_snapshot_hash,cache_scope,source,attempt,reservation_token,
        result_json,result_canonical_json,result_hash,created_at
    )
    SELECT a.request_id,a.job_key,a.operation_key,public.analysis_v2_ai_result_cache_key(proof->'identity'),
           a.stage,a.model_name,a.thinking_level,a.media_resolution,a.prompt_version,a.schema_version,a.max_output_tokens,
           proof->'identity'->>'input_hash',proof->'identity'->>'media_snapshot_hash','request','generated',
           a.attempt,a.reservation_token,proof->'assessment',proof->>'canonical',proof->>'hash',a.terminalized_at
    FROM pg_catalog.jsonb_array_elements(p_resolver_results) proof
    JOIN public.analysis_v2_ai_attempts a ON a.request_id=source.id AND a.status='success'
      AND a.operation_key=public.analysis_v2_ai_result_operation_key(proof->'identity');
    GET DIAGNOSTICS restored = ROW_COUNT;
    IF restored<>29 THEN RAISE EXCEPTION 'PAID_STANDARD_0109_RESOLVER_RESTORE_INCOMPLETE'; END IF;

    INSERT INTO public.analysis_preflights (
        id,user_id,idempotency_key,target_instagram_id,status,exclusion_decision,excluded_instagram_id,access_mode,
        launch_status_snapshot,plan_catalog_snapshot,plan_cards_snapshot,pricing_version,pricing_snapshot,
        policy_versions_snapshot,target_followers_count,target_following_count,target_is_private,
        capacity_required_plan_id,required_plan_id,created_at,updated_at,expires_at,ready_at
    ) VALUES (
        new_preflight,paid.user_id,'earlybird.fulfillment.'||replace(paid.id::text,'-','')||'.r1',
        paid.target_instagram_id,'ready',paid.exclusion_decision,paid.excluded_instagram_id,'production',
        pre.launch_status_snapshot,pre.plan_catalog_snapshot,pre.plan_cards_snapshot,pre.pricing_version,pre.pricing_snapshot,
        pre.policy_versions_snapshot,426,431,false,pre.capacity_required_plan_id,pre.required_plan_id,
        now_at,now_at,now_at+interval '30 minutes',now_at
    );
    INSERT INTO public.earlybird_standard_narrative_replays (
        order_id,source_request_id,predecessor_request_id,prepared_preflight_id,media_by_job,queued_at,replay_kind,profile_resolver_keys
    ) VALUES (paid.id,source.id,source.id,new_preflight,p_media,now_at,'profile_schema_0109',resolver_map);
    triage_map := public.prepare_earlybird_standard_replay_triage(source.id);
    IF triage_map IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_0109_TRIAGE_MAP_INVALID'; END IF;
    UPDATE public.earlybird_standard_narrative_replays SET triage_by_job=triage_map WHERE order_id=paid.id;
    UPDATE public.earlybird_orders SET preflight_id=new_preflight,status='paid',result_request_id=NULL,updated_at=now_at
      WHERE id=paid.id;
    UPDATE public.earlybird_fulfillments SET status='admission_pending',attempt_count=0,
        lease_token=NULL,lease_expires_at=NULL,next_attempt_at=now_at,request_id=NULL,operator_admitted_at=now_at,
        last_error_code=NULL,last_error_at=NULL,completed_at=NULL,manual_review_at=NULL,updated_at=now_at,
        capacity_queued_at=now_at,capacity_waited=true,capacity_acquired_at=NULL
      WHERE order_id=paid.id;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_enrolled(uuid,uuid),
    public.earlybird_standard_profile_0109_destination_source(uuid),
    public.earlybird_standard_profile_0109_task_fingerprint(uuid),
    public.earlybird_standard_profile_0109_media_verified(uuid,jsonb),
    public.earlybird_standard_profile_0109_resolver_keys(uuid,uuid,jsonb),
    public.enqueue_earlybird_standard_profile_0109_replay(uuid,text,jsonb,jsonb,jsonb)
FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.earlybird_standard_profile_0109_unavailable_triage(p_source uuid,p_job text,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT p_job='track:profile-ai:batch:2' AND EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.analysis_v2_scheduler_operations op ON (op.request_id,op.job_key,op.operation_key)=(replay.source_request_id,p_job,p_operation)
        JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.job_key,a.operation_key)=(op.request_id,op.job_key,op.operation_key)
        JOIN public.vertex_ai_budget_reservations budget
          ON (budget.order_id,budget.run_id,budget.operation_key,budget.attempt,budget.model_name,budget.model_location)
           = (replay.order_id::text,a.request_id::text,a.operation_key,a.attempt,a.model_name,a.location)
        WHERE replay.source_request_id=p_source AND replay.replay_kind='profile_schema_0109'
          AND (op.stage,op.status,a.stage,a.status,a.finish_reason)=('genderTriage','terminal_unavailable','genderTriage','success','STOP')
          AND op.result_json IS NULL AND op.lease_expires_at<=statement_timestamp()
          AND a.usage_complete AND a.terminalized_at IS NOT NULL
          AND budget.state='settled' AND NOT budget.usage_unknown AND budget.actual_cost_usd=a.metered_estimated_cost_usd
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints result
              WHERE result.request_id=a.request_id AND result.operation_key=a.operation_key)
    );
$$;

CREATE FUNCTION public.earlybird_standard_profile_0109_reverse_likes_allowed(
    p_request uuid,p_job text,p_claim uuid,p_operation text,p_input text,p_provider text,p_actor text,p_slot text,p_cap numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH scope AS MATERIALIZED (
        SELECT src.id AS source_id,lower(trim(paid.target_instagram_id)) AS target
        FROM public.analysis_requests src
        JOIN public.earlybird_standard_narrative_replays replay ON replay.source_request_id=src.id
        JOIN public.earlybird_orders paid ON paid.id=replay.order_id
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)=(p_request,p_job,p_claim)
        WHERE src.id=public.earlybird_standard_profile_0109_destination_source(p_request)
          AND p_job='track:reverse-likes:collect'
          AND (job.status,job.claim_workload_role,job.claim_contract_version)=('processing','paid',2)
          AND job.lease_expires_at>statement_timestamp()
          AND (p_provider,p_actor,p_slot)=('apify','datadoping/instagram-likes-scraper','secondary')
          AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs old WHERE old.request_id=src.id AND old.job_key=p_job)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs old WHERE old.request_id=src.id AND old.job_key=p_job)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_selfhosted_auth_runs old
              WHERE old.request_id IN (src.id,p_request) AND old.job_key=p_job)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs previous WHERE previous.request_id=p_request AND previous.job_key=p_job
              AND (previous.operation_key,previous.input_hash,previous.logical_provider,previous.actor_id,previous.credential_slot,previous.max_charge_usd)
                  IS DISTINCT FROM (p_operation,p_input,p_provider,p_actor,p_slot,p_cap))
    ), shortlist AS MATERIALIZED (
        SELECT item.value->>'candidateId' AS candidate,(item.value->>'verificationShortlistRank')::int AS rank
        FROM scope JOIN public.analysis_v2_ai_scoring_stage_checkpoints checkpt
          ON checkpt.request_id=p_request AND checkpt.stage_kind='screening'
        CROSS JOIN LATERAL jsonb_array_elements(checkpt.payload->'candidates') item
        WHERE item.value->>'verificationShortlistRank' IS NOT NULL
    ), profiles AS MATERIALIZED (
        SELECT entity.value->>'candidateId' AS candidate,entity.value->'profile' AS profile
        FROM scope JOIN public.analysis_v2_ai_scoring_stage_checkpoints checkpt
          ON checkpt.request_id=p_request AND checkpt.stage_kind='profile_ai_batch'
        CROSS JOIN LATERAL jsonb_array_elements(checkpt.payload->'outcomes') entity
    ), posts AS MATERIALIZED (
        SELECT shortlist.*,'https://www.instagram.com/'||CASE x.post->>'type' WHEN 'reel' THEN 'reel' ELSE 'p' END
            ||'/'||(x.post->>'shortCode')||'/' AS url,
            (x.post->>'likesCount')::integer::text AS likes,
            (coalesce((x.post->>'likesCountHidden')::boolean,false) IS FALSE)::text AS known
        FROM shortlist JOIN profiles USING (candidate)
        CROSS JOIN LATERAL (
            SELECT el.value AS post FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(profile->'latestPosts')='array' THEN profile->'latestPosts' ELSE '[]'::jsonb END
            ) el
            ORDER BY (el.value->>'timestamp')::timestamptz DESC,(el.value->>'id') COLLATE "C" LIMIT 1
        ) x
        WHERE x.post->>'shortCode' ~ '^[A-Za-z0-9_-]{1,64}$' AND x.post->>'likesCount' ~ '^[0-9]{1,10}$'
    ), input AS MATERIALIZED (
        SELECT array_agg(p.value ORDER BY posts.rank,p.ordinality) parts,count(*)/4 AS post_count
        FROM posts CROSS JOIN LATERAL unnest(ARRAY[posts.candidate,posts.url,posts.likes,posts.known]) WITH ORDINALITY p(value,ordinality)
        HAVING count(*) BETWEEN 4 AND 40
            AND count(DISTINCT posts.url)=count(*)/4 AND count(DISTINCT posts.candidate)=count(*)/4
    )
    SELECT EXISTS (
        SELECT FROM scope CROSS JOIN input
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'candidate-likers',ARRAY['candidate-likers-v3',scope.target,'100']||input.parts
        ) binding
        WHERE (p_operation,p_input)=(binding.operation_key,binding.input_hash)
          AND p_cap=input.post_count*0.155 AND p_cap<=1.55
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0109_unavailable_triage(uuid,text,text),
    public.earlybird_standard_profile_0109_reverse_likes_allowed(uuid,text,uuid,text,text,text,text,text,numeric)
FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.earlybird_standard_narrative_replay_proven(uuid,uuid)',
       $old$    SELECT EXISTS ($old$,
       $new$    SELECT public.earlybird_standard_profile_0109_enrolled(p_order_id,p_source_id) OR EXISTS ($new$),
      ('public.prepare_earlybird_standard_replay_triage(uuid)',
       $old$    SELECT CASE WHEN (SELECT count(*) FROM saved) = 251
       AND (SELECT count(DISTINCT (job_key,account_id)) FROM validated) = 251
       AND (SELECT count(DISTINCT operation_key) FROM validated) = 128
       AND (SELECT count(*) FROM batches) = 9$old$,
       $replacement$    SELECT CASE WHEN
       (
           (SELECT count(*) FROM saved),(SELECT count(DISTINCT (job_key,account_id)) FROM validated),
           (SELECT count(DISTINCT operation_key) FROM validated),(SELECT count(*) FROM batches)
       ) = CASE WHEN EXISTS (SELECT FROM public.earlybird_standard_narrative_replays r
           WHERE r.source_request_id=p_source_id AND r.replay_kind='profile_schema_0109')
           THEN ROW(210::bigint,210::bigint,106::bigint,8::bigint)
           ELSE ROW(251::bigint,251::bigint,128::bigint,9::bigint) END$replacement$),
      ('public.paid_coupon_ai_replay_sources(uuid)',
       $old$    WHERE replay.source_request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id);$old$,
       $new$    WHERE replay.source_request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)
      AND replay.predecessor_request_id <> replay.source_request_id;$new$),
      ('public.earlybird_standard_narrative_repeat_missing(uuid,uuid,text)',
       $old$        WHERE replay.source_request_id = p_source_id$old$,
       $new$        WHERE replay.source_request_id = p_source_id AND replay.replay_kind='narrative'$new$),
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$          AND NOT EXISTS (
              SELECT FROM jsonb_array_elements(expected_triage) retained(value)$old$,
       $new$          AND NOT public.earlybird_standard_profile_0109_unavailable_triage(source_id,p_job_key,prior.operation_key)
          AND NOT EXISTS (
              SELECT FROM jsonb_array_elements(expected_triage) retained(value)$new$),
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$        'sourceRequestId', source_id, 'revisions', media, 'triage', expected_triage
    );$old$,
       $new$        'sourceRequestId', source_id, 'revisions', media, 'triage', expected_triage
    ) || coalesce((
        SELECT jsonb_build_object('profileResolverKeys',coalesce(replay.profile_resolver_keys->p_job_key,'[]'::jsonb))
        FROM public.earlybird_standard_narrative_replays replay
        WHERE replay.source_request_id=source_id AND replay.replay_kind='profile_schema_0109'
    ),'{}'::jsonb);$new$),
      ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
       $old$            PERFORM public.paid_coupon_ai_assert_replay_budget_history(
                p_request_id, p_operation_key, v_coupon_source, v_coupon_order
            );$old$,
       $new$            IF v_coupon_source=public.earlybird_standard_profile_0109_destination_source(p_request_id)
              AND p_stage='genderTriage'
              AND public.earlybird_standard_profile_0109_unavailable_triage(v_coupon_source,p_job_key,p_operation_key)
            THEN
                INSERT INTO public.analysis_v2_scheduler_operations AS saved (
                    request_id,job_key,operation_key,stage,status,claim_token,lease_expires_at,not_before_at,recovery_deadline_at
                ) VALUES (p_request_id,p_job_key,p_operation_key,p_stage,'terminal_unavailable',p_operation_claim_token,
                    least(v_now+make_interval(secs=>p_lease_seconds),v_job.lease_expires_at),v_now,v_now+interval '6 minutes')
                ON CONFLICT (request_id,operation_key) DO UPDATE SET claim_token=EXCLUDED.claim_token,
                    lease_expires_at=EXCLUDED.lease_expires_at,updated_at=clock_timestamp()
                WHERE saved.job_key=p_job_key AND saved.stage=p_stage AND saved.status='terminal_unavailable';
                IF NOT FOUND THEN RAISE EXCEPTION 'ANALYSIS_V2_SCHEDULER_OPERATION_FENCE_MISMATCH'; END IF;
                IF v_job.lease_expires_at<=clock_timestamp()
                THEN RAISE EXCEPTION 'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH'; END IF;
                RETURN QUERY SELECT 'terminal_unavailable'::text,p_operation_claim_token,TRUE,NULL::jsonb,NULL::timestamptz;
                RETURN;
            END IF;
            IF v_coupon_source=public.earlybird_standard_profile_0109_destination_source(p_request_id)
              AND p_stage='genderTriage' AND NOT EXISTS (
                  SELECT FROM public.analysis_v2_profile_gender_plans original
                  CROSS JOIN LATERAL jsonb_array_elements(original.groups) entry
                  WHERE original.request_id=v_coupon_source AND original.job_key='track:profile-ai:batch:2'
                    AND original.job_key=p_job_key AND entry->>'operationKey'=p_operation_key
              ) THEN RAISE EXCEPTION 'PAID_STANDARD_0109_TRIAGE_INPUT_DRIFT'; END IF;
            PERFORM public.paid_coupon_ai_assert_replay_budget_history(
                p_request_id, p_operation_key, v_coupon_source, v_coupon_order
            );$new$),
      ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
       $old$            THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END$old$,
       $new$            THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN p_job_key='track:reverse-likes:collect'
            AND public.earlybird_standard_profile_0109_destination_source(p_request_id) IS NOT NULL
            THEN '{"paidStandardProfileReverseLikes":true}'::JSONB ELSE '{}'::JSONB END$new$),
      ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
       $old$        JOIN public.earlybird_orders paid ON paid.id = replay.order_id WHERE paid.result_request_id = p_request_id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_RETAINED_COLLECTION_REQUIRED'; END IF;$old$,
       $new$        JOIN public.earlybird_orders paid ON paid.id = replay.order_id WHERE paid.result_request_id = p_request_id)
       AND NOT public.earlybird_standard_profile_0109_reverse_likes_allowed(
           p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_STANDARD_REPLAY_RETAINED_COLLECTION_REQUIRED'; END IF;$new$),
      ('public.load_analysis_v2_ai_preparation(uuid,text)',
       $old$            v_checkpoint.request_id := p_request_id;
            RETURN pg_catalog.jsonb_build_object(
                'checkpoint', public.analysis_v2_ai_result_checkpoint_json(v_checkpoint), 'attempts', NULL
            );$old$,
       $new$            -- Read the actual billing row before translating the request alias.
            RETURN pg_catalog.jsonb_build_object(
                'checkpoint', public.analysis_v2_ai_result_checkpoint_json(v_checkpoint) ||
                    pg_catalog.jsonb_build_object('requestId',p_request_id), 'attempts', NULL
            );$new$)
    ) AS patches(signature,original,replacement) LOOP
        body := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_0109_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.original,patch.replacement);
    END LOOP;
END;
$patch$;

-- Maintain the native resolver checkpoint fence and its attempt/usage join.
-- Only the verified Standard lineage is added to the legacy coupon lookup.
DO $resolver$
DECLARE
    signature constant regprocedure := 'public.paid_coupon_reused_gender_resolution(uuid,text)'::regprocedure;
    body text := pg_get_functiondef(signature);
    name_anchor constant text := 'public.paid_coupon_reused_gender_resolution(';
BEGIN
    IF cardinality(string_to_array(body,name_anchor)) <> 2 THEN
        RAISE EXCEPTION 'PAID_STANDARD_0109_RESOLVER_LOOKUP_DRIFT';
    END IF;
    EXECUTE replace(body,name_anchor,'public.paid_coupon_reused_gender_resolution_before_0109(');
END;
$resolver$;

CREATE OR REPLACE FUNCTION public.paid_coupon_reused_gender_resolution(p_request_id uuid,p_operation_key text)
RETURNS SETOF public.analysis_v2_ai_result_checkpoints LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH origin AS MATERIALIZED (SELECT public.earlybird_standard_profile_0109_destination_source(p_request_id) source_id)
    SELECT old.*
    FROM origin CROSS JOIN LATERAL public.paid_coupon_reused_gender_resolution_before_0109(p_request_id,p_operation_key) old
    WHERE origin.source_id IS NULL

    UNION ALL

    SELECT restored.*
    FROM origin
    JOIN public.earlybird_standard_narrative_replays replay ON replay.source_request_id=origin.source_id
      AND replay.replay_kind='profile_schema_0109'
    JOIN public.analysis_v2_ai_result_checkpoints restored ON restored.request_id=origin.source_id
      AND restored.operation_key=p_operation_key
    JOIN LATERAL public.earlybird_standard_profile_0109_resolver_evidence(replay.order_id,origin.source_id) proof
      ON (proof.operation_key,proof.job_key,proof.result_hash)=(restored.operation_key,restored.job_key,restored.result_hash)
    JOIN public.analysis_pipeline_jobs dst_job ON (dst_job.request_id,dst_job.job_key)=(p_request_id,restored.job_key)
    WHERE (restored.stage,restored.source,restored.cache_scope)=('genderResolution','generated','request')
      AND dst_job.status='processing' AND dst_job.lease_token IS NOT NULL AND dst_job.lease_expires_at>statement_timestamp();
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_reused_gender_resolution_before_0109(uuid,text)
FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
