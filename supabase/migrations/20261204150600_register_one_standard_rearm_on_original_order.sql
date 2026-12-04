BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- An in-place request has no narrative replay or second preflight. Keep the
-- existing narrative rearm foreign key and use the original paid order here.
CREATE TABLE public.earlybird_standard_0956_profile_rearms (
    LIKE public.earlybird_standard_profile_rearms INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
    PRIMARY KEY (order_id),
    UNIQUE (request_id),
    FOREIGN KEY (order_id) REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    FOREIGN KEY (request_id) REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    CHECK (rearm_no=1)
);
ALTER TABLE public.earlybird_standard_0956_profile_rearms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_standard_0956_profile_rearms FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_standard_0956_profile_rearms FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
    patch record;
    body text;
    definitions jsonb := '{}'::jsonb;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('public.enqueue_earlybird_standard_0956_rearm(uuid,text)',
       $old$    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id=p_order) THEN RETURN false; END IF;$old$,
       $new$    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id=p_order)
        OR EXISTS (SELECT FROM public.earlybird_standard_0956_profile_rearms h WHERE h.order_id=p_order)
    THEN RETURN false; END IF;$new$),
      ('public.enqueue_earlybird_standard_0956_rearm(uuid,text)',
       $old$    INSERT INTO public.earlybird_standard_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at)$old$,
       $new$    INSERT INTO public.earlybird_standard_0956_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at)$new$),
      ('public.earlybird_standard_0956_resumed_at(uuid)',
       $old$    FROM public.earlybird_standard_profile_rearms h$old$,
       $new$    FROM public.earlybird_standard_0956_profile_rearms h$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$    scope public.earlybird_standard_profile_rearms;$old$,
       $new$    scope public.earlybird_standard_profile_rearms;
    original_request_rearm boolean;$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$    SELECT * INTO STRICT scope FROM public.earlybird_standard_profile_rearms h
    WHERE h.order_id = p_order_id AND h.resumed_at IS NULL FOR UPDATE NOWAIT;$old$,
       $new$    SELECT h.order_id,h.request_id,h.failure,h.cleanup,h.task_fingerprint,h.queued_at,h.resumed_at,h.rearm_no
      INTO scope.order_id,scope.request_id,scope.failure,scope.cleanup,scope.task_fingerprint,scope.queued_at,scope.resumed_at,scope.rearm_no
      FROM public.earlybird_standard_0956_profile_rearms h
      WHERE h.order_id = p_order_id AND h.resumed_at IS NULL FOR UPDATE NOWAIT;
    original_request_rearm := FOUND;
    IF NOT original_request_rearm THEN
        SELECT * INTO STRICT scope FROM public.earlybird_standard_profile_rearms h
        WHERE h.order_id = p_order_id AND h.resumed_at IS NULL FOR UPDATE NOWAIT;
    END IF;$new$),
      ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
       $old$    UPDATE public.earlybird_standard_profile_rearms SET resumed_at = now_at
    WHERE order_id = p_order_id AND rearm_no = scope.rearm_no;$old$,
       $new$    IF original_request_rearm THEN
        UPDATE public.earlybird_standard_0956_profile_rearms SET resumed_at = now_at WHERE order_id = p_order_id;
    ELSE
        UPDATE public.earlybird_standard_profile_rearms SET resumed_at = now_at
        WHERE order_id = p_order_id AND rearm_no = scope.rearm_no;
    END IF;$new$),
      ('public.claim_paid_analysis_capacity_v1(uuid)',
       $old$    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h
        WHERE h.order_id = p_order_id AND h.resumed_at IS NULL) THEN$old$,
       $new$    IF EXISTS (SELECT FROM public.earlybird_standard_0956_profile_rearms h
        WHERE h.order_id = p_order_id AND h.resumed_at IS NULL)
       OR EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h
        WHERE h.order_id = p_order_id AND h.resumed_at IS NULL) THEN$new$),
      ('public.analysis_v2_recovery_retention_until(uuid)',
       $old$        public.analysis_v2_paid_failure_retention_until(p_request_id),$old$,
       $new$        public.analysis_v2_paid_failure_retention_until(p_request_id),
        (SELECT (h.failure).created_at + interval '168 hours'
         FROM public.earlybird_standard_0956_profile_rearms h JOIN public.earlybird_orders o ON o.id = h.order_id
         WHERE h.request_id = p_request_id AND h.resumed_at IS NULL AND o.status = 'paid'
           AND (h.failure).created_at + interval '168 hours' > statement_timestamp()),$new$)
    ) AS changes(signature,original,replacement) LOOP
        body := coalesce(definitions->>patch.signature,pg_get_functiondef(patch.signature::regprocedure));
        IF cardinality(string_to_array(body,patch.original))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_0956_REGISTRATION_ROUTINE_DRIFT %',patch.signature; END IF;
        definitions := jsonb_set(definitions,ARRAY[patch.signature],to_jsonb(replace(body,patch.original,patch.replacement)));
    END LOOP;
    FOR body IN SELECT value FROM jsonb_each_text(definitions) LOOP EXECUTE body; END LOOP;
END;
$patch$;

COMMIT;
