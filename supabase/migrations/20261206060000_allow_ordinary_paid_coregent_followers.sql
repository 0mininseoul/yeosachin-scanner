BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Ordinary paid follower collection runs the primary Actor, then the official
-- Apify Actor, then Coregent. Coregent follower reservations were limited to
-- named recovery orders; this admits the ordinary original paid request only.
-- Recovery-cohort guards later in the reservation still apply unchanged.
CREATE FUNCTION public.analysis_v2_ordinary_paid_coregent_followers_allowed(
    p_request uuid, p_job text, p_claim uuid, p_provider text, p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT p_job = 'track:relationships:collect'
       AND p_provider = 'apify'
       AND p_usd > 0 AND p_usd <= 1.60
       AND EXISTS (
           SELECT FROM public.analysis_requests request
           JOIN public.earlybird_fulfillments f ON f.request_id = request.id
           JOIN public.earlybird_orders paid ON paid.id = f.order_id AND paid.user_id = request.user_id
           JOIN public.analysis_pipeline_jobs job
               ON (job.request_id, job.job_key, job.lease_token) = (request.id, p_job, p_claim)
           WHERE request.id = p_request
             AND request.pipeline_version = 'v2'
             AND request.status = 'processing'
             AND request.plan_access_mode_snapshot = 'production'
             AND request.idempotency_key = 'earlybird:' || paid.id::text
             AND paid.status = 'analysis_in_progress'
             AND f.status = 'analysis_in_progress'
             AND job.status = 'processing'
             AND job.lease_expires_at > pg_catalog.clock_timestamp()
       );
$$;
REVOKE ALL ON FUNCTION public.analysis_v2_ordinary_paid_coregent_followers_allowed(uuid,text,uuid,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    signature constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    before_text constant text := $old$        IF NOT v_coregent_follower_allowed
        THEN RAISE EXCEPTION 'PAID_COREGENT_FOLLOWERS_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;$old$;
    after_text constant text := $new$        IF NOT v_coregent_follower_allowed
           AND NOT public.analysis_v2_ordinary_paid_coregent_followers_allowed(
               p_request_id,p_job_key,p_claim_token,p_logical_provider,p_max_charge_usd)
        THEN RAISE EXCEPTION 'PAID_COREGENT_FOLLOWERS_RECOVERY_NEW_CALL_FORBIDDEN'; END IF;$new$;
    definition text := pg_catalog.pg_get_functiondef(signature::regprocedure);
BEGIN
    IF pg_catalog.cardinality(pg_catalog.string_to_array(definition, before_text)) <> 2
       OR pg_catalog.strpos(definition, 'analysis_v2_ordinary_paid_coregent_followers_allowed') > 0 THEN
        RAISE EXCEPTION 'ORDINARY_PAID_COREGENT_FOLLOWERS_ROUTINE_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(definition, before_text, after_text);
END;
$migration$;

COMMIT;
