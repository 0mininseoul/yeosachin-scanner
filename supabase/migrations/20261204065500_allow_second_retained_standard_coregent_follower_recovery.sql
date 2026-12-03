BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- The scope is independent of provider readiness so a missing old receipt
-- never reopens the normal reservation path on either named order.
CREATE FUNCTION public.earlybird_paid_standard_coregent_scope(p_request uuid)
RETURNS TABLE(order_id uuid,admitted_followers integer,declared_following integer,stored_following integer,
    following_actual numeric,primary_cap numeric,primary_actual numeric,official_cap numeric,official_actual numeric)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT paid.id,s.followers,s.following,s.stored_following,
           s.following_actual,s.primary_cap,s.primary_actual,s.official_cap,s.official_actual
    FROM public.earlybird_orders paid
    JOIN public.analysis_requests r ON r.id=paid.result_request_id AND r.user_id=paid.user_id
    JOIN (VALUES
      (timestamptz '2026-12-03 11:34:54+09',301,302,448,444,0.2886,0.2567,0.1911,0.604,0.4116),
      (timestamptz '2026-12-03 10:53:07+09',694,694,318,315,0.20475,0.5899,0.3913,1.388,0.8428)
    ) s(paid_from,checkout_followers,followers,following,stored_following,
        following_actual,primary_cap,primary_actual,official_cap,official_actual)
      ON paid.paid_at>=s.paid_from AND paid.paid_at<s.paid_from+interval '1 second'
     AND (paid.target_followers_count,paid.target_following_count)=(s.checkout_followers,s.following)
    WHERE r.id=p_request AND (paid.plan_id,paid.actual_amount_krw)=('standard',6900)
      AND r.idempotency_key='earlybird:'||paid.id::text;
$$;
REVOKE ALL ON FUNCTION public.earlybird_paid_standard_coregent_scope(uuid)
FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    ready constant text := 'public.earlybird_paid_standard_coregent_followers_ready(uuid)';
    charge constant text := 'public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)';
    reserve constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (ready,$old$SELECT FROM public.earlybird_orders paid
        JOIN public.users$old$,$new$SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_paid_standard_coregent_scope(p_request) cohort ON cohort.order_id=paid.id
        JOIN public.users$new$,1),
        (ready,$old$          AND paid.paid_at>=timestamptz '2026-12-03 11:34:54+09'
          AND paid.paid_at<timestamptz '2026-12-03 11:34:55+09'
          AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
              =('standard',6900,301,448)
$old$,$new$$new$,1),
        (ready,$old$'following',448,'standard',NULL$old$,$new$'following',cohort.declared_following,'standard',NULL$new$,1),
        (ready,$old$=('consumed','ready',302,448)$old$,$new$=('consumed','ready',cohort.admitted_followers,cohort.declared_following)$new$,1),
        (ready,$old$=('collected','apify','secondary',448,444)$old$,$new$=('collected','apify','secondary',cohort.declared_following,cohort.stored_following)$new$,1),
        (ready,$old$=(s.request_id,s.job_key,s.side))=444$old$,$new$=(s.request_id,s.job_key,s.side))=cohort.stored_following$new$,1),
        (ready,$old$following_run.actual_usage_usd=0.2886$old$,$new$following_run.actual_usage_usd=cohort.following_actual$new$,1),
        (ready,$old$profile.profile_snapshot->'followersCount'='302'::jsonb$old$,
          $new$profile.profile_snapshot->'followersCount'=to_jsonb(cohort.admitted_followers)$new$,1),
        (ready,$old$profile.profile_snapshot->'followingCount'='448'::jsonb$old$,
          $new$profile.profile_snapshot->'followingCount'=to_jsonb(cohort.declared_following)$new$,1),
        (ready,$old$(NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies',0.2567,0.1911),
                  ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper',0.604,0.4116)$old$,
          $new$(NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies',cohort.primary_cap,cohort.primary_actual),
                  ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper',cohort.official_cap,cohort.official_actual)$new$,1),
        (ready,$old$'followers',302,'standard',expected.variant$old$,$new$'followers',cohort.admitted_followers,'standard',expected.variant$new$,1),
        (charge,$old$CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
               lower(paid.target_instagram_id),'followers',CASE WHEN paid.plan_id='standard' THEN 302 ELSE paid.target_followers_count END,
               paid.plan_id,'relationship-coregent-followers-v1') binding$old$,
          $new$LEFT JOIN public.earlybird_paid_standard_coregent_scope(p_request) cohort ON cohort.order_id=paid.id
           CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
               lower(paid.target_instagram_id),'followers',coalesce(cohort.admitted_followers,paid.target_followers_count),
               paid.plan_id,'relationship-coregent-followers-v1') binding$new$,1),
        (charge,$old$CASE WHEN paid.plan_id='standard' THEN 0.47750 ELSE 0.10+paid.target_followers_count*0.00125 END)$old$,
          $new$0.10+coalesce(cohort.admitted_followers,paid.target_followers_count)*0.00125)$new$,1),
        (reserve,$old$AND NOT v_coregent_follower_allowed AND EXISTS (
           SELECT FROM public.earlybird_orders paid WHERE paid.result_request_id=p_request_id
             AND paid.paid_at>=timestamptz '2026-12-03 11:34:54+09'
             AND paid.paid_at<timestamptz '2026-12-03 11:34:55+09'
             AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
                 =('standard',6900,301,448)
             AND v_request.idempotency_key='earlybird:'||paid.id::text
       ) THEN$old$,
          $new$AND NOT v_coregent_follower_allowed
       AND EXISTS (SELECT FROM public.earlybird_paid_standard_coregent_scope(p_request_id)) THEN$new$,1),
        (reserve,$old$PERFORM FROM public.earlybird_orders paid
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)
            =(p_request_id,p_job_key,p_claim_token)
        CROSS JOIN (VALUES
            (NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies',0.2567),
            ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper',0.604)
        ) expected(variant,actor,cap)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'followers',302,'standard',expected.variant) binding$old$,
          $new$PERFORM FROM public.earlybird_orders paid
        JOIN public.earlybird_paid_standard_coregent_scope(p_request_id) cohort ON cohort.order_id=paid.id
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key,job.lease_token)
            =(p_request_id,p_job_key,p_claim_token)
        CROSS JOIN LATERAL (VALUES
            (NULL::text,'scraping_solutions/instagram-scraper-followers-following-no-cookies',cohort.primary_cap),
            ('relationship-incomplete-replacement-v1','apify/instagram-followers-following-scraper',cohort.official_cap)
        ) expected(variant,actor,cap)
        CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
            lower(paid.target_instagram_id),'followers',cohort.admitted_followers,'standard',expected.variant) binding$new$,1)
    ) AS patches(signature,before_text,after_text,expected) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>patch.expected+1
        THEN RAISE EXCEPTION 'PAID_SECOND_STANDARD_COREGENT_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
