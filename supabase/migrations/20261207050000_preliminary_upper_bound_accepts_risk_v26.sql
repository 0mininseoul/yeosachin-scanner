-- risk-policy v2.6 doubled the reverse like to ten points. The preliminary
-- checkpoint already fences the exact per-policy upper bound
-- (pre + 10 for v2.6, pre + 5 for v2.4/v2.5), but the table CHECK still capped
-- possible_upper_bound at pre_score + 5, so every v2.6 candidate-screening
-- checkpoint with an uncollected reverse like failed. Widen the table bound to
-- the largest live weight and keep the checkpoint as the exact fence.
-- The table holds only in-flight rows (purged at completion), so the new
-- constraint is validated in the same transaction.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    v_expression TEXT;
    v_expected CONSTANT TEXT :=
        '(((possible_upper_bound >= pre_score) AND (possible_upper_bound <= (pre_score + (5)::numeric))) AND (possible_upper_bound <= (100)::numeric))';
BEGIN
    SELECT pg_catalog.pg_get_expr(constraint_row.conbin, constraint_row.conrelid)
    INTO v_expression
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid =
            'public.analysis_v2_preliminary_score_rows'::pg_catalog.regclass
      AND constraint_row.conname =
            'analysis_v2_preliminary_score_rows_possible_upper_bound_check'
      AND constraint_row.contype = 'c';

    IF v_expression IS DISTINCT FROM v_expected THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PRELIMINARY_V26_BOUND_SCHEMA_DRIFT',
            ERRCODE = 'P0001';
    END IF;

    ALTER TABLE public.analysis_v2_preliminary_score_rows
        DROP CONSTRAINT analysis_v2_preliminary_score_rows_possible_upper_bound_check;
    ALTER TABLE public.analysis_v2_preliminary_score_rows
        ADD CONSTRAINT analysis_v2_preliminary_score_rows_possible_upper_bound_check
        CHECK (
            possible_upper_bound BETWEEN pre_score AND pre_score + 10
            AND possible_upper_bound <= 100
        );
END;
$migration$;

COMMIT;
