BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_standard_narrative_replays
    DROP CONSTRAINT earlybird_standard_narrative_replays_replay_kind_check,
    ADD CONSTRAINT earlybird_standard_narrative_replays_replay_kind_check
        CHECK (replay_kind IN ('narrative','profile_schema_0109','profile_api_2345'));

CREATE FUNCTION public.earlybird_standard_profile_2345_source(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT
        FROM public.earlybird_orders paid
        JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
        JOIN public.analysis_requests src ON src.id=p_source AND src.user_id=paid.user_id
        JOIN public.analysis_preflights pre ON pre.id=src.preflight_id AND pre.user_id=paid.user_id
        JOIN public.analysis_v2_failure_receipts failure ON failure.request_id=src.id
        JOIN public.analysis_v2_provider_cleanup_intents cleanup
          ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
           = (failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
        JOIN public.analysis_pipeline_jobs failed
          ON (failed.request_id,failed.job_key,failed.input_hash)=(src.id,failure.failed_job_key,failure.failed_job_input_hash)
        WHERE paid.id=p_order
          AND paid.paid_at>=timestamptz '2026-12-02 23:45:30+09' AND paid.paid_at<timestamptz '2026-12-02 23:45:31+09'
          AND (paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw,paid.concierge_apify_credential_slot)
              =('standard',6900,6900,'secondary')
          AND paid.status='analysis_in_progress' AND paid.result_request_id=src.id
          AND NOT paid.operator_paid_checkout_pilot AND paid.disclosure_version='earlybird-auto-email-v4'
          AND paid.payment_id IS NOT NULL AND paid.seller_reference_confirmed_at IS NOT NULL
          AND paid.actual_groble_product_id=paid.expected_groble_product_id
          AND (paid.target_followers_count,paid.target_following_count)=(539,499)
          AND src.idempotency_key='earlybird:'||paid.id::text AND src.status='failed' AND src.pipeline_version='v2'
          AND src.plan_access_mode_snapshot='production' AND src.selected_plan_id_snapshot='standard'
          AND src.error_message='AI_GENERATION_REQUEST_ERROR' AND NOT src.public_display_name_triage
          AND src.policy_versions_snapshot->>'aiStage'='ai-stage-policy-v2.11'
          AND src.policy_versions_snapshot->>'risk'='risk-policy-v2.5'
          AND src.policy_versions_snapshot->>'scheduler'='ai-scheduler-v1'
          AND pre.id=paid.preflight_id AND pre.status='consumed' AND pre.consumed_request_id=src.id AND pre.pii_scrubbed_at IS NOT NULL
          AND pre.access_mode='production' AND pre.admission_status='ready' AND pre.admission_selected_plan_id='standard'
          AND pre.admission_refreshed_at IS NOT NULL AND pre.policy_versions_snapshot=src.policy_versions_snapshot
          AND (pre.admission_target_followers_count,pre.admission_target_following_count)=(539,499)
          AND (failure.failed_job_key,failure.error_code)=('track:profile-ai:batch:1',src.error_message)
          AND failure.created_at>=timestamptz '2026-12-03 00:59:23+09' AND failure.created_at<timestamptz '2026-12-03 00:59:24+09'
          AND cleanup.completed_at IS NOT NULL AND failed.status='failed' AND failed.attempt_count=1
          AND EXISTS (
              SELECT FROM public.earlybird_webhook_events w
              WHERE (w.order_id,w.payment_id,w.product_id,w.amount_krw)=(paid.id,paid.payment_id,paid.expected_groble_product_id,6900)
                AND w.event_type='payment.completed' AND w.disposition='accepted'
          )
          AND NOT EXISTS (
              SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
                AND (w.event_type IN ('payment.refunded','payment.cancel_requested')
                     OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0)
          )
          AND NOT EXISTS (SELECT FROM public.earlybird_orders other WHERE other.payment_id=paid.payment_id AND other.id<>paid.id)
          AND NOT EXISTS (SELECT FROM public.paid_coupon_pilot_recovery_holds h WHERE h.order_id=paid.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments e WHERE e.order_id=paid.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients recipient WHERE recipient.order_id=paid.id AND recipient.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox letter WHERE letter.order_id=paid.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries summary WHERE summary.request_id=src.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results summary WHERE summary.request_id=src.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE c.request_id=src.id)
          AND NOT EXISTS (
              SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=src.id
                AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL OR j.status NOT IN ('completed','failed','cancelled'))
          )
          AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=src.id AND j.status='completed')=17
          AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=src.id AND j.job_key='track:reverse-likes:collect')
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE p.request_id=src.id AND p.job_key='track:reverse-likes:collect')
          AND (SELECT count(*) FROM public.analysis_v2_provider_runs p WHERE p.request_id=src.id)=12
          AND (SELECT count(DISTINCT (p.job_key,split_part(p.operation_key,':',1))) FROM public.analysis_v2_provider_runs p
               WHERE p.request_id=src.id AND (p.logical_provider,p.credential_slot,p.status)=('apify','secondary','succeeded')
                AND p.run_id IS NOT NULL AND p.run_started_at IS NOT NULL AND p.terminalized_at IS NOT NULL
                AND p.actual_usage_usd IS NOT NULL AND p.usage_reconciled_at IS NOT NULL AND (
                    (p.job_key ~ '^track:profiles:batch:[0-6]$' AND split_part(p.operation_key,':',1)='profile-fallback'
                        AND p.actor_id='apify/instagram-profile-scraper')
                    OR (p.job_key,split_part(p.operation_key,':',1),p.actor_id) IN (
                        ('track:relationships:collect','relationship-followers','scraping_solutions/instagram-scraper-followers-following-no-cookies'),
                        ('track:relationships:collect','relationship-following','scraping_solutions/instagram-scraper-followers-following-no-cookies'),
                        ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper'),
                        ('track:target-evidence:collect','target-comments','apify/instagram-comment-scraper'),
                        ('track:target-evidence:collect','target-likers','datadoping/instagram-likes-scraper')
                    )
               ))=12
          AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id=src.id::text)=165
          AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id=src.id::text AND b.order_id=paid.id::text
              AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL)=163
          AND (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id=src.id::text AND b.order_id=paid.id::text
              AND b.state='settled' AND b.usage_unknown)=2
          AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations old WHERE old.request_id=src.id
              AND old.status='ready' AND old.result_json IS NOT NULL)=133
          AND EXISTS (
              SELECT FROM public.analysis_order_audit_bundles evidence WHERE evidence.request_id=src.id
                AND evidence.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=src.id)
                AND (evidence.followers_declared,evidence.followers_collected,evidence.following_declared,evidence.following_collected,
                     evidence.public_total,evidence.private_total)=(539,537,499,496,191,228)
          )
    );
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_enrolled(p_order uuid,p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT
        FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders paid ON paid.id=replay.order_id
        JOIN public.users buyer ON buyer.id=paid.user_id AND buyer.lifecycle='active'
        JOIN public.analysis_requests src ON src.id=replay.source_request_id AND src.user_id=buyer.id
        WHERE replay.order_id=p_order AND replay.source_request_id=p_source
          AND replay.predecessor_request_id=p_source AND replay.replay_kind='profile_api_2345'
          AND paid.status IN ('paid','analysis_in_progress') AND src.status='failed'
          AND NOT EXISTS (
              SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
                AND (w.event_type IN ('payment.refunded','payment.cancel_requested')
                     OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0)
          )
    );
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_destination_source(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT replay.source_request_id
    FROM public.earlybird_standard_narrative_replays replay
    JOIN public.earlybird_orders paid ON paid.id=replay.order_id
    JOIN public.earlybird_fulfillments f ON f.order_id=paid.id
    JOIN public.analysis_requests dst ON dst.id=p_request AND dst.user_id=paid.user_id
    JOIN public.analysis_requests src ON src.id=replay.source_request_id AND src.user_id=paid.user_id
    WHERE replay.replay_kind='profile_api_2345'
      AND paid.status='analysis_in_progress' AND paid.result_request_id=dst.id
      AND f.status='analysis_in_progress' AND f.request_id=dst.id AND f.capacity_acquired_at IS NOT NULL
      AND dst.status='processing' AND dst.idempotency_key='earlybird:'||paid.id::text||'.r1'
      AND dst.preflight_id=paid.preflight_id AND dst.pipeline_version='v2'
      AND dst.policy_versions_snapshot=src.policy_versions_snapshot
      AND public.earlybird_standard_profile_2345_enrolled(paid.id,src.id);
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_task_fingerprint(p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*)=3 AND count(job.dispatch_task_name)=3
      AND count(*) FILTER(WHERE job.job_key='track:profile-ai:batch:1' AND job.status='failed')=1
      AND count(*) FILTER(WHERE job.job_key='track:profile-ai:batch:2' AND job.status='cancelled' AND job.attempt_count=0)=1
      AND count(*) FILTER(WHERE job.job_key='track:profile-ai:batch:3' AND job.status='cancelled' AND job.attempt_count=1)=1
    THEN encode(extensions.digest(convert_to(
        string_agg(job.job_key||':'||job.dispatch_generation||':'||job.dispatch_task_name,chr(10) ORDER BY job.job_key),'UTF8'),'sha256'),'hex') END
    FROM public.analysis_pipeline_jobs job WHERE job.request_id=p_source AND job.status IN ('cancelled','failed')
      AND job.dispatch_state IN ('delivered','enqueued') AND job.lease_token IS NULL AND job.lease_expires_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_source(uuid,uuid),
    public.earlybird_standard_profile_2345_enrolled(uuid,uuid),
    public.earlybird_standard_profile_2345_destination_source(uuid),
    public.earlybird_standard_profile_2345_task_fingerprint(uuid)
FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.earlybird_standard_profile_2345_validate_resolver_results(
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
    SELECT (SELECT count(*) FROM expected) = 24
       AND (SELECT count(*) FROM expected WHERE result_hash IS NULL AND job_key='track:profile-ai:batch:3') = 3
       AND (SELECT count(*) FROM expected WHERE result_hash ~ '^[a-f0-9]{64}$') = 21
       AND (SELECT count(*) FROM supplied) BETWEEN 20 AND 21
       AND NOT EXISTS (
           SELECT FROM expected e
           WHERE e.result_hash IS NOT NULL AND NOT EXISTS (
               SELECT FROM supplied s WHERE public.analysis_v2_ai_result_operation_key(s.identity)=e.operation_key
           ) AND NOT (e.job_key='track:profile-ai:batch:4' AND e.media_count=5 AND EXISTS (
               SELECT FROM public.analysis_order_audit_candidates c WHERE c.request_id=p_source
                 AND c.version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_source)
                 AND NOT c.is_private AND c.gender_resolution_operation_key=e.operation_key
                 AND c.feature_operation_key IS NULL
           ))
       )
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
        ) = (SELECT count(*) FROM supplied)
       AND (SELECT count(DISTINCT public.analysis_v2_ai_result_operation_key(s.identity)) FROM supplied s) = (SELECT count(*) FROM supplied);
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_media_verified(p_source uuid,p_media jsonb)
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
    SELECT (SELECT count(*) FROM candidates) = 191
       AND (SELECT count(DISTINCT job_key) FROM revisions) = 6
       AND (SELECT count(*) FROM revisions) = 206
       AND (SELECT count(DISTINCT (job_key,candidate,stage)) FROM revisions) = 206
       AND (SELECT count(*) FROM public.analysis_v2_profile_media_inputs i WHERE i.request_id=p_source
             AND i.input->>'archiveSha256' ~ '^[a-f0-9]{64}$') = 206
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
       ) = 206;
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_resolver_keys(
    p_order uuid,p_source uuid,p_results jsonb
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
    ), maps AS MATERIALIZED (
        SELECT e.job_key,c.canonical_id AS candidate_id,e.operation_key,true AS has_result
        FROM evidence e JOIN cohort c ON c.gender_resolution_operation_key=e.operation_key
        WHERE e.result_hash IS NOT NULL AND c.candidate_id=c.canonical_id
          AND EXISTS (
              SELECT FROM jsonb_array_elements(p_results) proof
              WHERE public.analysis_v2_ai_result_operation_key(proof->'identity')=e.operation_key
          )
          AND e.job_key='track:profile-ai:batch:'||(c.ordinal/30)::text
    ), batches AS (
        SELECT m.job_key,jsonb_agg(jsonb_build_object(
            'candidateId',m.candidate_id,'operationKey',m.operation_key,'hasResult',m.has_result
        ) ORDER BY m.candidate_id) AS bindings FROM maps m GROUP BY m.job_key
    )
    SELECT CASE WHEN (SELECT count(*) FROM maps)=jsonb_array_length(p_results)
           AND (SELECT count(DISTINCT operation_key) FROM maps)=jsonb_array_length(p_results)
           AND (SELECT count(DISTINCT candidate_id) FROM maps)=jsonb_array_length(p_results)
           AND (SELECT count(*) FROM maps WHERE has_result)=jsonb_array_length(p_results)
       THEN (SELECT jsonb_object_agg(job_key,bindings) FROM batches) END;
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_profile_2345_replay(
    p_order uuid,p_task_fingerprint text,p_media jsonb,p_resolver_results jsonb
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
 THEN
        RAISE EXCEPTION 'PAID_STANDARD_2345_INPUT_INVALID';
    END IF;
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_2345_CAPACITY_DISABLED'; END IF;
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
       OR NOT public.earlybird_standard_profile_2345_source(paid.id,source.id)
       OR p_task_fingerprint IS NULL OR p_task_fingerprint IS DISTINCT FROM public.earlybird_standard_profile_2345_task_fingerprint(source.id)
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments r WHERE r.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id
         AND (r.status IN ('pending','processing') OR r.idempotency_key LIKE 'earlybird:'||paid.id::text||'.r%'))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE c.request_id=source.id)
       OR NOT public.earlybird_standard_profile_2345_media_verified(source.id,p_media)
       OR NOT public.earlybird_standard_profile_2345_validate_resolver_results(paid.id,source.id,p_resolver_results)
    THEN RAISE EXCEPTION 'PAID_STANDARD_2345_SOURCE_INELIGIBLE'; END IF;

    resolver_map := public.earlybird_standard_profile_2345_resolver_keys(paid.id,source.id,p_resolver_results);
    IF resolver_map IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_2345_RESOLVER_KEY_DRIFT'; END IF;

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
    IF restored<>jsonb_array_length(p_resolver_results) THEN RAISE EXCEPTION 'PAID_STANDARD_2345_RESOLVER_RESTORE_INCOMPLETE'; END IF;

    INSERT INTO public.analysis_preflights (
        id,user_id,idempotency_key,target_instagram_id,status,exclusion_decision,excluded_instagram_id,access_mode,
        launch_status_snapshot,plan_catalog_snapshot,plan_cards_snapshot,pricing_version,pricing_snapshot,
        policy_versions_snapshot,target_followers_count,target_following_count,target_is_private,
        capacity_required_plan_id,required_plan_id,created_at,updated_at,expires_at,ready_at
    ) VALUES (
        new_preflight,paid.user_id,'earlybird.fulfillment.'||replace(paid.id::text,'-','')||'.r1',
        paid.target_instagram_id,'ready',paid.exclusion_decision,paid.excluded_instagram_id,'production',
        pre.launch_status_snapshot,pre.plan_catalog_snapshot,pre.plan_cards_snapshot,pre.pricing_version,pre.pricing_snapshot,
        pre.policy_versions_snapshot,539,499,false,pre.capacity_required_plan_id,pre.required_plan_id,
        now_at,now_at,now_at+interval '30 minutes',now_at
    );
    INSERT INTO public.earlybird_standard_narrative_replays (
        order_id,source_request_id,predecessor_request_id,prepared_preflight_id,media_by_job,queued_at,replay_kind,profile_resolver_keys
    ) VALUES (paid.id,source.id,source.id,new_preflight,p_media,now_at,'profile_api_2345',resolver_map);
    triage_map := public.prepare_earlybird_standard_replay_triage(source.id);
    IF triage_map IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_2345_TRIAGE_MAP_INVALID'; END IF;
    UPDATE public.earlybird_standard_narrative_replays SET triage_by_job=triage_map || jsonb_build_object('track:profile-ai:batch:2','[]'::jsonb) WHERE order_id=paid.id;
    IF (SELECT count(*) FROM public.earlybird_standard_profile_2345_fresh_candidates(source.id,'track:profile-ai:batch:1'))<>24
       OR (SELECT count(*) FROM public.earlybird_standard_profile_2345_fresh_candidates(source.id,'track:profile-ai:batch:2'))<>30
       OR (SELECT count(*) FROM public.earlybird_standard_profile_2345_fresh_candidates(source.id,'track:profile-ai:batch:3'))<>13
    THEN RAISE EXCEPTION 'PAID_STANDARD_2345_UNSENT_CANDIDATE_PROOF_DRIFT'; END IF;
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

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_validate_resolver_results(uuid,uuid,jsonb),
    public.earlybird_standard_profile_2345_media_verified(uuid,jsonb),
    public.earlybird_standard_profile_2345_resolver_keys(uuid,uuid,jsonb),
    public.enqueue_earlybird_standard_profile_2345_replay(uuid,text,jsonb,jsonb)
