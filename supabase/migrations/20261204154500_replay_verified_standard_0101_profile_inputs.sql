BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_standard_narrative_replays
    DROP CONSTRAINT earlybird_standard_narrative_replays_replay_kind_check,
    ADD CONSTRAINT earlybird_standard_narrative_replays_replay_kind_check
        CHECK (replay_kind IN ('narrative','profile_schema_0109','profile_api_2345','profile_api_0101'));

-- Match the original payment by its verified time and frozen snapshot. The
-- same fingerprint is available when validating the admitted successor.
CREATE FUNCTION public.earlybird_standard_profile_0101_payment(p_source uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_requests src
        JOIN public.earlybird_orders paid ON paid.user_id=src.user_id
          AND src.idempotency_key='earlybird:'||paid.id::text
        WHERE src.id=p_source AND paid.paid_at>=timestamptz '2026-12-03 01:01:35+09'
          AND paid.paid_at<timestamptz '2026-12-03 01:01:36+09'
          AND (paid.plan_id,paid.target_followers_count,paid.target_following_count)=('standard',534,527)
    );
$$;

-- The old paid request saved lossless neutral outcomes, never a successful
-- provider response for those keys. The native terminal fallback preserves
-- their evidence without admitting an attempt or changing an old reservation.
CREATE FUNCTION public.earlybird_standard_profile_0101_terminal_proof(
    p_source uuid,p_job text,p_operation text,p_stage text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.analysis_v2_scheduler_operations op
          ON (op.request_id,op.job_key,op.operation_key,op.stage)=(p_source,p_job,p_operation,p_stage)
        WHERE replay.source_request_id=p_source AND replay.replay_kind='profile_api_0101'
          AND op.lease_expires_at<=statement_timestamp()
          AND (
              (p_stage='privateAccountName' AND p_job ~ '^track:private-names:batch:[0-2]$'
                AND (op.status,op.result_json->>'source',op.result_json->>'operationKey')
                    =('ready','safe_fallback',p_operation)
                AND op.result_json->'resultHash'='null'::jsonb
                AND jsonb_array_length(op.result_json->'results')=CASE WHEN p_job='track:private-names:batch:2' THEN 3 ELSE 100 END
                AND NOT EXISTS (
                    SELECT FROM jsonb_array_elements(op.result_json->'results') item
                    WHERE (item->>'femaleScore',item->>'isName',item->>'confidence')
                       IS DISTINCT FROM ('0.5','false','0')
                ))
              OR (p_stage='genderTriage' AND p_job='track:profile-ai:batch:6'
                AND (op.status,op.result_json->>'operationKey')=('ready',p_operation)
                AND jsonb_array_length(op.result_json->'results')=2
                AND NOT EXISTS (
                    SELECT FROM jsonb_array_elements(op.result_json->'results') item
                    WHERE (item->>'source',item->'result'->'assessment'->>'inferredGender')
                        IS DISTINCT FROM ('safe_fallback','unknown')
                ))
              OR (p_stage='featureAnalysis' AND p_job='track:profile-ai:batch:6'
                AND op.status='claimed' AND op.result_json IS NULL
                AND EXISTS (
                   SELECT FROM public.vertex_ai_budget_reservations budget
                   WHERE budget.run_id=p_source::text AND budget.order_id=replay.order_id::text
                     AND budget.operation_key=p_operation AND budget.state='cancelled' AND budget.usage_unknown
                )
                AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts attempt
                    WHERE attempt.request_id=p_source AND attempt.operation_key=p_operation))
          )
    );
$$;

CREATE FUNCTION public.earlybird_standard_profile_0101_old_tasks(p_source uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*)=9 AND count(j.dispatch_task_name)=9
         AND count(*) FILTER(WHERE j.job_key='track:profile-ai:batch:6' AND j.status='failed' AND j.attempt_count=1)=1
         AND count(*) FILTER(WHERE j.job_key<>'track:profile-ai:batch:6' AND j.status='cancelled' AND j.attempt_count=0)=8
    THEN encode(extensions.digest(convert_to(
        string_agg(j.job_key||':'||j.dispatch_generation||':'||j.dispatch_task_name,chr(10) ORDER BY j.job_key),'UTF8'),'sha256'),'hex')
    END
    FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_source AND j.job_key ~ '^track:profile-ai:batch:[0-8]$'
      AND j.dispatch_state IN ('delivered','enqueued') AND j.lease_token IS NULL AND j.lease_expires_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0101_payment(uuid),
    public.earlybird_standard_profile_0101_terminal_proof(uuid,text,text,text),
    public.earlybird_standard_profile_0101_old_tasks(uuid)
