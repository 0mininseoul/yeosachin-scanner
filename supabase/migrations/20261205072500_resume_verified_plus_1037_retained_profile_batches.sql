BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION public.earlybird_plus_1037_first_name_groups(p_request uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT jsonb_agg(e.value ORDER BY e.value->>'operationKey')
    FROM public.analysis_v2_profile_gender_plans p
    CROSS JOIN LATERAL jsonb_array_elements(p.groups) e
    WHERE (p.request_id,p.job_key)=(p_request,'track:profile-ai:batch:5') AND e.value->>'displayNameOnly'='true'
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE (a.request_id,a.operation_key)=(p.request_id,e.value->>'operationKey'))
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE (b.run_id,b.operation_key)=(p.request_id::text,e.value->>'operationKey'))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE (s.request_id,s.operation_key)=(p.request_id,e.value->>'operationKey'))
    HAVING count(*)=12 AND sum(jsonb_array_length(e.value->'accountIds'))=24
      AND encode(sha256(convert_to(jsonb_agg(e.value ORDER BY e.value->>'operationKey')::text,'UTF8')),'hex')
          ='83c38a1ac03c24316dc60560f6c704936a287bba69bbfaed0b60db0fec206a42';
$$;

CREATE FUNCTION public.earlybird_plus_1037_profile_marker(p_request uuid)
RETURNS TABLE(opened_at timestamptz, virgin_groups jsonb) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT m.terminal_at,m.payload->'virgin_groups'
    FROM public.maintenance_jobs m
    WHERE public.earlybird_plus_1037_union_approved(p_request)
      AND (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
         encode(sha256(convert_to('plus_1037_profile_replay:'||p_request::text,'UTF8')),'hex'))
      AND m.payload->>'archive_operation'='plus_1037_profile_replay'
      AND encode(sha256(convert_to((m.payload->'virgin_groups')::text,'UTF8')),'hex')
          ='83c38a1ac03c24316dc60560f6c704936a287bba69bbfaed0b60db0fec206a42'
      AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.earlybird_plus_1037_profile_replay_rows(
    p_request uuid,p_opened_at timestamptz,p_virgin_groups jsonb
) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    WITH expected(batch,n,fingerprint) AS (VALUES
      (0,27,'6d5f113da2c860316c7314c8cb52535a4eb0c6164e776907242c7990dc1fe7e1'),
      (4,20,'6b24577305fdc4e0ec0238e32fc7d6f17dda542d335a2fe379483e0ad84ec6ee'),
      (5,5,'76512e03db91c43b86d91e0c30a5b2584faba1ca6d6c832a4085d349de2b958c'),
      (6,2,'ede5975b33da1595dd82d4fb2a4daca5ba1878eb34749d02e042384be1ba7e0c')
    ), features AS (
     SELECT e.batch,p.job_key,p.ordinal,s.operation_key,s.result_json->'result'->'analyzedSelectionIds' selections,
        public.analysis_v2_result_candidate_id(profile.username) candidate_id
     FROM expected e JOIN public.analysis_v2_profile_media_inputs p
       ON (p.request_id,p.job_key,p.stage)=(p_request,'track:profile-ai:batch:'||e.batch,'feature_remainder')
     JOIN public.analysis_v2_profile_fetch_outcomes profile
        ON (profile.request_id,profile.job_key,profile.ordinal,profile.attempt,profile.status)
            =(p.request_id,'track:profiles:batch:'||e.batch,p.ordinal+1,'fresh_apify','success')
     JOIN public.analysis_v2_scheduler_operations s ON (s.request_id,s.job_key,s.operation_key)=(p.request_id,p.job_key,p.input->>'operationKey')
     JOIN public.analysis_v2_ai_result_checkpoints raw
       ON (raw.request_id,raw.job_key,raw.operation_key,raw.stage)=(s.request_id,s.job_key,s.operation_key,'featureAnalysis')
     WHERE (s.stage,s.status,s.result_json->>'source')=('featureAnalysis','ready','checkpoint')
       AND profile.profile_snapshot->>'isPrivate'='false' AND raw.created_at<p_opened_at
    ), triage AS (
     SELECT s.job_key,s.operation_key,e.value->'result'->'analyzedSelectionIds' selections,
        e.value->>'accountId' account_id,e.value->>'candidateId' candidate_id
     FROM public.analysis_v2_scheduler_operations s
     CROSS JOIN LATERAL jsonb_array_elements(s.result_json->'results') e
     WHERE (s.request_id,s.stage,s.status)=(p_request,'genderTriage','ready')
       AND e.value->>'source' IN ('checkpoint','safe_fallback') AND s.completed_at<p_opened_at
    ), matched AS (
     SELECT f.batch,f.ordinal,f.operation_key feature_key,t.operation_key triage_key,t.account_id,f.candidate_id
     FROM features f JOIN triage t ON t.job_key=f.job_key AND (t.candidate_id=f.candidate_id OR
       (f.selections @> t.selections AND jsonb_array_length(t.selections)>0))
    ), groups AS (
     SELECT e.batch,jsonb_agg(jsonb_build_object('candidateId',m.candidate_id,'accountId',m.account_id,
         'triageOperationKey',m.triage_key,'featureOperationKey',m.feature_key) ORDER BY m.ordinal) profiles
     FROM expected e JOIN matched m ON m.batch=e.batch
     GROUP BY e.batch,e.n,e.fingerprint
     HAVING count(*)=e.n AND count(DISTINCT m.ordinal)=e.n
       AND encode(sha256(convert_to(string_agg(m.ordinal||'|'||m.candidate_id||'|'||m.account_id||'|'||m.triage_key||'|'||m.feature_key,
          chr(10) ORDER BY m.ordinal),'UTF8')),'hex')=e.fingerprint
    )
    SELECT jsonb_agg(jsonb_build_object('batch',g.batch,'profiles',g.profiles,
     'virginGroups',CASE WHEN g.batch=5 THEN p_virgin_groups ELSE '[]'::jsonb END,
     'resolverOperations',coalesce((
        SELECT jsonb_agg(c.operation_key ORDER BY c.operation_key)
        FROM public.analysis_v2_ai_result_checkpoints c JOIN public.analysis_v2_ai_attempts a
          ON (a.request_id,a.operation_key,a.attempt,a.reservation_token)=(c.request_id,c.operation_key,c.attempt,c.reservation_token)
        WHERE (c.request_id,c.job_key,c.stage,a.status,a.usage_complete)
          =(p_request,'track:profile-ai:batch:'||g.batch,'genderResolution','success',true)
          AND c.created_at<p_opened_at
     ),'[]'::jsonb)) ORDER BY g.batch)
    FROM groups g HAVING count(*)=4;