FROM PUBLIC,anon,authenticated,service_role;


-- Slot bindings are established by the read-only archive proof. They are
-- indexed by the original persisted group order, and the complete group and
-- originally unsubmitted subset each must still match their proof digest.
CREATE FUNCTION public.earlybird_standard_profile_2345_unsent_slots(p_source uuid,p_job text)
RETURNS TABLE(slot smallint,operation_key text) LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH approved AS (
        SELECT *
        FROM (VALUES
          ('track:profile-ai:batch:1','4a2c36dbc4c457305c59b9f946c734749393d4b23f619576379c2b0a48d0f680','cb214ac172475895358f645135ac51b4caa8268323955c4979f3945c12b4f7ac',12,24,
           '[
             {"groupPosition": 4, "slots": [6, 1]},
             {"groupPosition": 5, "slots": [2, 23]},
             {"groupPosition": 6, "slots": [4, 18]},
             {"groupPosition": 7, "slots": [7, 12]},
             {"groupPosition": 8, "slots": [24, 27]},
             {"groupPosition": 9, "slots": [25, 10]},
             {"groupPosition": 10, "slots": [13, 3]},
             {"groupPosition": 11, "slots": [21, 11]},
             {"groupPosition": 12, "slots": [17, 19]},
             {"groupPosition": 13, "slots": [5, 15]},
             {"groupPosition": 14, "slots": [26, 9]},
             {"groupPosition": 15, "slots": [29, 8]}
           ]'::jsonb),
          ('track:profile-ai:batch:3','6cb3b13ace905f834ed8f59f274a28189bacfd88eb018a2e7bcb84535c11036c','7959ba428ea4437d1ef46f057defcc4ea4dc6c48a306083960000c8da4d5b760',7,13,
           '[
             {"groupPosition": 9, "slots": [25, 26]},
             {"groupPosition": 10, "slots": [23, 22]},
             {"groupPosition": 11, "slots": [16, 15]},
             {"groupPosition": 12, "slots": [3, 2]},
             {"groupPosition": 13, "slots": [5, 19]},
             {"groupPosition": 14, "slots": [1, 21]},
             {"groupPosition": 15, "slots": [13]}
           ]'::jsonb)
        ) trusted(job_key,plan_digest,unsent_digest,operation_count,slot_count,group_slots)
        WHERE trusted.job_key=p_job
    ), original AS MATERIALIZED (
        SELECT member.position,member.value->>'operationKey' AS operation_key,
               jsonb_array_length(member.value->'accountIds') AS account_count,approved.group_slots,
               approved.plan_digest,approved.unsent_digest,approved.operation_count,approved.slot_count
        FROM approved JOIN public.analysis_v2_profile_gender_plans plan
          ON (plan.request_id,plan.job_key)=(p_source,approved.job_key)
        CROSS JOIN LATERAL jsonb_array_elements(plan.groups) WITH ORDINALITY member(value,position)
    ), unsent AS MATERIALIZED (
        SELECT o.* FROM original o
        WHERE NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations op
            WHERE op.request_id=p_source AND op.operation_key=o.operation_key)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts attempt
            WHERE attempt.request_id=p_source AND attempt.operation_key=o.operation_key)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations budget
            WHERE budget.run_id=p_source::text AND budget.operation_key=o.operation_key)
    ), approved_slots AS MATERIALIZED (
        SELECT u.operation_key,(candidate.value)::smallint AS slot
        FROM unsent u
        CROSS JOIN LATERAL jsonb_array_elements(u.group_slots) binding
        CROSS JOIN LATERAL jsonb_array_elements_text(binding->'slots') candidate(value)
        WHERE (binding->>'groupPosition')::bigint=u.position AND jsonb_array_length(binding->'slots')=u.account_count
    )
    SELECT s.slot,s.operation_key FROM approved_slots s CROSS JOIN approved
    WHERE (SELECT count(*) FROM original)=15
      AND (SELECT encode(extensions.digest(convert_to(
          string_agg(o.operation_key||'|'||o.account_count,chr(10) ORDER BY o.position),'UTF8'),'sha256'),'hex')
          FROM original o)=approved.plan_digest
      AND (SELECT count(*) FROM unsent)=approved.operation_count
      AND (SELECT encode(extensions.digest(convert_to(
          string_agg(u.operation_key||'|'||u.account_count,chr(10) ORDER BY u.position),'UTF8'),'sha256'),'hex')
          FROM unsent u)=approved.unsent_digest
      AND (SELECT count(*) FROM approved_slots)=approved.slot_count
      AND (SELECT count(DISTINCT x.slot) FROM approved_slots x)=approved.slot_count
      AND (SELECT count(DISTINCT x.operation_key) FROM approved_slots x)=approved.operation_count;
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_unstarted_batch(p_source uuid,p_job text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT p_job='track:profile-ai:batch:2' AND EXISTS (
        SELECT FROM public.analysis_pipeline_jobs job
        WHERE (job.request_id,job.job_key,job.status,job.attempt_count)=(p_source,p_job,'cancelled',0)
    )
    AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_gender_plans plan WHERE (plan.request_id,plan.job_key)=(p_source,p_job))
    AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_media_inputs media WHERE (media.request_id,media.job_key)=(p_source,p_job))
    AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations op WHERE (op.request_id,op.job_key)=(p_source,p_job))
    AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts attempt WHERE (attempt.request_id,attempt.job_key)=(p_source,p_job));
