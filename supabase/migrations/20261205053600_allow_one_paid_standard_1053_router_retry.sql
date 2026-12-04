BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- Generation 3 failed at the application router before the CoderX reservation.
-- Reuse the same operation key, charge cap and retained following checkpoint.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_standard_1053_coderx_ready(uuid)',
         $old$          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(3,'paid',2)$old$,
         $new$          AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
          AND (j.dispatch_generation=3 OR j.dispatch_generation=4 AND EXISTS (
               SELECT FROM public.maintenance_jobs retry
               WHERE (retry.kind,retry.state,retry.target_key_hash)=('rearm','succeeded',
                   encode(sha256(convert_to('standard_1053_coderx_router_retry:'||r.id::text,'UTF8')),'hex'))
                 AND retry.payload->>'archive_operation'='standard_1053_coderx_router_retry'
                 AND retry.payload->>'old_generation'='3'
                 AND retry.payload->>'old_failure_code'='SCRAPING_CONFIG_ERROR'
                 AND retry.payload->>'old_task_sha256'='83bdb85d5100beda9d77c10ab6e054f2872bd707adf132ad1088ff2aebea83dc'
                 AND retry.payload->>'original_marker_sha256'=m.content_hash
                 AND retry.content_hash=encode(sha256(convert_to(retry.payload::text,'UTF8')),'hex')
          ))$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$                 AND (j.status,j.claim_workload_role,j.claim_contract_version,j.dispatch_generation)
                     =('processing','paid',2,3) AND j.lease_expires_at>clock_timestamp()
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_1053_CODERX_RESERVATION_FORBIDDEN'; END IF;$old$,
         $new$                 AND (j.status,j.claim_workload_role,j.claim_contract_version)=('processing','paid',2)
                 AND j.dispatch_generation IN (3,4) AND j.lease_expires_at>clock_timestamp()
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_1053_CODERX_RESERVATION_FORBIDDEN'; END IF;$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_STANDARD_1053_ROUTER_RETRY_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
