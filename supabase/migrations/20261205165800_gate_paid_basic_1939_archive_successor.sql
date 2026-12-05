BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

-- Original archive selection order must agree with the retained scheduler
-- body. The worker still checks each content digest and recomputes model keys.
CREATE FUNCTION public.paid_basic_1939_archive_manifest_matches_v1(p_source jsonb,p_media jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    WITH people AS (
        SELECT value AS person, value->'triageMember'->'result'->'analyzedSelectionIds' AS triage,
            value->'featurePayload'->'result'->'analyzedSelectionIds' AS feature
        FROM jsonb_array_elements(p_source->'people')
    ), expected AS (
        SELECT person->>'candidateId' AS id,'triage'::text AS stage,triage AS selections FROM people
        UNION ALL
        SELECT person->>'candidateId','feature_remainder',(
            SELECT jsonb_agg(f.selection_id ORDER BY f.position)
            FROM jsonb_array_elements_text(feature) WITH ORDINALITY f(selection_id,position)
            WHERE NOT triage ? f.selection_id) FROM people WHERE jsonb_typeof(feature)='array'
    ), matched AS (
        SELECT e.stage,m.revision
        FROM expected e JOIN jsonb_array_elements(p_media) m(revision)
          ON (m.revision->>'candidateId',m.revision->>'stage')=(e.id,e.stage)
        WHERE e.selections IS NOT NULL AND m.revision->>'contentSha256'~'^[a-f0-9]{64}$'
          AND m.revision->'artifactKeys'=(SELECT jsonb_agg(encode(extensions.digest(convert_to(
              'analysis-v2-media-artifact-key:v1'||chr(10)||btrim(a.selection_id),'UTF8'),'sha256'),'hex') ORDER BY a.position)
              FROM jsonb_array_elements_text(e.selections) WITH ORDINALITY a(selection_id,position))
    )
    SELECT jsonb_array_length(p_media)=53 AND count(*)=53
       AND count(DISTINCT (revision->>'candidateId',stage))=53
       AND count(*) FILTER (WHERE stage='triage')=37 AND count(*) FILTER (WHERE stage='feature_remainder')=16
    FROM matched;
$$;

CREATE FUNCTION public.paid_basic_1939_provider_digest_v1(p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone = 'UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(job_key,operation_key,input_hash,
        actor_id,logical_provider,credential_slot,run_id,max_charge_usd,actual_usage_usd)
        ORDER BY job_key,operation_key)::text,'UTF8')),'hex')
    FROM public.analysis_v2_provider_runs
    WHERE request_id=p_source AND (logical_provider,status)=('apify','succeeded')
      AND run_id IS NOT NULL AND run_started_at IS NOT NULL AND terminalized_at IS NOT NULL
      AND actual_usage_usd IS NOT NULL AND usage_reconciled_at IS NOT NULL
    HAVING count(*)=6 AND count(DISTINCT (job_key,operation_key))=6
       AND array_agg(split_part(operation_key,':',1) ORDER BY split_part(operation_key,':',1))=
           ARRAY['candidate-likers','profile-fallback','profile-fallback','relationship-followers','relationship-following','target-profile'];
$$;

-- The same legacy archive enrollment used by verified Standard and Basic
-- successors drives admission and provider adoption. This marker is a seal
-- over its exact one-order scope, including the only two new model keys.
CREATE FUNCTION public.paid_basic_1939_replay_marker_v1(p_order uuid,p_source uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT m.payload
    FROM public.earlybird_vertex_incident_checkpoint_recoveries archive
    JOIN public.maintenance_jobs m ON (m.kind,m.target_key_hash,m.state)=('replay',
        encode(sha256(convert_to('paid-basic-1939-replay:v1'||chr(10)||archive.order_id::text,'UTF8')),'hex'),'succeeded')
    JOIN public.analysis_v2_paid_gender_reviews review ON (review.request_id,review.revision)=(archive.source_request_id,1)
    WHERE (archive.order_id,archive.source_request_id)=(p_order,p_source)
      AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
      AND m.payload->>'sourceDigest'~'^[a-f0-9]{64}$'
      AND m.payload->>'mediaDigest'=encode(sha256(convert_to(archive.media_manifest::text,'UTF8')),'hex')
      AND m.payload->>'reviewSignature'=review.operator_hash
      AND review.revision=(SELECT max(g.revision) FROM public.analysis_v2_paid_gender_reviews g WHERE g.request_id=p_source)
      AND review.bundle_version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_source);
