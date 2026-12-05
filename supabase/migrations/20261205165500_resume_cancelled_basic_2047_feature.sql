BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.paid_basic_2047_feature_replays
    ADD COLUMN pre_dispatch_cancel_sha256 text CHECK (pre_dispatch_cancel_sha256 ~ '^[a-f0-9]{64}$');

CREATE FUNCTION public.paid_basic_2047_pre_dispatch_cancel_sha256(p_request_id uuid,p_operation_key text)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='Asia/Seoul' AS $$
    SELECT encode(sha256(convert_to(to_jsonb(b)::text,'UTF8')),'hex')
    FROM public.paid_basic_2047_feature_replays p
    JOIN public.vertex_ai_budget_reservations b
      ON b.reservation_key=p.request_id::text||':'||p.recovery_operation_key||':1'
     AND (b.run_id,b.order_id,b.operation_key,b.attempt)=(p.request_id::text,p.order_id::text,p.recovery_operation_key,1)
    WHERE (p.request_id,p.recovery_operation_key)=(p_request_id,p_operation_key)
      AND b.state='cancelled' AND b.usage_unknown AND b.actual_cost_usd IS NULL
      AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x
          WHERE (x.run_id,x.operation_key)=(b.run_id,b.operation_key) AND x.reservation_key<>b.reservation_key)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
          WHERE (a.request_id,a.operation_key)=(p.request_id,p.recovery_operation_key))
      AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
          WHERE (c.request_id,c.operation_key)=(p.request_id,p.recovery_operation_key));
$$;
REVOKE ALL ON FUNCTION public.paid_basic_2047_pre_dispatch_cancel_sha256(uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;

-- Retain the zero-wire cancellation proof. The normal budget RPC may then
-- reuse the same deterministic reservation key for the one unsent candidate.
DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.list_unsent_paid_basic_2047_feature_replays(uuid,text,uuid,text,text[])',
         $old$AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
          WHERE (b.run_id,b.operation_key)=(r.request_id::text,r.recovery_operation_key))$old$,
         $new$AND CASE WHEN j.dispatch_generation>=4 THEN
          j.dispatch_generation=4 AND r.pre_dispatch_cancel_sha256 IS NOT NULL
          AND r.pre_dispatch_cancel_sha256=public.paid_basic_2047_pre_dispatch_cancel_sha256(r.request_id,r.recovery_operation_key)
          ELSE NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
              WHERE (b.run_id,b.operation_key)=(r.request_id::text,r.recovery_operation_key))
          END$new$),
        ('public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)',
         $old$AND p_attempt=1 AND r.result_hash IS NULL$old$,
         $new$AND p_attempt=1 AND r.result_hash IS NULL
           AND (j.dispatch_generation<4 OR (j.dispatch_generation=4 AND r.pre_dispatch_cancel_sha256 IS NOT NULL))$new$),
        ('public.rearm_unsent_paid_basic_2047_feature_replays(uuid)',
         $old$('delivered',2,2,'paid',2)$old$, $new$('delivered',3,3,'paid',2)$new$),
        ('public.rearm_unsent_paid_basic_2047_feature_replays(uuid)',
         'r.dispatch_generation=3','r.dispatch_generation=4'),
        ('public.rearm_unsent_paid_basic_2047_feature_replays(uuid)',
         $old$OR EXISTS (SELECT FROM public.paid_basic_2047_feature_replays p WHERE (p.request_id,p.order_id)=(p_request_id,paid.id)
            AND (p.result_hash IS NOT NULL OR p.retry_started_at IS NULL OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
                      WHERE (a.request_id,a.operation_key)=(p.request_id,p.recovery_operation_key))
                 OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b
                      WHERE (b.run_id,b.operation_key)=(p.request_id::text,p.recovery_operation_key))
                 OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
                      WHERE (c.request_id,c.operation_key)=(p.request_id,p.recovery_operation_key))))$old$,
         $new$OR (SELECT count(DISTINCT p.candidate_id) FROM public.paid_basic_2047_feature_replays p
            JOIN public.analysis_v2_ai_attempts a ON (a.request_id,a.operation_key,a.attempt)=(p.request_id,p.recovery_operation_key,1)
            JOIN public.analysis_v2_ai_result_checkpoints c ON (c.request_id,c.operation_key,c.result_hash,c.result_json)=
                (p.request_id,p.recovery_operation_key,p.result_hash,p.result_json)
            JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.order_id,b.operation_key,b.attempt)=
                (p.request_id::text,p.order_id::text,p.recovery_operation_key,1)
            WHERE (p.request_id,p.order_id)=(p_request_id,paid.id) AND p.retry_started_at IS NOT NULL
              AND (c.job_key,c.stage,c.source,c.attempt)=('track:approved-feature-recovery:2047','featureAnalysis','generated',1)
              AND a.job_key=c.job_key AND b.reservation_key=b.run_id||':'||b.operation_key||':1'
              AND (a.status,a.finish_reason,a.usage_complete,b.state,b.usage_unknown)=('success','STOP',true,'settled',false)
              AND b.actual_cost_usd IS NOT NULL AND p.pre_dispatch_cancel_sha256 IS NULL)<>3
       OR (SELECT count(*) FROM public.paid_basic_2047_feature_replays p
            WHERE (p.request_id,p.order_id)=(p_request_id,paid.id)
              AND p.result_hash IS NULL AND p.retry_started_at IS NOT NULL AND p.pre_dispatch_cancel_sha256 IS NULL
              AND public.paid_basic_2047_pre_dispatch_cancel_sha256(p.request_id,p.recovery_operation_key) IS NOT NULL)<>1$new$),
        ('public.rearm_unsent_paid_basic_2047_feature_replays(uuid)',
         $old$SET retry_started_at=statement_timestamp()
    WHERE (request_id,order_id)=(p_request_id,paid.id) AND retry_started_at IS NOT NULL;$old$,
         $new$SET retry_started_at=statement_timestamp(),
        pre_dispatch_cancel_sha256=public.paid_basic_2047_pre_dispatch_cancel_sha256(request_id,recovery_operation_key)
    WHERE (request_id,order_id)=(p_request_id,paid.id) AND retry_started_at IS NOT NULL
      AND pre_dispatch_cancel_sha256 IS NULL;$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF length(definition)-length(replace(definition,patch.before_text,''))<>length(patch.before_text) THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_CANCELLED_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
