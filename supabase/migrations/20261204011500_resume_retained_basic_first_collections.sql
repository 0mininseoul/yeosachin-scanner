BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- This paid recovery retained a complete, settled target profile. Its
-- failed predecessor stopped before any relationship or interaction start.
CREATE FUNCTION public.earlybird_basic_first_collections_ready(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_operation_key text,p_input_hash text,
    p_actor_id text,p_credential_slot text,p_max_charge_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $function$
WITH lineage AS MATERIALIZED (
    SELECT paid.id AS order_id,
           current.id AS request_id,
           original.id AS source_request_id,
           lower(current.target_instagram_id) AS target,
           preflight.target_followers_count AS followers,
           preflight.target_following_count AS following
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f
      ON f.order_id = paid.id AND f.request_id = paid.result_request_id
    JOIN public.analysis_requests current
      ON current.id = paid.result_request_id AND current.user_id = paid.user_id
     AND current.idempotency_key = 'earlybird:' || paid.id::text || '.r1'
     AND current.plan_access_mode_snapshot = 'production'
     AND current.target_instagram_id = paid.target_instagram_id
    JOIN public.analysis_requests original
      ON original.user_id = paid.user_id AND original.idempotency_key = 'earlybird:' || paid.id::text
     AND original.status = 'failed' AND original.error_message = 'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE'
    JOIN public.analysis_preflights preflight
      ON preflight.id = paid.preflight_id AND preflight.id = current.preflight_id
     AND preflight.user_id = paid.user_id AND preflight.consumed_request_id = current.id
     AND preflight.status = 'consumed' AND preflight.admission_status = 'ready'
     AND preflight.pii_scrubbed_at IS NULL AND preflight.target_instagram_id = paid.target_instagram_id
    JOIN public.analysis_pipeline_jobs job
      ON (job.request_id,job.job_key) = (current.id,p_job_key)
     AND job.status = 'processing' AND job.lease_token = p_claim_token
     AND job.lease_expires_at > statement_timestamp()
     AND job.dispatch_workload_role = 'paid' AND job.dispatch_contract_version = 2
     AND job.dispatch_generation >= 2
    JOIN public.maintenance_jobs archive
      ON archive.kind = 'recovery' AND archive.state = 'succeeded'
     AND archive.payload->>'legacy_source_table' = 'earlybird_schema_failure_recoveries'
     AND archive.payload->'legacy_primary_key' = jsonb_build_object('order_id',paid.id)
     AND archive.payload->'legacy_row'->>'failed_request_id' = original.id::text
     AND archive.payload->'legacy_row'->>'recovery_preflight_id' = preflight.id::text
     AND archive.content_hash = encode(sha256(convert_to(archive.payload::text,'UTF8')),'hex')
     AND archive.target_key_hash = encode(sha256(convert_to(
         'supabase-22-legacy-earlybird-retirement-v1:recovery:earlybird_schema_failure_recoveries:'
         || (archive.payload->'legacy_primary_key')::text,'UTF8')),'hex')
    JOIN public.maintenance_jobs rearm
      ON rearm.kind = 'rearm' AND rearm.state = 'succeeded'
     AND rearm.payload->>'archive_operation' = 'paid_basic_1901_first_collections_rearm'
     AND rearm.payload->'failure_receipt'->>'request_id' = current.id::text
     AND rearm.content_hash = encode(sha256(convert_to(rearm.payload::text,'UTF8')),'hex')
     AND rearm.target_key_hash = encode(sha256(convert_to(
         'paid_basic_1901_first_collections_rearm:v1:' || paid.id::text,'UTF8')),'hex')
    WHERE current.id = p_request_id AND current.pipeline_version = 'v2' AND current.status = 'processing'
      AND current.selected_plan_id_snapshot = 'basic'
      AND paid.status = 'analysis_in_progress' AND f.status = 'analysis_in_progress'
      AND f.capacity_acquired_at IS NOT NULL AND p_credential_slot = 'secondary'
      AND paid.expected_amount_krw = 3900 AND paid.seller_reference_confirmed_at IS NOT NULL
      AND paid.actual_groble_product_id = paid.expected_groble_product_id
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.order_id = paid.id
          AND w.payment_id = paid.payment_id AND w.disposition = 'accepted' AND w.event_type = 'payment.completed'
          AND w.product_id = paid.expected_groble_product_id AND w.amount_krw = 3900)
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id = paid.payment_id
          AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0) > 0
              OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
      AND EXISTS (SELECT FROM public.analysis_v2_provider_runs old WHERE old.request_id = original.id
          AND old.job_key = 'track:target-evidence:collect' AND split_part(old.operation_key,':',1) = 'target-profile'
          AND old.actor_id = 'apify/instagram-profile-scraper' AND old.status = 'succeeded'
          AND old.run_id IS NOT NULL AND old.actual_usage_usd IS NOT NULL AND old.usage_reconciled_at IS NOT NULL)
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs old WHERE old.request_id = original.id) = 1
      AND paid.paid_at >= timestamptz '2026-12-02 19:01:34+09'
      AND paid.paid_at < timestamptz '2026-12-02 19:01:35+09'
      AND paid.plan_id = 'basic' AND paid.actual_amount_krw = 3900
      AND NOT paid.operator_paid_checkout_pilot
      AND preflight.target_followers_count > 0 AND preflight.target_following_count > 0
), stored_profile AS MATERIALIZED (
    SELECT evidence.profile_snapshot, l.target
    FROM lineage l
    JOIN public.analysis_pipeline_jobs j
      ON j.request_id = l.request_id AND j.job_key = 'track:target-evidence:collect'
    JOIN public.analysis_v2_profile_fetch_outcomes evidence
      ON evidence.request_id = j.request_id AND evidence.job_key = j.job_key
     AND evidence.attempt = 'fresh_apify' AND evidence.source = 'apify'
     AND evidence.ordinal = 1 AND evidence.status = 'success' AND evidence.username = l.target
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('target-profile',
        ARRAY['target-profile-fresh-v1', j.input_hash, l.target]) binding
    JOIN public.analysis_v2_provider_runs source
      ON source.request_id = j.request_id AND source.job_key = j.job_key
     AND (source.operation_key,source.input_hash) = (binding.operation_key,binding.input_hash)
     AND source.status = 'succeeded' AND source.logical_provider = 'apify'
     AND source.actor_id = 'apify/instagram-profile-scraper' AND source.credential_slot = 'secondary'
     AND source.run_id IS NOT NULL AND source.actual_usage_usd IS NOT NULL
     AND source.usage_reconciled_at IS NOT NULL
    WHERE jsonb_typeof(evidence.profile_snapshot->'latestPosts') = 'array'
      AND jsonb_array_length(evidence.profile_snapshot->'latestPosts') = 8
), projected_posts AS MATERIALIZED (
    SELECT post.value->>'shortCode' AS shortcode,
           post.value->>'timestamp' AS published_iso,
           post.value->>'type' AS post_type,
           post.ordinal
    FROM stored_profile p,
         LATERAL jsonb_array_elements(p.profile_snapshot->'latestPosts') WITH ORDINALITY AS post(value, ordinal)
    WHERE coalesce(btrim(post.value->>'id'),'') <> ''
      AND post.value->>'shortCode' ~ '^[A-Za-z0-9_-]{5,64}$'
      AND post.value->>'timestamp' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
      AND pg_input_is_valid(post.value->>'timestamp','timestamptz')
), distinct_posts AS MATERIALIZED (
    -- Production retains the first occurrence of a repeated case-folded
    -- shortcode, using the original array ordinal before publication sort.
    SELECT DISTINCT ON (lower(shortcode)) shortcode, published_iso, post_type, ordinal
    FROM projected_posts
    ORDER BY lower(shortcode), ordinal
), ordered_posts AS MATERIALIZED (
    SELECT 'https://www.instagram.com/' || CASE WHEN post_type = 'reel' THEN 'reel' ELSE 'p' END
                || '/' || shortcode || '/' AS post_url,
           row_number() OVER (ORDER BY published_iso::timestamptz DESC, ordinal) AS position
    FROM distinct_posts
), expected AS (
    SELECT 'track:target-evidence:collect'::text AS job_key, k.family,
           'primary'::text AS variant, k.actor, k.usd, binding.*
    FROM stored_profile p
    CROSS JOIN (
        VALUES ('target-likers','datadoping/instagram-likes-scraper',4,150,0.930::numeric),
               ('target-comments','apify/instagram-comment-scraper',6,15,0.234::numeric)
    ) AS k(family,actor,post_limit,per_post_limit,usd)
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(k.family,
        ARRAY[k.family || '-v2', p.target, k.per_post_limit::text]
        || ARRAY(SELECT post_url FROM ordered_posts WHERE position <= k.post_limit ORDER BY position)
    ) binding
    WHERE (SELECT count(*) FROM ordered_posts) = 8
    UNION ALL
    SELECT 'track:relationships:collect', 'relationship-' || side.kind, variant.name, variant.actor,
           CASE WHEN variant.name = 'primary' THEN greatest(25,side.declared) * 0.00085
                ELSE side.declared * 0.002 END AS usd, binding.*
    FROM lineage p CROSS JOIN LATERAL (VALUES ('followers',p.followers),('following',p.following)) side(kind,declared)
    CROSS JOIN (VALUES
        ('primary',NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies'),
        ('official','relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper')
    ) variant(name,provider_variant,actor)
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        p.target,side.kind,side.declared,'basic',variant.provider_variant) binding
)
SELECT EXISTS (
    SELECT FROM lineage l JOIN expected e ON e.job_key = p_job_key
    WHERE (e.operation_key,e.input_hash,e.actor,e.usd) = (p_operation_key,p_input_hash,p_actor_id,p_max_charge_usd)
      AND (SELECT count(*) FROM stored_profile) = 1
      AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs past WHERE past.request_id = l.source_request_id
          AND split_part(past.operation_key,':',1) = e.family)
      AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs prior WHERE prior.request_id = l.request_id
          AND (prior.job_key,prior.operation_key) = (e.job_key,e.operation_key)
          AND (prior.input_hash,prior.actor_id,prior.credential_slot,prior.max_charge_usd)
              IS DISTINCT FROM (e.input_hash,e.actor,p_credential_slot,e.usd))
      AND (e.variant <> 'official' OR EXISTS (
          SELECT FROM expected first_source JOIN public.analysis_v2_provider_runs prior
            ON (prior.request_id,prior.job_key,prior.operation_key,prior.input_hash,prior.actor_id,prior.max_charge_usd)
             = (l.request_id,first_source.job_key,first_source.operation_key,first_source.input_hash,first_source.actor,first_source.usd)
          WHERE first_source.family = e.family AND first_source.variant = 'primary'
            AND prior.status = 'succeeded' AND prior.logical_provider = 'apify'
            AND prior.credential_slot = p_credential_slot AND prior.run_id IS NOT NULL
            AND prior.actual_usage_usd IS NOT NULL AND prior.usage_reconciled_at IS NOT NULL
      ))
);
$function$;

REVOKE ALL ON FUNCTION public.earlybird_basic_first_collections_ready(uuid,text,uuid,text,text,text,text,numeric)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    definition text := pg_get_functiondef(
        'public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)'::regprocedure);
    original constant text := $old$           OR NOT public.earlybird_vertex_daily_incident_fresh_operation_v1(
               p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
               p_actor_id, p_credential_slot, p_max_charge_usd
           ) THEN$old$;
    replacement constant text := $new$           OR NOT (
               public.earlybird_vertex_daily_incident_fresh_operation_v1(
                   p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
                   p_actor_id, p_credential_slot, p_max_charge_usd
               ) OR public.earlybird_basic_first_collections_ready(
                   p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
                   p_actor_id, p_credential_slot, p_max_charge_usd
               )
           ) THEN$new$;
BEGIN
    IF cardinality(string_to_array(definition,original)) <> 2
    THEN RAISE EXCEPTION 'PAID_BASIC_FIRST_COLLECTIONS_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(definition,original,replacement);
END;
$migration$;

COMMIT;