$$;

-- Only checked slots in an entirely unsubmitted group can start new downstream work.
CREATE FUNCTION public.earlybird_standard_profile_2345_fresh_candidates(p_source uuid,p_job text)
RETURNS TABLE(candidate_id text,slot smallint,operation_key text) LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH scope AS MATERIALIZED (
        SELECT replay.media_by_job->p_job AS media
        FROM public.earlybird_standard_narrative_replays replay WHERE replay.source_request_id=p_source
          AND replay.replay_kind='profile_api_2345'
    ), candidates AS (
        SELECT c.candidate_id::text AS candidate_id,row_number() OVER(ORDER BY c.mutual_ordinal)-1 AS ordinal
        FROM public.analysis_order_audit_candidates c
        WHERE c.request_id=p_source AND NOT c.is_private
          AND c.version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_source)
    ), allowed AS (
        SELECT s.slot,s.operation_key FROM public.earlybird_standard_profile_2345_unsent_slots(p_source,p_job) s
        UNION ALL
        SELECT slot::smallint,NULL::text FROM generate_series(0,29) slot
        WHERE public.earlybird_standard_profile_2345_unstarted_batch(p_source,p_job)
    )
    SELECT c.candidate_id,allowed.slot,allowed.operation_key
    FROM scope CROSS JOIN allowed JOIN candidates c ON allowed.slot=c.ordinal%30
    WHERE p_job='track:profile-ai:batch:'||(c.ordinal/30)::text
      AND (allowed.operation_key IS NULL OR EXISTS (
         SELECT FROM jsonb_array_elements(scope.media) images
         WHERE images->>'stage'='triage' AND images->>'candidateId'=c.candidate_id
      ));
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_scheduler_allowed(
    p_source uuid,p_request uuid,p_job text,p_operation text,p_stage text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE
      WHEN p_stage='genderTriage' THEN (
          p_job IN ('track:profile-ai:batch:1','track:profile-ai:batch:2','track:profile-ai:batch:3')
          AND EXISTS (
              SELECT FROM public.analysis_v2_profile_gender_plans plan
              CROSS JOIN LATERAL jsonb_array_elements(plan.groups) member
              WHERE (plan.request_id,plan.job_key)=(p_request,p_job) AND member->>'operationKey'=p_operation
          )
          AND (public.earlybird_standard_profile_2345_unstarted_batch(p_source,p_job)
              OR EXISTS (SELECT FROM public.earlybird_standard_profile_2345_unsent_slots(p_source,p_job) s
                         WHERE s.operation_key=p_operation))
      )
      WHEN p_stage='featureAnalysis' THEN EXISTS (
          SELECT FROM public.earlybird_standard_profile_2345_fresh_candidates(p_source,p_job) candidate
          JOIN public.analysis_v2_profile_media_inputs media ON (media.request_id,media.job_key,media.ordinal,media.stage)
             =(p_request,p_job,candidate.slot,'feature_remainder')
          WHERE media.input->>'operationKey'=p_operation
            AND (candidate.operation_key IS NULL OR EXISTS (
                SELECT FROM public.analysis_v2_scheduler_operations triage
                WHERE (triage.request_id,triage.job_key,triage.operation_key,triage.stage,triage.status)
                      =(p_request,p_job,candidate.operation_key,'genderTriage','ready')
                  AND triage.result_json IS NOT NULL
            ))
      )
      ELSE false
    END
    AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
        WHERE s.request_id=p_source AND s.operation_key=p_operation)
    AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
        WHERE a.request_id=p_source AND a.operation_key=p_operation)
    AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
        WHERE b.run_id=p_source::text AND b.operation_key=p_operation);
