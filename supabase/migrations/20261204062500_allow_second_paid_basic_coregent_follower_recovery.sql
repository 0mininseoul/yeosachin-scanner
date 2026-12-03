BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- Only the two named receipts can use this existing one-shot paid recovery.
-- Leave the prior provider/operation identities and the native reserve guard.
DO $migration$
DECLARE
    ready constant text := 'public.earlybird_paid_basic_coregent_followers_ready(uuid)';
    charge constant text :=
        'public.earlybird_paid_basic_coregent_followers_allows_charge(uuid,text,uuid,text,text,text,text,text,numeric)';
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        (ready,
         $old$SELECT FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments$old$,
         $new$SELECT FROM public.earlybird_orders paid
        JOIN (VALUES
            (timestamptz '2026-12-03 00:43:42+09',363,263,261,0.47490),
            (timestamptz '2026-12-03 00:49:08+09',358,331,328,0.46840)
        ) cohort(paid_from,followers,following,stored_following,nologin_cap)
          ON paid.paid_at>=cohort.paid_from AND paid.paid_at<cohort.paid_from+interval '1 second'
        JOIN public.earlybird_fulfillments$new$,1),
        (ready,
         $old$          AND paid.paid_at>=timestamptz '2026-12-03 00:43:42+09'
          AND paid.paid_at<timestamptz '2026-12-03 00:43:43+09'
          AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
              =('basic',3900,363,263)$old$,
         $new$          AND (paid.plan_id,paid.actual_amount_krw,paid.target_followers_count,paid.target_following_count)
              =('basic',3900,cohort.followers,cohort.following)$new$,1),
        (ready,$old$'following',263,'basic',NULL$old$,$new$'following',cohort.following,'basic',NULL$new$,1),
        (ready,$old$'followers',363,'basic',$old$,$new$'followers',cohort.followers,'basic',$new$,2),
        (ready,$old$preflight.admission_target_following_count)=(363,263)$old$,
            $new$preflight.admission_target_following_count)=(cohort.followers,cohort.following)$new$,1),
        (ready,$old$=('collected','apify','secondary',263,261)$old$,
            $new$=('collected','apify','secondary',cohort.following,cohort.stored_following)$new$,1),
        (ready,$old$=(request.id,following.job_key,following.side))=261$old$,
            $new$=(request.id,following.job_key,following.side))=cohort.stored_following$new$,1),
        (ready,$old$=('nologin/instagram-followers-scraper','succeeded','apify','secondary',0.47490)$old$,
            $new$=('nologin/instagram-followers-scraper','succeeded','apify','secondary',cohort.nologin_cap)$new$,1),
        (charge,$old$(p_provider,p_actor,p_slot,p_usd)=('apify','coregent/instagram-followers-following-scraper','secondary',0.55375)$old$,
            $new$(p_provider,p_actor,p_slot)=('apify','coregent/instagram-followers-following-scraper','secondary')$new$,1),
        (charge,$old$'followers',363,'basic','relationship-coregent-followers-v1'$old$,
            $new$'followers',paid.target_followers_count,'basic','relationship-coregent-followers-v1'$new$,1),
        (charge,$old$AND (p_key,p_hash)=(binding.operation_key,binding.input_hash)$old$,
            $new$AND (p_key,p_hash,p_usd)=(binding.operation_key,binding.input_hash,0.10+paid.target_followers_count*0.00125)$new$,1)
    ) AS patches(signature,before_text,after_text,expected) LOOP
        definition:=pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text))<>patch.expected+1
        THEN RAISE EXCEPTION 'PAID_SECOND_COREGENT_FOLLOWERS_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
