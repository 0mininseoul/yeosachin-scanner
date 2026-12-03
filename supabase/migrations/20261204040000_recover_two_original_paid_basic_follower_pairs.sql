BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Expand the existing paired-follower evidence check to two original requests.
-- Their earlier primary, official fallback and retained following all live on
-- the same request. These existing lists and expenses remain historical only.
DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_paid_basic_follower_pair_evidence(uuid,uuid)',
         $old$(timestamptz '2026-12-02 17:17:15+09',298,308,306),
            (timestamptz '2026-12-02 18:50:48+09',193,343,341),
            (timestamptz '2026-12-02 22:14:31+09',31,202,201)
        ) cohort(paid_from,followers,following,retained_following)$old$,
         $new$(timestamptz '2026-12-02 17:17:15+09',298,308,306,'.r1'),
            (timestamptz '2026-12-02 18:50:48+09',193,343,341,'.r1'),
            (timestamptz '2026-12-02 22:14:31+09',31,202,201,'.r1'),
            (timestamptz '2026-12-03 03:52:27+09',283,321,318,''),
            (timestamptz '2026-12-03 09:53:12+09',257,269,268,'')
        ) cohort(paid_from,followers,following,retained_following,request_suffix)$new$),
        ('public.earlybird_paid_basic_follower_pair_evidence(uuid,uuid)',
         $old$JOIN public.earlybird_relationship_evidence_recoveries original ON original.order_id = paid.id$old$,
         $new$LEFT JOIN public.earlybird_relationship_evidence_recoveries original ON original.order_id = paid.id$new$),
        ('public.earlybird_paid_basic_follower_pair_evidence(uuid,uuid)',
         $old$'relationship-official-followers-recovery-v1') official_key$old$,
         $new$CASE WHEN cohort.request_suffix = '' THEN 'relationship-incomplete-replacement-v1'
            ELSE 'relationship-official-followers-recovery-v1' END) official_key$new$),
        ('public.earlybird_paid_basic_follower_pair_evidence(uuid,uuid)',
         $old$(original.source_request_id,following.job_key,following.provider_operation_key,following.input_hash,following.provider_run_id)$old$,
         $new$(CASE WHEN cohort.request_suffix = '' THEN request.id ELSE original.source_request_id END,
           following.job_key,following.provider_operation_key,following.input_hash,following.provider_run_id)$new$),
        ('public.earlybird_paid_basic_follower_pair_evidence(uuid,uuid)',
         $old$AND request.idempotency_key = 'earlybird:' || paid.id::text || '.r1' AND request.pipeline_version = 'v2'$old$,
         $new$AND request.idempotency_key = 'earlybird:' || paid.id::text || cohort.request_suffix
          AND request.pipeline_version = 'v2'
          AND (
              cohort.request_suffix = '.r1' AND original.source_request_id IS NOT NULL
              OR cohort.request_suffix = '' AND original.source_request_id IS NULL
                AND NOT EXISTS (SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments x WHERE x.order_id = paid.id)
                AND NOT EXISTS (
                  SELECT FROM public.analysis_v2_recovery_provider_run_adoptions x
                  WHERE x.request_id = request.id AND x.job_key = following.job_key
                )
                AND official.max_charge_usd = cohort.followers * 0.002
                AND following_run.max_charge_usd = cohort.following * 0.00085
                AND following_run.run_started_at IS NOT NULL AND following_run.terminalized_at IS NOT NULL
                AND EXISTS (
                    SELECT FROM public.earlybird_following_recovery_provider_key(
                      lower(paid.target_instagram_id),'followers',cohort.followers,'basic',NULL) old_key
                    JOIN public.analysis_v2_provider_runs previous ON (previous.request_id,previous.job_key,
                      previous.operation_key,previous.input_hash) =
                      (request.id,following.job_key,old_key.operation_key,old_key.input_hash)
                    WHERE previous.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                      AND previous.logical_provider = 'apify' AND previous.credential_slot = 'secondary'
                      AND previous.status = 'succeeded' AND previous.max_charge_usd = cohort.followers * 0.00085
                      AND previous.actual_usage_usd IS NOT NULL AND previous.usage_reconciled_at IS NOT NULL
                      AND previous.run_id IS NOT NULL AND previous.run_started_at IS NOT NULL
                      AND previous.terminalized_at <= official.run_started_at
                )
          )$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$old$,
         $new$    -- Original requests do not enter the incident-recovery reservation branch.
    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND EXISTS (SELECT FROM public.earlybird_paid_basic_follower_pair_recoveries scope
          JOIN public.analysis_requests req ON req.id = scope.request_id
          WHERE scope.request_id = p_request_id AND req.idempotency_key = 'earlybird:' || scope.order_id::text)
       AND NOT public.earlybird_paid_basic_follower_pair_allows_charge(
          p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,
          p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd)
    THEN RAISE EXCEPTION 'PAID_BASIC_ORIGINAL_FOLLOWER_PAIR_CHARGE_FORBIDDEN'; END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id,p_job_key,p_claim_token,p_operation_key,p_input_hash,p_logical_provider,p_actor_id,p_credential_slot,p_max_charge_usd,p_reservation_token);$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_BASIC_ORIGINAL_FOLLOWER_PAIR_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