$$;

CREATE FUNCTION public.earlybird_plus_1037_profile_assert_new_cost(
    p_request uuid,p_operation text,p_job text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE resumed_at timestamptz;
BEGIN
    SELECT m.opened_at INTO resumed_at FROM public.earlybird_plus_1037_profile_marker(p_request) m;
    IF resumed_at IS NULL THEN RETURN; END IF;
    IF p_job IN ('track:profile-ai:batch:0','track:profile-ai:batch:4','track:profile-ai:batch:6')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE (s.request_id,s.operation_key)=(p_request,p_operation)
           AND s.job_key IN ('track:profile-ai:batch:0','track:profile-ai:batch:4','track:profile-ai:batch:6'))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE (a.request_id,a.operation_key)=(p_request,p_operation)
                    AND a.created_at<resumed_at)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE (b.run_id,b.operation_key)=(p_request::text,p_operation)
                    AND b.created_at<resumed_at)
    THEN RAISE EXCEPTION 'PAID_PLUS_1037_PROFILE_MODEL_REPEAT'; END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_plus_1037_first_name_groups(uuid),
    public.earlybird_plus_1037_profile_marker(uuid),public.earlybird_plus_1037_profile_replay_rows(uuid,timestamptz,jsonb),
    public.earlybird_plus_1037_profile_assert_new_cost(uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE patch record; body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    FROM public.analysis_requests r$old$,
         $new$        || coalesce((SELECT jsonb_build_object('retainedPlus1037ProfileBatches',
               public.earlybird_plus_1037_profile_replay_rows(r.id,m.opened_at,m.virgin_groups))
             FROM public.earlybird_plus_1037_profile_marker(r.id) m WHERE r.status IN ('pending','processing')),'{}'::jsonb)
    FROM public.analysis_requests r$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    PERFORM public.earlybird_standard_1053_profile_assert_new_cost(p_request_id,p_operation_key,p_job_key);$old$,
         $new$    PERFORM public.earlybird_plus_1037_profile_assert_new_cost(p_request_id,p_operation_key,p_job_key);
    PERFORM public.earlybird_standard_1053_profile_assert_new_cost(p_request_id,p_operation_key,p_job_key);$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        PERFORM public.earlybird_standard_1053_profile_assert_new_cost(v_run_id::UUID,v_operation_key);$old$,
         $new$        PERFORM public.earlybird_plus_1037_profile_assert_new_cost(v_run_id::UUID,v_operation_key);
        PERFORM public.earlybird_standard_1053_profile_assert_new_cost(v_run_id::UUID,v_operation_key);$new$)
    ) AS patches(signature,original,replacement) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_PLUS_1037_PROFILE_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
