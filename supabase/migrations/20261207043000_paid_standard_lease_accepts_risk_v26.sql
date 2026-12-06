-- risk-policy-v2.6 (20261207000000) widened the scheduler Gemini lease gate in
-- public.acquire_analysis_v2_scheduler_gemini_lease_v1, but the expanded128
-- paid route acquires through paid_standard_capacity.acquire_scheduled, which
-- keeps its own copy of the same snapshot allowlist. Every v2.6 paid request on
-- that route is refused with ANALYSIS_V2_SCHEDULER_OPERATION_POLICY_MISMATCH
-- before any Gemini call. Add exactly the two v2.6 snapshots the public gate
-- already accepts. Nothing else in the function changes.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    v_fn CONSTANT regprocedure :=
        'paid_standard_capacity.acquire_scheduled(uuid,text,text,text,integer,uuid,integer)'::regprocedure;
    v_anchor CONSTANT text :=
        $a$v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1')$a$;
    v_added CONSTANT text :=
        $a$
            OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.6', 'aiStage', 'ai-stage-policy-v2.11', 'scheduler', 'ai-scheduler-v1')
            OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.6', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1')$a$;
    v_def text;
    v_acl aclitem[];
    v_owner oid;
    v_occurrences integer;
BEGIN
    SELECT p.proacl, p.proowner INTO v_acl, v_owner FROM pg_catalog.pg_proc p WHERE p.oid = v_fn;
    v_def := pg_catalog.pg_get_functiondef(v_fn);
    IF pg_catalog.strpos(v_def, 'risk-policy-v2.6') > 0 THEN
        RAISE EXCEPTION 'PAID_STANDARD_LEASE_RISK_V26_ALREADY_PATCHED';
    END IF;
    v_occurrences := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, v_anchor, '')))
        / pg_catalog.length(v_anchor);
    IF v_occurrences <> 1 THEN
        RAISE EXCEPTION 'PAID_STANDARD_LEASE_RISK_V26_ANCHOR_MISMATCH: %', v_occurrences;
    END IF;
    EXECUTE pg_catalog.replace(v_def, v_anchor, v_anchor || v_added);
    IF (SELECT p.proacl FROM pg_catalog.pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM v_acl
       OR (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM v_owner THEN
        RAISE EXCEPTION 'PAID_STANDARD_LEASE_RISK_V26_PRIVILEGE_DRIFT';
    END IF;
END
$migration$;

COMMIT;
