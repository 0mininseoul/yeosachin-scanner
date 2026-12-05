BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- jsonb serialization of timestamptz follows the caller's TimeZone.
CREATE FUNCTION public.paid_basic_1920_join_receipts_match(
    public.analysis_v2_failure_receipts, public.analysis_v2_provider_cleanup_intents
) RETURNS boolean LANGUAGE sql STABLE STRICT SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(to_jsonb($1)::text,'UTF8')),'hex')
               = '6a5bfae08c5483fc65d674c7c675268d34e2ec2d882e51c20e28c9a6f1f07d72'
       AND encode(sha256(convert_to(to_jsonb($2)::text,'UTF8')),'hex')
               = '6d5ca59ffb2b20d2b07342142c7928d6f01908530882f859afe8bd766e7739ff';
$$;
REVOKE ALL ON FUNCTION public.paid_basic_1920_join_receipts_match(
    public.analysis_v2_failure_receipts, public.analysis_v2_provider_cleanup_intents
) FROM PUBLIC,anon,authenticated,service_role;

-- The existing order predicate binds the paid second, buyer, current request
-- fingerprint and .r2 lineage. Reuse its five completed profile batches.
DO $migration$
DECLARE
    change record;
    definition text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         $old$    END INTO STRICT selected FROM public.earlybird_orders o$old$,
         $new$        WHEN (p_revision,p_bundle_version)=(1,2)
             AND o.id=public.earlybird_basic_1920_following_order(p_request_id) THEN 121
    END INTO STRICT selected FROM public.earlybird_orders o$new$),
        ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
         'WHEN 53 THEN 30 END;', 'WHEN 53 THEN 30 WHEN 121 THEN 67 END;'),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$      AND o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'$old$,
         $new$      AND (o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'
           OR ((p_revision,p_bundle_version)=(1,2)
               AND o.id=public.earlybird_basic_1920_following_order(p_request_id)))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$    IF paid.paid_at < timestamp with time zone '2026-12-02 20:47:49+09' THEN$old$,
         $new$    IF paid.id=public.earlybird_basic_1920_following_order(p_request_id) THEN
        selected_count := 121;
        publication_floor := 67;
    ELSIF paid.paid_at < timestamp with time zone '2026-12-02 20:47:49+09' THEN$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$      AND r.idempotency_key IN ('earlybird:' || paid.id::text, 'earlybird:' || paid.id::text || '.r1')$old$,
         $new$      AND (r.idempotency_key IN ('earlybird:' || paid.id::text, 'earlybird:' || paid.id::text || '.r1')
           OR (selected_count=121 AND r.idempotency_key='earlybird:' || paid.id::text || '.r2'))$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         $old$AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;$old$,
         $new$AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF selected_count=121 AND (
        (job.dispatch_generation,job.attempt_count,p_task_fingerprint) IS DISTINCT FROM
            (1,1,'bd6cc43d5c5ca5e85c31a6c0b37bf494e18ecf35d9613380cd3034a5d76dee89')
        OR NOT public.paid_basic_1920_join_receipts_match(failure,cleanup)
    ) THEN RETURN 'blocked'; END IF;$new$),
        ('public.resume_saved_paid_gender_review(uuid,integer,integer,text)',
         'WHEN selected_count=53 THEN 2 ELSE 3 END)',
         'WHEN selected_count=53 THEN 2 WHEN selected_count=121 THEN 5 ELSE 3 END)')
    ) AS changes(signature,old_text,new_text) LOOP
        definition := pg_get_functiondef(change.signature::regprocedure);
        IF cardinality(string_to_array(definition,change.old_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1920_SIGNED_REVIEW_ROUTINE_DRIFT %',change.signature;
        END IF;
        EXECUTE replace(definition,change.old_text,change.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