$$;

CREATE FUNCTION public.earlybird_standard_profile_2345_known_unavailable(
    p_source uuid,p_job text,p_operation text,p_stage text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_v2_scheduler_operations op
        WHERE (op.request_id,op.job_key,op.operation_key,op.stage)=(p_source,p_job,p_operation,p_stage)
          AND op.status='terminal_unavailable' AND op.result_json IS NULL
          AND op.lease_expires_at<=statement_timestamp()
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_2345_unsent_slots(uuid,text),
    public.earlybird_standard_profile_2345_unstarted_batch(uuid,text),
    public.earlybird_standard_profile_2345_fresh_candidates(uuid,text),
    public.earlybird_standard_profile_2345_scheduler_allowed(uuid,uuid,text,text,text),
    public.earlybird_standard_profile_2345_known_unavailable(uuid,text,text,text)
FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.earlybird_standard_narrative_replay_proven(uuid,uuid)',
       $old$SELECT public.earlybird_standard_profile_0109_enrolled(p_order_id,p_source_id) OR EXISTS ($old$,
       $new$SELECT public.earlybird_standard_profile_2345_enrolled(p_order_id,p_source_id)
        OR public.earlybird_standard_profile_0109_enrolled(p_order_id,p_source_id) OR EXISTS ($new$),
      ('public.earlybird_standard_narrative_rebound_ready(uuid,uuid,uuid)',
       $old$WHEN replay.replay_kind = 'profile_schema_0109' THEN ($old$,
       $new$WHEN replay.replay_kind IN ('profile_schema_0109','profile_api_2345') THEN ($new$),
      ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
       $old$AND replay.replay_kind = 'profile_schema_0109'$old$,
       $new$AND replay.replay_kind IN ('profile_schema_0109','profile_api_2345')$new$),
      ('public.prepare_earlybird_standard_replay_triage(uuid)',
       $old$           ELSE ROW(251::bigint,251::bigint,128::bigint,9::bigint) END$old$,
       $new$           WHEN EXISTS (SELECT FROM public.earlybird_standard_narrative_replays r
               WHERE r.source_request_id=p_source_id AND r.replay_kind='profile_api_2345')
           THEN ROW(120::bigint,120::bigint,61::bigint,6::bigint)
           ELSE ROW(251::bigint,251::bigint,128::bigint,9::bigint) END$new$),
      ('public.earlybird_standard_profile_0109_media_inputs(uuid,text)',
       $old$        WHERE replay.source_request_id=p_source AND replay.replay_kind='profile_schema_0109'
          AND p_job IN ('track:profile-ai:batch:2','track:profile-ai:batch:7')$old$,
       $new$        WHERE replay.source_request_id=p_source AND (
          (replay.replay_kind='profile_schema_0109' AND p_job IN ('track:profile-ai:batch:2','track:profile-ai:batch:7'))
          OR (replay.replay_kind='profile_api_2345' AND p_job ~ '^track:profile-ai:batch:[013456]$')
        )$new$),
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$AND NOT public.earlybird_standard_profile_0109_unavailable_triage(source_id,p_job_key,prior.operation_key)$old$,
       $new$AND NOT public.earlybird_standard_profile_0109_unavailable_triage(source_id,p_job_key,prior.operation_key)
          AND NOT (public.earlybird_standard_profile_2345_destination_source(p_request_id)=source_id
              AND public.earlybird_standard_profile_2345_known_unavailable(source_id,p_job_key,prior.operation_key,'genderTriage'))$new$),
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$        WHERE replay.source_request_id=source_id AND replay.replay_kind='profile_schema_0109'$old$,
       $new$        WHERE replay.source_request_id=source_id AND replay.replay_kind IN ('profile_schema_0109','profile_api_2345')$new$),
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$        ) ELSE '{}'::jsonb END;$old$,
       $new$        ) ELSE '{}'::jsonb END || CASE
        WHEN public.earlybird_standard_profile_2345_destination_source(p_request_id)=source_id THEN
            jsonb_build_object('freshProfileResolverCandidates',coalesce((
                SELECT jsonb_agg(jsonb_build_object('candidateId',c.candidate_id,'operationKey',c.operation_key) ORDER BY c.slot)
                FROM public.earlybird_standard_profile_2345_fresh_candidates(source_id,p_job_key) c
            ),'[]'::jsonb)) || CASE WHEN p_job_key='track:profile-ai:batch:2' THEN '{}'::jsonb
                ELSE jsonb_build_object('originalMediaInputs',public.earlybird_standard_profile_0109_media_inputs(source_id,p_job_key)) END
        ELSE '{}'::jsonb END;$new$),
      ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
       $old$    IF source_id IS NOT NULL AND ($old$,
       $new$    IF source_id=public.earlybird_standard_profile_2345_destination_source(p_request_id)
          AND (EXISTS (SELECT FROM public.analysis_v2_ai_attempts prior
                   WHERE prior.request_id=source_id AND prior.operation_key=p_operation_key)
            OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations prior
                   WHERE prior.run_id=source_id::text AND prior.operation_key=p_operation_key))
        THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'; END IF;
    IF source_id IS NOT NULL AND ($new$),
      ('public.paid_coupon_reused_gender_resolution(uuid,text)',
       $old$SELECT public.earlybird_standard_profile_0109_destination_source(p_request_id) source_id$old$,
       $new$SELECT coalesce(public.earlybird_standard_profile_0109_destination_source(p_request_id),
            public.earlybird_standard_profile_2345_destination_source(p_request_id)) source_id$new$),
      ('public.paid_coupon_reused_gender_resolution(uuid,text)',
       $old$AND replay.replay_kind='profile_schema_0109'$old$,
       $new$AND replay.replay_kind IN ('profile_schema_0109','profile_api_2345')$new$),
      ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
       $old$AND public.earlybird_standard_profile_0109_destination_source(p_request_id) IS NOT NULL$old$,
       $new$AND coalesce(public.earlybird_standard_profile_0109_destination_source(p_request_id),
            public.earlybird_standard_profile_2345_destination_source(p_request_id)) IS NOT NULL$new$),
      ('public.earlybird_standard_profile_0109_reverse_likes_allowed(uuid,text,uuid,text,text,text,text,text,numeric)',
       $old$WHERE src.id=public.earlybird_standard_profile_0109_destination_source(p_request)$old$,
       $new$WHERE src.id=coalesce(public.earlybird_standard_profile_0109_destination_source(p_request),
            public.earlybird_standard_profile_2345_destination_source(p_request))$new$),
      ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
       $old$              AND p_stage='genderTriage'
              AND public.earlybird_standard_profile_0109_unavailable_triage(v_coupon_source,p_job_key,p_operation_key)$old$,
       $new$              AND p_stage='genderTriage'
              AND public.earlybird_standard_profile_0109_unavailable_triage(v_coupon_source,p_job_key,p_operation_key)
              OR (v_coupon_source=public.earlybird_standard_profile_2345_destination_source(p_request_id)
                  AND (public.earlybird_standard_profile_2345_known_unavailable(v_coupon_source,p_job_key,p_operation_key,p_stage)
                    OR (p_stage='featureAnalysis' AND NOT EXISTS (
                        SELECT FROM public.analysis_v2_scheduler_operations original
                        WHERE (original.request_id,original.job_key,original.operation_key,original.stage)
                           =(v_coupon_source,p_job_key,p_operation_key,p_stage)
                    ) AND NOT public.earlybird_standard_profile_2345_scheduler_allowed(
                        v_coupon_source,p_request_id,p_job_key,p_operation_key,p_stage))))$new$),
      ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
       $old$            PERFORM public.paid_coupon_ai_assert_replay_budget_history(
                p_request_id, p_operation_key, v_coupon_source, v_coupon_order
            );$old$,
       $new$            IF v_coupon_source=public.earlybird_standard_profile_2345_destination_source(p_request_id)
              AND NOT public.earlybird_standard_profile_2345_scheduler_allowed(
                  v_coupon_source,p_request_id,p_job_key,p_operation_key,p_stage
              ) THEN RAISE EXCEPTION 'PAID_STANDARD_2345_SCHEDULER_INPUT_DRIFT'; END IF;
            PERFORM public.paid_coupon_ai_assert_replay_budget_history(
                p_request_id, p_operation_key, v_coupon_source, v_coupon_order
            );$new$)
    ) AS patches(signature,original,replacement) LOOP
        body := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_2345_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.original,patch.replacement);
    END LOOP;
END;
$patch$;

COMMIT;