$$;

-- Reservation guards also recognize an enrolled successor after its active
-- proof goes stale. A corrupt marker or a changed review must fail closed.
CREATE FUNCTION public.paid_basic_1939_replay_was_registered_v1(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_requests successor
        JOIN public.earlybird_orders paid ON paid.id=CASE
          WHEN successor.idempotency_key~'^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.]r1$'
          THEN substring(successor.idempotency_key FROM 11 FOR 36)::uuid END
        WHERE successor.id=p_request AND (
          EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('replay',
              encode(sha256(convert_to('paid-basic-1939-replay:v1'||chr(10)||paid.id::text,'UTF8')),'hex')))
          OR (paid.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND paid.paid_at<timestamptz '2026-12-02 19:39:52+09'
              AND EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries a WHERE a.order_id=paid.id)))
    );
$$;

CREATE FUNCTION public.paid_basic_1939_replay_scope_v1(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid,marker jsonb) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT enrolled.order_id,enrolled.source_request_id,proof.marker
    FROM public.earlybird_vertex_incident_checkpoint_recoveries enrolled
    JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id)=(enrolled.order_id,p_request)
    CROSS JOIN LATERAL (SELECT public.paid_basic_1939_replay_marker_v1(enrolled.order_id,enrolled.source_request_id) AS marker) proof
    WHERE proof.marker IS NOT NULL AND public.paid_basic_1939_reused_feature_source_v1(p_request,enrolled.source_request_id);
$$;

CREATE FUNCTION public.enqueue_paid_basic_1939_archive_successor_v1(
    p_order uuid,p_source uuid,p_source_digest text,p_provider_digest text,p_task_digest text,
    p_media jsonb,p_narrative_operations text[]
) RETURNS boolean LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone = 'UTC' AS $$
DECLARE
    evidence jsonb;
    signature text;
    marker jsonb;
