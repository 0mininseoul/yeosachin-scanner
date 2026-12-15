BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- One relationship coverage policy for every new paid request. The insert path of the trigger
-- function pin_original_paid_relationship_coverage_policy() pins 'allow_missing_10_v1' on a new
-- paid analysis request; this migration makes it pin 'allow_missing_10_or_5pct_v1' instead (a side
-- may miss the larger of min(10% rounded down, 10) and 5% rounded down). Only that one assignment
-- changes. The two 'allow_missing_10_v1' comparisons in the UPDATE branch (the named Basic recovery
-- and the backfill of old NULL-policy requests that are not yet published) stay: requests created
-- before this change keep the policy they hold.
-- The function is patched from its live definition by exact text: the md5 of pg_get_functiondef is
-- pinned, the assignment must match exactly once and the old policy literal exactly three times;
-- any difference raises PAID_COVERAGE_POLICY_DRIFT before anything is executed. The patched text
-- is EXECUTEd as CREATE OR REPLACE FUNCTION, which keeps the owner, grants and the trigger binding.
-- Already-unified guard: if the live definition already holds 'allow_missing_10_or_5pct_v1',
-- re-running raises PAID_COVERAGE_POLICY_ALREADY_UNIFIED and changes nothing.
DO $unify_coverage$
DECLARE
    v_oid oid;
    v_definition text;
    v_new_definition text;
    v_matches integer;
    v_policy_matches integer;
    v_old_assignment constant text := $old_assign$NEW.relationship_coverage_policy := 'allow_missing_10_v1';$old_assign$;
    v_new_assignment constant text := $new_assign$NEW.relationship_coverage_policy := 'allow_missing_10_or_5pct_v1';$new_assign$;
    v_old_policy constant text := $old_policy$'allow_missing_10_v1'$old_policy$;
BEGIN
    v_oid := to_regprocedure('public.pin_original_paid_relationship_coverage_policy()');
    IF v_oid IS NULL THEN
        RAISE EXCEPTION 'PAID_COVERAGE_POLICY_DRIFT';
    END IF;
    v_definition := pg_get_functiondef(v_oid);

    IF position('allow_missing_10_or_5pct_v1' IN v_definition) > 0 THEN
        RAISE EXCEPTION 'PAID_COVERAGE_POLICY_ALREADY_UNIFIED';
    END IF;

    IF md5(v_definition) IS DISTINCT FROM '7bf6c45b185cd91f65e7a0580e7c18db' THEN
        RAISE EXCEPTION 'PAID_COVERAGE_POLICY_DRIFT';
    END IF;

    v_matches := (length(v_definition) - length(replace(v_definition, v_old_assignment, '')))
                 / length(v_old_assignment);
    v_policy_matches := (length(v_definition) - length(replace(v_definition, v_old_policy, '')))
                        / length(v_old_policy);
    IF v_matches IS DISTINCT FROM 1 OR v_policy_matches IS DISTINCT FROM 3 THEN
        RAISE EXCEPTION 'PAID_COVERAGE_POLICY_DRIFT';
    END IF;

    v_new_definition := replace(v_definition, v_old_assignment, v_new_assignment);
    IF v_new_definition = v_definition THEN
        RAISE EXCEPTION 'PAID_COVERAGE_POLICY_DRIFT';
    END IF;

    EXECUTE v_new_definition;
END;
$unify_coverage$;

COMMIT;
