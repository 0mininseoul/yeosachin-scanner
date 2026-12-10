BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- The report reader must emit the scoped approval before the generic policy branch.
DO $summary$
DECLARE
    definition text := pg_get_functiondef('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)'::regprocedure);
    approval constant text := $clause$            WHEN p_summary.relationship_coverage_policy='allow_missing_10_v1'
               AND (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected,p_summary.detected_mutuals)=('basic',145,145,81)
               AND public.paid_basic_1719_shortfall_counts(p_summary.request_id,p_summary.followers_declared,p_summary.followers_collected)
               AND public.paid_basic_1719_correction_active(p_summary.request_id)
            THEN '{"coverageWaiver":"approved_follower_shortfall"}'::jsonb$clause$;
    generic constant text := $clause$                 WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb$clause$;
BEGIN
    IF cardinality(string_to_array(definition,approval)) <> 2
       OR cardinality(string_to_array(definition,generic)) <> 2 THEN
        RAISE EXCEPTION 'PAID_BASIC_1719_SUMMARY_SERIALIZER_DRIFT';
    END IF;
    definition := replace(definition,approval||' ELSE','            ELSE');
    IF strpos(definition,approval) <> 0 THEN RAISE EXCEPTION 'PAID_BASIC_1719_SUMMARY_APPROVAL_DRIFT'; END IF;
    EXECUTE replace(definition,generic,approval||chr(10)||generic);
END;
$summary$;

-- The retired completion remains in the correction receipt. Keep its sequence
-- occupied by a nonterminal correction so existing progress cursors stay valid.
DO $progress$
DECLARE
    corrected_request uuid;
    retired jsonb;
    prior_seq bigint;
BEGIN
    SELECT o.result_request_id INTO corrected_request
    FROM public.earlybird_orders o
    WHERE o.paid_at='2026-12-10 17:19:36.244575+09'
      AND encode(sha256(convert_to(o.id::text,'UTF8')),'hex')='3d4754957bdb1da2bfeba7379a0d57a80330e9f728281ae258428f23efdfcc1a';
    IF NOT FOUND THEN RETURN; END IF;

    SELECT m.payload->'retiredCompletionEvent' INTO STRICT retired
    FROM public.maintenance_jobs m
    WHERE (m.kind,m.state,m.target_key_hash)=('rearm','succeeded',
        encode(sha256(convert_to('paid-basic-1719-correction:v1'||chr(10)||corrected_request::text,'UTF8')),'hex'))
      AND public.paid_basic_1719_correction_active(corrected_request)
      AND m.payload ? 'retiredCompletionEvent';

    prior_seq := (retired->>'seq')::bigint;
    IF (prior_seq,retired->>'event_code',retired->>'event_state') IS DISTINCT FROM
          (5::bigint,'ANALYSIS_COMPLETED','confirmed')
       OR NOT public.analysis_result_publication_authorized(corrected_request)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries s
          WHERE s.request_id=corrected_request AND s.detected_mutuals=81
            AND public.analysis_v2_result_summary_json(s)#>>'{followers,coverageWaiver}'='approved_follower_shortfall')
       OR NOT EXISTS (SELECT FROM public.analysis_progress_events e
          WHERE (e.request_id,e.seq,e.event_code)=(corrected_request,prior_seq+1,'ANALYSIS_COMPLETED')) THEN
        RAISE EXCEPTION 'PAID_BASIC_1719_PROGRESS_HISTORY_DRIFT';
    END IF;

    INSERT INTO public.analysis_progress_events (
        request_id,seq,event_key,revision,snapshot_fingerprint,occurred_at,event_state,event_code,copy_code,aggregate_count
    ) VALUES (
        corrected_request,prior_seq,
        encode(sha256(convert_to('paid-basic-1719-retired-event:v1'||chr(10)||(retired->>'event_key'),'UTF8')),'hex'),
        (retired->>'revision')::bigint,retired->>'snapshot_fingerprint',(retired->>'occurred_at')::timestamptz,
        'corrected','FINDING_CORRECTED','RESULT_FINALIZING',NULL
    );
END;
$progress$;

COMMIT;