BEGIN
    IF (p_source_digest~'^[a-f0-9]{64}$' AND p_provider_digest~'^[a-f0-9]{64}$' AND p_task_digest~'^[a-f0-9]{64}$') IS NOT TRUE
       OR jsonb_typeof(p_media) IS DISTINCT FROM 'array' OR octet_length(p_media::text)>150000
       OR cardinality(p_narrative_operations) IS DISTINCT FROM 2
       OR p_narrative_operations[1] IS NOT DISTINCT FROM p_narrative_operations[2]
       OR EXISTS (SELECT FROM unnest(p_narrative_operations) o WHERE (o~'^high-risk-narrative:[a-f0-9]{64}$') IS NOT TRUE)
    THEN RETURN false; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM public.earlybird_orders o JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_source)
    WHERE (o.id,o.result_request_id,o.status,f.status)=(p_order,p_source,'analysis_in_progress','manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND f.next_attempt_at<timestamptz '2099-01-01+00'
      AND public.paid_result_email_recipient(o.id,o.user_id) IS NOT NULL
    FOR UPDATE OF o,f NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    evidence:=public.load_paid_basic_1939_retained_profile_source_v1(p_order,p_source);
    IF evidence->>'sourceDigest' IS DISTINCT FROM p_source_digest
       OR public.paid_basic_1939_archive_manifest_matches_v1(evidence,p_media) IS NOT TRUE
       OR public.paid_basic_1939_provider_digest_v1(p_source) IS DISTINCT FROM p_provider_digest
       OR EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments other
           WHERE other.order_id=p_order OR other.source_request_id=p_source)
       OR EXISTS (SELECT FROM public.paid_narrative_recoveries other WHERE other.order_id=p_order)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_source AND a.operation_key=ANY(p_narrative_operations))
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.order_id=p_order::text AND b.operation_key=ANY(p_narrative_operations))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_source
           AND (j.status NOT IN ('completed','cancelled','failed') OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR NOT EXISTS (
           SELECT FROM public.analysis_v2_failure_receipts failure
           JOIN public.analysis_v2_provider_cleanup_intents cleanup
             ON (cleanup.request_id,cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
              =(failure.request_id,failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)
               =(failure.request_id,failure.failed_job_key,failure.failed_job_input_hash)
           WHERE failure.request_id=p_source AND failure.failed_job_key='track:narratives:batch:0'
             AND cleanup.completed_at IS NOT NULL AND j.status='failed' AND j.dispatch_state='delivered'
             AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_task_digest
       )
    THEN RAISE EXCEPTION 'PAID_BASIC_1939_ADMISSION_PROOF_INCOMPLETE'; END IF;

    SELECT operator_hash INTO STRICT signature FROM public.analysis_v2_paid_gender_reviews
    WHERE (request_id,revision)=(p_source,1);
    marker:=jsonb_build_object('version',1,'sourceDigest',p_source_digest,'providerDigest',p_provider_digest,
        'mediaDigest',encode(sha256(convert_to(p_media::text,'UTF8')),'hex'),'reviewSignature',signature,
        'oldTaskDigest',p_task_digest,'narratives',to_jsonb(p_narrative_operations));
    INSERT INTO public.earlybird_vertex_incident_checkpoint_recoveries(order_id,source_request_id,media_manifest)
    VALUES (p_order,p_source,p_media);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('replay',encode(sha256(convert_to('paid-basic-1939-replay:v1'||chr(10)||p_order::text,'UTF8')),'hex'),
        'succeeded',clock_timestamp(),marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));

    -- Existing paid FIFO holds the slot; this call prepares the successor and
    -- leaves all original request, payment and unsettled reservation rows intact.
    PERFORM public.recover_earlybird_schema_failed_fulfillment(p_order);
    RETURN true;
END;
$$;

CREATE FUNCTION public.load_paid_basic_1939_profile_worker_v1(p_request uuid,p_job text,p_claim uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    scope record;
    input_hash text;
    media jsonb;
    evidence jsonb;
    people jsonb;
    triage jsonb;
    feature_operations jsonb;
    signed_women jsonb;
BEGIN
    SELECT * INTO scope FROM public.paid_basic_1939_replay_scope_v1(p_request);
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1939_ARCHIVE_SCOPE_INVALID'; END IF;
    SELECT j.input_hash INTO STRICT input_hash FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.lease_token)=(p_request,p_job,p_claim) AND j.lease_expires_at>clock_timestamp();
    evidence:=public.load_paid_basic_1939_retained_profile_source_v1(scope.order_id,scope.source_request_id);
    IF evidence->>'sourceDigest' IS DISTINCT FROM scope.marker->>'sourceDigest' THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_SOURCE_DIGEST_DRIFT';
    END IF;
    PERFORM public.rehydrate_paid_basic_1939_profile_batch_v1(scope.order_id,scope.source_request_id,p_request,
        p_job,p_claim,input_hash,scope.marker->>'sourceDigest');
    SELECT jsonb_agg(person) INTO people FROM jsonb_array_elements(evidence->'people') person WHERE person->>'jobKey'=p_job;
    SELECT jsonb_agg(revision) INTO media FROM public.earlybird_vertex_incident_checkpoint_recoveries archive
    CROSS JOIN LATERAL jsonb_array_elements(archive.media_manifest) revision
    WHERE archive.order_id=scope.order_id AND EXISTS (SELECT FROM jsonb_array_elements(people) p
        WHERE p->>'candidateId'=revision->>'candidateId');
    SELECT jsonb_agg(jsonb_build_object('accountId',person->'triageMember'->>'accountId',
        'operationKey',person->>'triageOperationKey','artifactKeys',revision->'artifactKeys')) INTO triage
    FROM jsonb_array_elements(people) person JOIN jsonb_array_elements(media) revision
      ON (revision->>'candidateId',revision->>'stage')=(person->>'candidateId','triage');
    SELECT coalesce(jsonb_object_agg(person->>'candidateId',person->'featureOperationKey'),'{}'::jsonb)
    INTO feature_operations FROM jsonb_array_elements(people) person;
    SELECT coalesce(jsonb_agg(person->>'candidateId'),'[]'::jsonb) INTO signed_women
    FROM jsonb_array_elements(people) person WHERE person->>'operatorGender'='female';
    RETURN jsonb_build_object('sourceRequestId',scope.source_request_id,'revisions',media,'triage',triage,
        'freshProfileResolverCandidates','[]'::jsonb,'retainedFeatureOperations',feature_operations,
        'retainedSignedFemaleMedia',signed_women);
END;
$$;

DO $migration$
DECLARE
    change record;
    definition text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.earlybird_checkpoint_recovery_proven(uuid,uuid)',
         '    SELECT public.',
         '    SELECT public.paid_basic_1939_replay_marker_v1($1,$2) IS NOT NULL OR public.'),
        ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
         'STABLE SECURITY DEFINER','VOLATILE SECURITY DEFINER'),
        ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
         '    IF source_id IS NULL OR p_job_key',
         $new$    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN
        RETURN public.load_paid_basic_1939_profile_worker_v1(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF source_id IS NULL OR p_job_key$new$),
        ('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)',
         $old$    IF p_job_key='coordinator:join:primary-evidence' THEN$old$,
         $new$    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id)
       AND NOT EXISTS (SELECT FROM public.paid_basic_1939_replay_scope_v1(p_request_id)) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_ARCHIVE_SCOPE_INVALID';
    END IF;
    IF p_job_key='coordinator:join:primary-evidence' THEN$new$),
        ('public.assert_earlybird_vertex_incident_model_not_repeated(uuid,text)',
         E'BEGIN\n',
         $new$BEGIN
    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) AND NOT EXISTS (
        SELECT FROM public.paid_basic_1939_replay_scope_v1(p_request_id) scope
        WHERE (scope.marker->'narratives') ? p_operation_key) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN';
    END IF;
