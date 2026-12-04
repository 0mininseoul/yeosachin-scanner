BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_standard_1053_profile_replay_rows(p_request uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    WITH features AS (
        SELECT p.ordinal, profile.username, f.operation_key,
            f.result_json->'result'->'analyzedSelectionIds' AS selections
        FROM public.analysis_v2_profile_media_inputs p
        JOIN public.analysis_v2_profile_fetch_outcomes profile
          ON (profile.request_id,profile.job_key,profile.ordinal,profile.attempt,profile.status)
             =(p.request_id,'track:profiles:batch:1',p.ordinal+1,'fresh_apify','success')
        JOIN public.analysis_v2_scheduler_operations f ON (f.request_id,f.job_key,f.operation_key)
             =(p.request_id,p.job_key,p.input->>'operationKey')
        JOIN public.analysis_v2_ai_result_checkpoints raw ON (raw.request_id,raw.job_key,raw.operation_key,raw.stage)
             =(f.request_id,f.job_key,f.operation_key,'featureAnalysis')
        WHERE (p.request_id,p.job_key,p.stage,f.stage,f.status,f.result_json->>'source')
             =(p_request,'track:profile-ai:batch:1','feature_remainder','featureAnalysis','ready','checkpoint')
          AND profile.profile_snapshot->>'isPrivate'='false'
    ), triage AS (
        SELECT s.operation_key,e.value->'result'->'analyzedSelectionIds' selections,e.value->>'accountId' account_id
        FROM public.analysis_v2_scheduler_operations s
        JOIN public.analysis_v2_ai_result_checkpoints raw ON (raw.request_id,raw.job_key,raw.operation_key,raw.stage)
             =(s.request_id,s.job_key,s.operation_key,'genderTriage')
        CROSS JOIN LATERAL jsonb_array_elements(s.result_json->'results') e
        WHERE (s.request_id,s.job_key,s.stage,s.status,e.value->>'source')
             =(p_request,'track:profile-ai:batch:1','genderTriage','ready','checkpoint')
    ), matched AS (
        SELECT f.ordinal,f.username,f.operation_key AS feature_key,t.operation_key AS triage_key,t.account_id
        FROM features f JOIN triage t ON f.selections @> t.selections AND jsonb_array_length(t.selections)>0
    )
    SELECT jsonb_agg(jsonb_build_object('candidateId',public.analysis_v2_result_candidate_id(username),
        'accountId',account_id,'triageOperationKey',triage_key,'featureOperationKey',feature_key) ORDER BY ordinal)
    FROM matched
    HAVING count(*)=14 AND count(DISTINCT ordinal)=14
       AND encode(sha256(convert_to(string_agg(ordinal||'|'||account_id||'|'||triage_key||'|'||feature_key,
           chr(10) ORDER BY ordinal),'UTF8')),'hex')='18841dc94a386a68837aef2ce5d8c9e57536abffd2a81ffb3e16ab4892e48533';
$$;

CREATE FUNCTION public.earlybird_standard_1053_profile_resume_started(p_request uuid)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT h.terminal_at
    FROM public.maintenance_jobs h
    WHERE public.earlybird_standard_1053_union_approved(p_request)
      AND (h.kind,h.state,h.target_key_hash)
          =('rearm','succeeded',encode(sha256(convert_to('standard_1053_profile_replay:'||p_request::text,'UTF8')),'hex'))
      AND h.payload->>'archive_operation'='standard_1053_profile_replay'
      AND h.payload->>'feature_allowlist_sha256'='18841dc94a386a68837aef2ce5d8c9e57536abffd2a81ffb3e16ab4892e48533'
      AND h.payload->>'protected_operation_sha256'='5fc115deb2052e65ce5913792531554a9c21853361276b89f69d614a95643412'
      AND h.content_hash=encode(sha256(convert_to(h.payload::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.earlybird_standard_1053_profile_assert_new_cost(
    p_request uuid,p_operation text,p_job text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE resumed_at timestamptz:=public.earlybird_standard_1053_profile_resume_started(p_request);
BEGIN
    IF resumed_at IS NULL THEN RETURN; END IF;
    IF p_job='track:profile-ai:batch:1'
       OR encode(sha256(convert_to(p_operation,'UTF8')),'hex')=
          '5fc115deb2052e65ce5913792531554a9c21853361276b89f69d614a95643412'
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE
           (s.request_id,s.operation_key,s.job_key)=(p_request,p_operation,'track:profile-ai:batch:1'))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE (a.request_id,a.operation_key)=(p_request,p_operation)
                   AND a.created_at<resumed_at)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE (b.run_id,b.operation_key)=(p_request::text,p_operation)
                   AND b.created_at<resumed_at)
    THEN RAISE EXCEPTION 'PAID_STANDARD_1053_PROFILE_MODEL_REPEAT'; END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_1053_profile_replay_rows(uuid),
    public.earlybird_standard_1053_profile_resume_started(uuid),
    public.earlybird_standard_1053_profile_assert_new_cost(uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE patch record; body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$        || CASE WHEN public.earlybird_standard_1053_profile_resume_started(r.id) IS NOT NULL
                                   AND r.status IN ('pending','processing')
               THEN jsonb_build_object('retainedStandard1053Profiles',
                   public.earlybird_standard_1053_profile_replay_rows(r.id))
               ELSE '{}'::jsonb END
    FROM public.analysis_requests r$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    PERFORM public.earlybird_standard_0956_assert_fresh_attempt(p_request_id,p_operation_key,p_attempt::integer);$old$,
         $new$    PERFORM public.earlybird_standard_1053_profile_assert_new_cost(p_request_id,p_operation_key,p_job_key);
    PERFORM public.earlybird_standard_0956_assert_fresh_attempt(p_request_id,p_operation_key,p_attempt::integer);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        PERFORM public.earlybird_standard_0956_assert_fresh_attempt(v_run_id::UUID,v_operation_key,p_attempt);$old$,
         $new$        PERFORM public.earlybird_standard_1053_profile_assert_new_cost(v_run_id::UUID,v_operation_key);
        PERFORM public.earlybird_standard_0956_assert_fresh_attempt(v_run_id::UUID,v_operation_key,p_attempt);$new$)
    ) AS patches(signature,original,replacement) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_1053_PROFILE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
