BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

DO $migration$
DECLARE
    routine constant regprocedure := 'public.paid_basic_204532_saved_private_v1(uuid,text,text)';
    definition text := pg_get_functiondef(routine);
    previous constant text := $old$          JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash)=(t.request_id,p_job,t.input_hash)$old$;
    replacement constant text := $new$          JOIN public.analysis_v2_dag_batch_topology original
            ON (original.request_id,original.topology_kind,original.batch,original.item_count,original.input_hash)
              =((SELECT source_request_id FROM scope),t.topology_kind,t.batch,t.item_count,t.input_hash)$new$;
BEGIN
    IF cardinality(string_to_array(definition,previous))<>2 THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_PRIVATE_TOPOLOGY_DRIFT';
    END IF;
    EXECUTE replace(definition,previous,replacement);
END;
$migration$;

COMMIT;
