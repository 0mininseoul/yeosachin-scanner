BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- This reconciled NoLogin run's authenticated dataset contained 172 unique
-- follower rows and one summary. Its total cannot meet 192/193. Bind that
-- proof to the exact run; it contributes no rows to the recovered result.
DO $migration$
DECLARE
    definition text := pg_get_functiondef(
        'public.earlybird_exhausted_basic_follower_pair_ready(uuid)'::regprocedure
    );
    previous constant text := $old$AND old.terminalized_at IS NOT NULL AND old.usage_reconciled_at IS NOT NULL)=3$old$;
    updated constant text := $new$AND old.terminalized_at IS NOT NULL AND old.usage_reconciled_at IS NOT NULL
                AND (old.actor_id <> 'nologin/instagram-followers-scraper'
                    OR encode(sha256(convert_to(old.run_id,'UTF8')),'hex')
                      = '258938d684df2003b9efdfdbbd44ceae6908091eb6e8d3d38cd892538da51407'))=3$new$;
BEGIN
    IF cardinality(string_to_array(definition, previous)) <> 2 THEN
        RAISE EXCEPTION 'PAID_EXHAUSTED_FOLLOWER_SUPPLEMENT_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, previous, updated);
END;
$migration$;

COMMIT;