FROM PUBLIC,anon,authenticated,service_role;

-- Keep the working same-payment admission and archive validation unchanged.
-- The new source has a different frozen snapshot, one archived profile batch,
-- and no accepted resolver response to insert.
DO $clone$
DECLARE
    body text;
    restore_from text := '    resolver_map := public.earlybird_standard_profile_0101_resolver_keys';
    restore_until text := '    INSERT INTO public.analysis_preflights (';
    start_at integer;
    end_at integer;
    labels record;
BEGIN
    body:=pg_get_functiondef('public.earlybird_standard_profile_2345_source(uuid,uuid)'::regprocedure);
    FOR labels IN SELECT * FROM (VALUES
        ('earlybird_standard_profile_2345_source(', 'earlybird_standard_profile_0101_source('),
        ('2026-12-02 23:45:30+09','2026-12-03 01:01:35+09'),
        ('2026-12-02 23:45:31+09','2026-12-03 01:01:36+09'),
        ('(539,499)','(534,527)'),
        ('track:profile-ai:batch:1','track:profile-ai:batch:6'),
        ('2026-12-03 00:59:23+09','2026-12-03 03:17:31+09'),
        ('2026-12-03 00:59:24+09','2026-12-03 03:17:32+09'),
        ($old$j.status='completed')=17$old$,$new$j.status='completed')=15$new$),
        ($old$p.request_id=src.id)=12$old$,$new$p.request_id=src.id)=14$new$),
        ($old$p.job_key ~ '^track:profiles:batch:[0-6]$'$old$,$new$p.job_key ~ '^track:profiles:batch:[0-8]$'$new$),
        ($old$               ))=12$old$,$new$               ))=14$new$),
        ($old$b.run_id=src.id::text)=165$old$,$new$b.run_id=src.id::text)=13$new$),
        ($old$AND b.state='settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL)=163$old$,
         $new$AND b.state='cancelled' AND b.usage_unknown AND b.actual_cost_usd IS NULL)=1
          AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE a.request_id=src.id)=12
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=src.id AND a.status='success')$new$),
        ($old$AND b.state='settled' AND b.usage_unknown)=2$old$,$new$AND b.state='settled' AND b.usage_unknown)=12$new$),
        ($old$old.status='ready' AND old.result_json IS NOT NULL)=133$old$,
         $new$old.status='ready' AND old.result_json IS NOT NULL)=6$new$),
        ('(539,537,499,496,191,228)','(534,534,527,527,256,203)')
    ) value(before,after) LOOP
        IF strpos(body,labels.before)=0 THEN RAISE EXCEPTION 'PAID_STANDARD_0101_SOURCE_TEMPLATE_DRIFT'; END IF;
        body:=replace(body,labels.before,labels.after);
    END LOOP;
    EXECUTE body;

    body:=pg_get_functiondef('public.earlybird_standard_profile_2345_media_verified(uuid,jsonb)'::regprocedure);
    FOR labels IN SELECT * FROM (VALUES
        ('earlybird_standard_profile_2345_media_verified(', 'earlybird_standard_profile_0101_media_verified('),
        ('= 191','= 256'),
        ('FROM revisions) = 6','FROM revisions) = 1'),
        ('= 206','= 36')
    ) value(before,after) LOOP
        IF strpos(body,labels.before)=0 THEN RAISE EXCEPTION 'PAID_STANDARD_0101_MEDIA_TEMPLATE_DRIFT'; END IF;
        body:=replace(body,labels.before,labels.after);
    END LOOP;
    EXECUTE body;

    body:=pg_get_functiondef('public.enqueue_earlybird_standard_profile_2345_replay(uuid,text,jsonb,jsonb)'::regprocedure);
    body:=replace(replace(body,'2345','0101'),'539,499,false','534,527,false');
    start_at:=strpos(body,restore_from);
    end_at:=strpos(body,restore_until);
    IF start_at=0 OR end_at<=start_at THEN RAISE EXCEPTION 'PAID_STANDARD_0101_ENQUEUE_TEMPLATE_DRIFT'; END IF;
    body:=overlay(body placing '    resolver_map := ''{}''::jsonb;'||chr(10)||chr(10)
        from start_at for end_at-start_at);
    FOR labels IN SELECT * FROM (VALUES
        ($old$p_media jsonb, p_resolver_results jsonb)$old$,$new$p_media jsonb)$new$),
        ($old$
       OR p_resolver_results IS NULL OR octet_length(p_resolver_results::text)>64000
 THEN$old$,$new$ THEN$new$),
        ($old$    restored int;
$old$,''),
        ($old$public.earlybird_standard_profile_0101_task_fingerprint(source.id)$old$,
         $new$public.earlybird_standard_profile_0101_old_tasks(source.id)$new$),
        ($old$
       OR NOT public.earlybird_standard_profile_0101_validate_resolver_results(paid.id,source.id,p_resolver_results)$old$,''),
        ($old$    triage_map := public.prepare_earlybird_standard_replay_triage(source.id);
    IF triage_map IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_0101_TRIAGE_MAP_INVALID'; END IF;
    UPDATE public.earlybird_standard_narrative_replays SET triage_by_job=triage_map || jsonb_build_object('track:profile-ai:batch:2','[]'::jsonb) WHERE order_id=paid.id;
    IF (SELECT count(*) FROM public.earlybird_standard_profile_0101_fresh_candidates(source.id,'track:profile-ai:batch:1'))<>24
       OR (SELECT count(*) FROM public.earlybird_standard_profile_0101_fresh_candidates(source.id,'track:profile-ai:batch:2'))<>30
       OR (SELECT count(*) FROM public.earlybird_standard_profile_0101_fresh_candidates(source.id,'track:profile-ai:batch:3'))<>13
    THEN RAISE EXCEPTION 'PAID_STANDARD_0101_UNSENT_CANDIDATE_PROOF_DRIFT'; END IF;$old$,
         $new$    SELECT jsonb_object_agg('track:profile-ai:batch:'||batch,'[]'::jsonb)
      INTO triage_map FROM generate_series(0,8) batch;
    UPDATE public.earlybird_standard_narrative_replays SET triage_by_job=triage_map WHERE order_id=paid.id;
    IF (SELECT count(*) FROM public.earlybird_standard_profile_2345_fresh_candidates(source.id,'track:profile-ai:batch:6'))<>24
       OR (SELECT count(*) FROM generate_series(0,8) batch
           CROSS JOIN LATERAL public.earlybird_standard_profile_2345_fresh_candidates(source.id,'track:profile-ai:batch:'||batch)
           WHERE batch<>6)<>226
       OR (SELECT count(*) FROM public.analysis_v2_scheduler_operations op
           WHERE op.request_id=source.id AND public.earlybird_standard_profile_0101_terminal_proof(
               source.id,op.job_key,op.operation_key,op.stage))<>7
    THEN RAISE EXCEPTION 'PAID_STANDARD_0101_REUSE_PROOF_DRIFT'; END IF;$new$)
    ) value(before,after) LOOP
        IF cardinality(string_to_array(body,labels.before))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_0101_ENQUEUE_ANCHOR_DRIFT';
        END IF;
        body:=replace(body,labels.before,labels.after);
    END LOOP;
    EXECUTE body;
