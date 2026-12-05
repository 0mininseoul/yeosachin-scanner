BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- The four existing fingerprints were bound by the KST operator session.
-- Serialize original timestamp values identically on subsequent API calls.
ALTER FUNCTION public.bind_paid_basic_2047_feature_replays(uuid,jsonb)
    SET TimeZone = 'Asia/Seoul';
ALTER FUNCTION public.assert_paid_basic_2047_feature_replay_reservation(uuid,text,int,text,uuid,text)
    SET TimeZone = 'Asia/Seoul';

-- Both earlier deliveries were blocked before any reservation. The existing
-- ledger and result exclusion checks must still pass before generation three.
DO $migration$
DECLARE
    patch record;
    definition text := pg_catalog.pg_get_functiondef('public.rearm_unsent_paid_basic_2047_feature_replays(uuid)'::regprocedure);
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ($old$('delivered',1,1,'paid',2)$old$, $new$('delivered',2,2,'paid',2)$new$),
        ('p.retry_started_at IS NOT NULL OR EXISTS', 'p.retry_started_at IS NULL OR EXISTS'),
        ('AND retry_started_at IS NULL;', 'AND retry_started_at IS NOT NULL;'),
        ('r.dispatch_generation=2', 'r.dispatch_generation=3')
    ) AS patches(before_text,after_text) LOOP
        IF length(definition)-length(replace(definition,patch.before_text,''))<>length(patch.before_text) THEN
            RAISE EXCEPTION 'PAID_BASIC_2047_TIMEZONE_REARM_ROUTINE_DRIFT';
        END IF;
        definition := replace(definition,patch.before_text,patch.after_text);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

COMMIT;
