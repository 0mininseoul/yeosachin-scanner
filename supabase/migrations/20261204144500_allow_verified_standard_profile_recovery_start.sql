BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

DO $migration$
DECLARE
    v_definition TEXT;
    v_anchor TEXT;
    v_legacy_guard TEXT := $old$        IF (
                v_recovery.order_id IS NULL
                AND NOT v_first15_rearm_ready
            )
           OR (
                v_recovery_preflight.id IS NULL
                AND NOT v_first15_rearm_ready
            )$old$;
BEGIN
    v_definition := pg_get_functiondef(
        'public.earlybird_standard_narrative_rebound_ready(uuid,uuid,uuid)'::REGPROCEDURE
    );
    v_anchor := 'AND f.capacity_acquired_at IS NOT NULL AND f.capacity_queued_at = replay.queued_at';
    IF cardinality(string_to_array(v_definition, v_anchor)) <> 2 THEN
        RAISE EXCEPTION 'EARLYBIRD_STANDARD_PROFILE_REBOUND_ANCHOR_MISMATCH';
    END IF;
    EXECUTE replace(v_definition, v_anchor, $new$AND f.capacity_acquired_at IS NOT NULL
          AND CASE
              WHEN replay.replay_kind = 'profile_schema_0109' THEN (
                  replay.source_request_id = replay.predecessor_request_id
                  AND f.operator_admitted_at = replay.queued_at
                  AND f.capacity_queued_at IN (replay.queued_at, o.paid_at)
                  AND f.capacity_acquired_at >= replay.queued_at
              )
              ELSE f.capacity_queued_at = replay.queued_at
          END$new$);

    v_definition := pg_get_functiondef(
        'public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)'::REGPROCEDURE
    );
    v_anchor := '    v_first15_rearm_ready BOOLEAN := FALSE;';
    IF cardinality(string_to_array(v_definition, v_anchor)) <> 2
       OR cardinality(string_to_array(v_definition, v_legacy_guard)) <> 2
       OR cardinality(string_to_array(v_definition, $old$                NOT v_first15_rearm_ready
                AND v_preflight.id IS DISTINCT FROM v_recovery.recovery_preflight_id$old$)) <> 2
       OR cardinality(string_to_array(v_definition,
            'IF v_request_generation >= c_max_request_generations AND NOT (')) <> 2 THEN
        RAISE EXCEPTION 'EARLYBIRD_STANDARD_PROFILE_CREATOR_ANCHOR_MISMATCH';
    END IF;

    v_definition := replace(v_definition, v_anchor, v_anchor || chr(10)
        || '    v_standard_profile_0109_rebound_ready BOOLEAN := FALSE;');
    v_definition := replace(v_definition, v_legacy_guard, $new$        IF EXISTS (
            SELECT FROM public.earlybird_standard_narrative_replays AS replay
            WHERE replay.order_id = v_order.id
              AND replay.predecessor_request_id = v_conflicting_request.id
              AND replay.source_request_id = v_conflicting_request.id
              AND replay.replay_kind = 'profile_schema_0109'
        ) THEN
            v_standard_profile_0109_rebound_ready :=
                public.earlybird_standard_narrative_rebound_ready(
                    v_order.id, v_conflicting_request.id, v_preflight.id
                );
        END IF;

        IF (
                v_recovery.order_id IS NULL
                AND NOT v_first15_rearm_ready
                AND NOT v_standard_profile_0109_rebound_ready
            )
           OR (
                v_recovery_preflight.id IS NULL
                AND NOT v_first15_rearm_ready
                AND NOT v_standard_profile_0109_rebound_ready
            )$new$);
    v_definition := replace(v_definition, $old$                NOT v_first15_rearm_ready
                AND v_preflight.id IS DISTINCT FROM v_recovery.recovery_preflight_id$old$, $new$                NOT v_first15_rearm_ready
                AND NOT v_standard_profile_0109_rebound_ready
                AND v_preflight.id IS DISTINCT FROM v_recovery.recovery_preflight_id$new$);
    v_definition := replace(v_definition,
        'IF v_request_generation >= c_max_request_generations AND NOT (',
        'IF (v_standard_profile_0109_rebound_ready AND v_request_generation <> 1)'
        || chr(10) || '           OR v_request_generation >= c_max_request_generations AND NOT (');
    EXECUTE v_definition;
END;
$migration$;

COMMIT;
