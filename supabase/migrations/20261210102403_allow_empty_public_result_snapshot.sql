-- When collection proves there are no public candidates to screen, the DAG
-- correctly skips profile AI. In that case the feature manifest never exists.
-- Keep the normal snapshot (including private names) and finalizer validation.
DO $migration$
DECLARE
    definition text := pg_get_functiondef('public.load_analysis_v2_result_stage_snapshot(uuid)'::regprocedure);
    old_guard constant text := $old$    ) OR NOT EXISTS (
        SELECT 1 FROM public.analysis_v2_candidate_feature_manifests AS manifest
        WHERE manifest.request_id = p_request_id
    ) THEN$old$;
    new_guard constant text := $new$    ) OR (
        NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_candidate_feature_manifests AS manifest
            WHERE manifest.request_id = p_request_id
        )
        AND NOT (
            EXISTS (
                SELECT 1
                FROM public.analysis_v2_relationship_manifests AS relationship
                JOIN public.analysis_v2_dag_stage_manifests AS stage
                  ON stage.request_id = relationship.request_id
                 AND stage.stage_kind = 'relationships'
                 AND stage.result_hash = relationship.result_hash
                 AND stage.detailed_selected_public_count = 0
                WHERE relationship.request_id = p_request_id
                  AND relationship.job_key = 'track:relationships:collect'
                  AND relationship.detailed_public_count = 0
            )
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_v2_dag_batch_topology AS topology
                WHERE topology.request_id = p_request_id
                  AND topology.topology_kind = 'profile'
            )
        )
    ) THEN$new$;
BEGIN
    IF length(definition) - length(replace(definition, old_guard, '')) <> length(old_guard) THEN
        RAISE EXCEPTION 'Unexpected analysis result stage snapshot guard';
    END IF;
    EXECUTE replace(definition, old_guard, new_guard);
END;
$migration$;
