BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

-- The terminal preflight scrub keeps the opaque target HMAC. Verify the
-- native pseudonym and the cleared profile fields for this one recovery.
DO $migration$
DECLARE
    definition text := pg_get_functiondef('public.earlybird_basic_2306_coregent_source_proven(uuid,uuid)'::regprocedure);
    original constant text := $old$AND p.pii_scrubbed_at IS NOT NULL AND p.target_input_hash IS NULL$old$;
    corrected constant text := $new$AND p.pii_scrubbed_at IS NOT NULL
          AND p.target_instagram_id='retained.'||substr(replace(p.id::text,'-',''),1,20)
          AND p.target_full_name IS NULL AND p.target_bio IS NULL AND p.target_profile_image_url IS NULL
          AND p.excluded_instagram_id IS NULL$new$;
BEGIN
    IF cardinality(string_to_array(definition,original))<>2 THEN
        RAISE EXCEPTION 'PAID_BASIC_2306_SCRUB_PROOF_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition,original,corrected);
END;
$migration$;

COMMIT;
