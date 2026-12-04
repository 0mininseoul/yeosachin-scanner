BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Reuse the retained follower checks for one Plus order. The order selector
-- still matches if an evidence record disappears, so fresh replay is denied.
CREATE OR REPLACE FUNCTION public.earlybird_paid_standard_coregent_scope(p_request uuid)
RETURNS TABLE(order_id uuid,admitted_followers integer,declared_following integer,stored_following integer,
    following_actual numeric,primary_cap numeric,primary_actual numeric,official_cap numeric,official_actual numeric)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT paid.id,s.followers,s.following,s.stored_following,
           s.following_actual,s.primary_cap,s.primary_actual,s.official_cap,s.official_actual
    FROM public.earlybird_orders paid
    JOIN public.analysis_requests r ON r.id=paid.result_request_id AND r.user_id=paid.user_id
    JOIN (VALUES
      (timestamptz '2026-12-03 11:34:54+09','standard',6900,301,302,448,444,0.2886,0.2567,0.1911,0.604,0.4116),
      (timestamptz '2026-12-03 10:53:07+09','standard',6900,694,694,318,315,0.20475,0.5899,0.3913,1.388,0.8428),
      (timestamptz '2026-12-04 10:37:49+09','plus',10900,1080,1080,340,339,0.22035,0.918,0.676,2.16,1.456)
    ) s(paid_from,plan,amount,checkout_followers,followers,following,stored_following,
        following_actual,primary_cap,primary_actual,official_cap,official_actual)
      ON paid.paid_at>=s.paid_from AND paid.paid_at<s.paid_from+interval '1 second'
     AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
         =(s.plan,s.amount,s.checkout_followers,s.following)
    WHERE r.id=p_request AND r.idempotency_key='earlybird:'||paid.id::text;
$$;

DO $migration$
DECLARE
    ready constant text := 'public.earlybird_paid_standard_coregent_followers_ready(uuid)';
    reserve constant text := 'public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (ready,
         $old$'following',cohort.declared_following,'standard',NULL$old$,
         $new$'following',cohort.declared_following,paid.plan_id,NULL$new$),
        (ready,
         $old$=('v2','production','standard')$old$,
         $new$=('v2','production',paid.plan_id)$new$),
        (ready,
         $old$paid.expected_groble_product_id,6900,'payment.completed','accepted'$old$,
         $new$paid.expected_groble_product_id,paid.actual_amount_krw,'payment.completed','accepted'$new$),
        (ready,
         $old$'followers',cohort.admitted_followers,'standard',expected.variant$old$,
         $new$'followers',cohort.admitted_followers,paid.plan_id,expected.variant$new$),
        (reserve,
         $old$IF p_job_key='track:relationships:collect' AND v_request.selected_plan_id_snapshot='standard'$old$,
         $new$IF p_job_key='track:relationships:collect' AND v_request.selected_plan_id_snapshot IN ('standard','plus')$new$),
        (reserve,
         $old$'followers',cohort.admitted_followers,'standard',expected.variant$old$,
         $new$'followers',cohort.admitted_followers,paid.plan_id,expected.variant$new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidStandardCoregentFollowers":true}'::jsonb ELSE '{}'::jsonb END$old$,
         $new$THEN CASE WHEN v_request.selected_plan_id_snapshot='plus' THEN '{"paidPlusCoregentFollowers":true}'::jsonb
                   ELSE '{"paidStandardCoregentFollowers":true}'::jsonb END ELSE '{}'::jsonb END$new$)
    ) AS patches(signature,before_text,after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_RETAINED_PLUS_COREGENT_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