END;
$clone$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_0101_source(uuid,uuid),
    public.earlybird_standard_profile_0101_media_verified(uuid,jsonb),
    public.enqueue_earlybird_standard_profile_0101_replay(uuid,text,jsonb)
FROM PUBLIC,anon,authenticated,service_role;

-- Only the registered exact lineage inherits the same-payment execution fences.
DO $extend$
DECLARE
    patch record;
    body text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.earlybird_standard_profile_2345_enrolled(uuid,uuid)',
       $old$AND replay.predecessor_request_id=p_source AND replay.replay_kind='profile_api_2345'$old$,
       $new$AND replay.predecessor_request_id=p_source AND (
            replay.replay_kind='profile_api_2345'
            OR (replay.replay_kind='profile_api_0101' AND public.earlybird_standard_profile_0101_payment(p_source))
          )$new$),
      ('public.earlybird_standard_profile_2345_destination_source(uuid)',
       $old$WHERE replay.replay_kind='profile_api_2345'$old$,
       $new$WHERE replay.replay_kind IN ('profile_api_2345','profile_api_0101')$new$),
      ('public.earlybird_standard_narrative_rebound_ready(uuid,uuid,uuid)',
       $old$WHEN replay.replay_kind IN ('profile_schema_0109','profile_api_2345') THEN ($old$,
       $new$WHEN replay.replay_kind IN ('profile_schema_0109','profile_api_2345','profile_api_0101') THEN ($new$),
      ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
       $old$AND replay.replay_kind IN ('profile_schema_0109','profile_api_2345')$old$,
       $new$AND replay.replay_kind IN ('profile_schema_0109','profile_api_2345','profile_api_0101')$new$),
      ('public.earlybird_standard_profile_2345_unsent_slots(uuid,text)',
       $old$        ) trusted(job_key,plan_digest,unsent_digest,operation_count,slot_count,group_slots)
        WHERE trusted.job_key=p_job$old$,
       $new$          ,('track:profile-ai:batch:6','ffc4f64a1f378800cc1ed8607a2d8b29761986150d6fbaead66ba2f410300836','a55b24f2cbcac2ae7e034ca873b3a87cbbf7553d214ccc93e8b7419a42530a48',12,24,
           '[
             {"groupPosition": 4, "slots": [28, 24]},
             {"groupPosition": 5, "slots": [4, 18]},
             {"groupPosition": 6, "slots": [9, 17]},
             {"groupPosition": 7, "slots": [26, 8]},
             {"groupPosition": 8, "slots": [5, 25]},
             {"groupPosition": 9, "slots": [11, 27]},
             {"groupPosition": 10, "slots": [15, 3]},
             {"groupPosition": 11, "slots": [20, 7]},
             {"groupPosition": 12, "slots": [6, 2]},
             {"groupPosition": 13, "slots": [16, 22]},
             {"groupPosition": 14, "slots": [19, 21]},
             {"groupPosition": 15, "slots": [13, 10]}
           ]'::jsonb)
        ) trusted(job_key,plan_digest,unsent_digest,operation_count,slot_count,group_slots)
        WHERE trusted.job_key=p_job
          AND (p_job='track:profile-ai:batch:6')=public.earlybird_standard_profile_0101_payment(p_source)$new$),
      ('public.earlybird_standard_profile_2345_unstarted_batch(uuid,text)',
       $old$    SELECT p_job='track:profile-ai:batch:2' AND EXISTS ($old$,
       $new$    SELECT CASE WHEN public.earlybird_standard_profile_0101_payment(p_source)
        THEN p_job ~ '^track:profile-ai:batch:[0-578]$'
        ELSE p_job='track:profile-ai:batch:2' END AND EXISTS ($new$),
      ('public.earlybird_standard_profile_2345_fresh_candidates(uuid,text)',
       $old$AND replay.replay_kind='profile_api_2345'$old$,
       $new$AND replay.replay_kind IN ('profile_api_2345','profile_api_0101')$new$),
      ('public.earlybird_standard_profile_2345_scheduler_allowed(uuid,uuid,text,text,text)',
       $old$p_job IN ('track:profile-ai:batch:1','track:profile-ai:batch:2','track:profile-ai:batch:3')$old$,
       $new$p_job ~ '^track:profile-ai:batch:[0-8]$'$new$),
      ('public.earlybird_standard_profile_2345_known_unavailable(uuid,text,text,text)',
       $old$    SELECT EXISTS ($old$,
       $new$    SELECT public.earlybird_standard_profile_0101_terminal_proof(p_source,p_job,p_operation,p_stage)
       OR EXISTS ($new$),
      ('public.earlybird_standard_profile_0109_media_inputs(uuid,text)',
       $old$          OR (replay.replay_kind='profile_api_2345' AND p_job ~ '^track:profile-ai:batch:[013456]$')$old$,
       $new$          OR (replay.replay_kind='profile_api_2345' AND p_job ~ '^track:profile-ai:batch:[013456]$')
          OR (replay.replay_kind='profile_api_0101' AND p_job='track:profile-ai:batch:6')$new$),
      ('public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)',
       $old$            ),'[]'::jsonb)) || CASE WHEN p_job_key='track:profile-ai:batch:2' THEN '{}'::jsonb$old$,
       $new$            ),'[]'::jsonb)) || CASE WHEN public.earlybird_standard_profile_2345_unstarted_batch(source_id,p_job_key)
                THEN '{}'::jsonb$new$)
    ) AS patches(signature,original,replacement) LOOP
        body:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(body,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_0101_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(body,patch.original,patch.replacement);
    END LOOP;
END;
$extend$;

COMMIT;
