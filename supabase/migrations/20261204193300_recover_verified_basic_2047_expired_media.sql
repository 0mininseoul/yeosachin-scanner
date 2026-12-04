BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.paid_basic_profile_2047_recoveries
    ADD COLUMN continued_at timestamptz,
    ADD CONSTRAINT paid_basic_2047_continuation_after_enrollment
        CHECK (continued_at IS NULL OR continued_at>enrolled_at);

-- The original enrollment is append-only evidence. An operator may extend only
-- this one request after rechecking its charged results, retained archive and
-- definitive 404s. Preserve original and newly charged operation keys together.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.load_paid_basic_profile_2047_recovery(uuid,text,uuid,text)',
         $old$            AND j.status='processing' AND j.dispatch_generation>=2 AND j.claim_workload_role='paid'$old$,
         $new$            AND j.status='processing' AND j.dispatch_generation>=CASE WHEN enrolled.continued_at IS NULL THEN 2 ELSE 3 END
            AND j.claim_workload_role='paid'$new$),
        ('public.load_paid_basic_profile_2047_recovery(uuid,text,uuid,text)',
         $old$    expected_triage:=(ARRAY[8,20,0])[batch_index+1];
    expected_feature:=(ARRAY[7,10,0])[batch_index+1];
    expected_resolver:=(ARRAY[3,0,0])[batch_index+1];
    IF proof->>'batch' IS DISTINCT FROM batch_index::text
       OR jsonb_array_length(proof->'revisions') IS DISTINCT FROM (ARRAY[13,29,0])[batch_index+1]
       OR jsonb_array_length(proof->'virginCandidates') IS DISTINCT FROM (ARRAY[22,9,28])[batch_index+1]$old$,
         $new$    IF enrolled.continued_at IS NULL THEN
        expected_triage:=(ARRAY[8,20,0])[batch_index+1];
        expected_feature:=(ARRAY[7,10,0])[batch_index+1];
        expected_resolver:=(ARRAY[3,0,0])[batch_index+1];
        IF jsonb_array_length(proof->'revisions') IS DISTINCT FROM (ARRAY[13,29,0])[batch_index+1]
           OR jsonb_array_length(proof->'virginCandidates') IS DISTINCT FROM (ARRAY[22,9,28])[batch_index+1]
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_PROFILE_HISTORY_DRIFT'; END IF;
    ELSE
        expected_triage:=(ARRAY[12,20,11])[batch_index+1];
        expected_feature:=(ARRAY[11,10,4])[batch_index+1];
        expected_resolver:=(ARRAY[3,0,4])[batch_index+1];
        IF jsonb_array_length(proof->'revisions') IS DISTINCT FROM (ARRAY[18,29,16])[batch_index+1]
           OR jsonb_array_length(proof->'virginCandidates') IS DISTINCT FROM (ARRAY[18,9,13])[batch_index+1]
           OR jsonb_array_length(proof->'unavailableCandidates') IS DISTINCT FROM (ARRAY[0,0,4])[batch_index+1]
           OR jsonb_array_length(proof->'legacyBundleRepairs') IS DISTINCT FROM (ARRAY[2,3,0])[batch_index+1]
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_PROFILE_HISTORY_DRIFT'; END IF;
    END IF;
    IF proof->>'batch' IS DISTINCT FROM batch_index::text$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_CONTINUATION_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