$new$),
        ('public.authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)',
         E'BEGIN\n',
         $new$BEGIN
    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) AND (
       p_job_key IS DISTINCT FROM 'track:narratives:batch:0'
       OR NOT EXISTS (SELECT FROM public.paid_basic_1939_replay_scope_v1(p_request_id))) THEN
        RETURN FALSE;
    END IF;
$new$),
        ('public.authorize_paid_standard_vertex_dispatch_v1(uuid,text,uuid,text)',
         E'BEGIN\n',
         $new$BEGIN
    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN FALSE; END IF;
$new$),
        ('public.reserve_paid_standard_ai_attempt_v1(uuid,text,uuid,text,smallint,uuid,jsonb,text)',
         E'BEGIN\n',
         $new$BEGIN
    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN';
    END IF;
$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         '    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);',
         $new$    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id)
       AND (p_job_key,p_attempt,p_metadata->>'stage',p_metadata->>'max_output_tokens')
            IS DISTINCT FROM ('track:narratives:batch:0',1,'highRiskNarrative','12288') THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN';
    END IF;
    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         '    v_order_id := COALESCE(v_order_id, v_run_id);',
         $new$    v_order_id := COALESCE(v_order_id, v_run_id);
    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
        IF public.paid_basic_1939_replay_was_registered_v1(v_run_id::uuid) AND NOT EXISTS (
            SELECT FROM public.paid_basic_1939_replay_scope_v1(v_run_id::uuid) scope
            WHERE (scope.order_id::text,1,12288)=(v_order_id,p_attempt,p_max_output_tokens)
              AND (scope.marker->'narratives') ? v_operation_key
        ) THEN RAISE EXCEPTION 'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN'; END IF;
    END IF;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         '    RETURN public.analysis_v2_reserve_provider_run_internal(',
         $new$    IF public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PROVIDER_RESERVATION_FORBIDDEN';
    END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal($new$)
    ) AS patches(signature,prior,replacement) LOOP
        IF change.signature IN ('public.authorize_paid_standard_vertex_dispatch_v1(uuid,text,uuid,text)',
            'public.reserve_paid_standard_ai_attempt_v1(uuid,text,uuid,text,smallint,uuid,jsonb,text)')
           AND to_regprocedure(change.signature) IS NULL THEN CONTINUE; END IF;
        definition:=pg_get_functiondef(change.signature::regprocedure);
        IF cardinality(string_to_array(definition,change.prior))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_RECOVERY_ROUTINE_DRIFT %',change.signature;
        END IF;
        EXECUTE replace(definition,change.prior,change.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_1939_archive_manifest_matches_v1(jsonb,jsonb),
    public.paid_basic_1939_provider_digest_v1(uuid),public.paid_basic_1939_replay_marker_v1(uuid,uuid),
    public.paid_basic_1939_replay_scope_v1(uuid),public.paid_basic_1939_replay_was_registered_v1(uuid),
    public.enqueue_paid_basic_1939_archive_successor_v1(uuid,uuid,text,text,text,jsonb,text[]),
    public.load_paid_basic_1939_profile_worker_v1(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
