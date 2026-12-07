BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- The following-completion recovery (#856) reruns a failed Basic paid order whose
-- following list stayed short after the primary and official Actors: it adopts the
-- settled receipts and runs Coregent once on the order's secondary slot. It was
-- written for orders paid on 2026-12-02 and failed before 2026-12-03 01:51:31 KST,
-- because later orders were expected to reach Coregent on the ordinary path.
-- The ordinary path skipped Coregent for every order-pinned slot, and every paid
-- order is pinned, so later orders failed the same way. Lift the two date limits
-- for following completion only. The receipt check still requires the exact four
-- settled runs (no Coregent run on the source), and only operators can enqueue.
-- Before enqueueing, confirm both following datasets are a unique-row count shortfall.
-- A duplicate-ratio or schema failure is not a typed shortfall: the rerun would stop
-- again before Coregent (adopted runs only, no new charge) and return to review.
DO $migration$
DECLARE
    signature constant text := 'public.earlybird_relationship_evidence_recovery_ready(uuid,uuid)';
    definition text := pg_catalog.pg_get_functiondef(signature::regprocedure);
    entry record;
BEGIN
    FOR entry IN SELECT * FROM (VALUES
        ($old$            AND paid.paid_at < timestamptz '2026-12-03 00:00:00+09'$old$,
         $new$            AND (scope.following_completion OR paid.paid_at < timestamptz '2026-12-03 00:00:00+09')$new$),
        ($old$          AND (scope.follower_completion OR failure.created_at < timestamptz '2026-12-03 01:51:31+09')$old$,
         $new$          AND (scope.follower_completion OR scope.following_completion
               OR failure.created_at < timestamptz '2026-12-03 01:51:31+09')$new$)
    ) AS changes(before_text, after_text) LOOP
        IF pg_catalog.cardinality(pg_catalog.string_to_array(definition, entry.before_text)) <> 2
           OR pg_catalog.strpos(definition, entry.after_text) > 0 THEN
            RAISE EXCEPTION 'PAID_FOLLOWING_COMPLETION_RECOVERY_ROUTINE_DRIFT';
        END IF;
        definition := pg_catalog.replace(definition, entry.before_text, entry.after_text);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

COMMIT;
