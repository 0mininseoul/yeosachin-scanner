BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- This roster comes from the immutable original audit. Both the reader and
-- reservation fences separately compare it with the new paid job's topology.
CREATE FUNCTION public.earlybird_standard_235047_profile_batches(p_source uuid)
RETURNS TABLE(batch integer,usernames text[],topology_hash text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH candidates AS MATERIALIZED (
        SELECT lower(btrim(c.username)) AS username,
               (row_number() OVER (ORDER BY c.mutual_ordinal)-1)/30 AS batch,
               c.mutual_ordinal
        FROM public.analysis_order_audit_candidates c
        WHERE c.request_id=p_source AND NOT c.is_private AND c.mutual_ordinal IS NOT NULL
          AND c.version=(SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=p_source)
    ), material AS (
        SELECT c.batch::integer AS batch,array_agg(c.username ORDER BY c.mutual_ordinal) AS usernames
        FROM candidates c GROUP BY c.batch
    )
    SELECT m.batch,m.usernames,topology.input_hash::text
    FROM material m JOIN public.analysis_v2_dag_batch_topology topology
      ON (topology.request_id,topology.topology_kind,topology.batch)=(p_source,'profile',m.batch)
     AND topology.item_count=cardinality(m.usernames)
    WHERE (SELECT count(*) FROM candidates)=133
      AND (SELECT count(DISTINCT username) FROM candidates)=133;
$$;

-- Reuse the established exact private-name recovery source fence, scoped to
-- this Standard purchase and its original failure. No source response or
-- ledger row is rewritten by the successor.
DO $source$
DECLARE
    body text:=pg_get_functiondef('public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)'::regprocedure);
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      ('earlybird_basic_private_name_recovery_source_key(','earlybird_standard_235047_source_key('),
      ('2026-12-03 00:09:16+09','2026-12-02 23:50:47+09'),
      ('2026-12-03 00:09:17+09','2026-12-02 23:50:48+09'),
      ($old$'basic',3900,3900,'secondary'$old$,$new$'standard',6900,6900,'secondary'$new$),
      ($old$='basic'$old$,$new$='standard'$new$),
      ('(87,97)','(411,216)'),
      ('2026-12-03 01:24:10+09','2026-12-03 01:18:45+09'),
      ('2026-12-03 01:24:11+09','2026-12-03 01:18:46+09'),
      ('e.amount_krw=3900','e.amount_krw=6900'),
      ($old$FROM public.earlybird_basic_profile_shortfall_batches(source.id) b)=ARRAY[30,1]$old$,
       $new$FROM public.earlybird_standard_235047_profile_batches(source.id) b)=ARRAY[30,30,30,30,13]
      AND EXISTS (
          SELECT FROM public.analysis_order_audit_bundles a
          WHERE a.request_id=source.id AND a.version=(
              SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=source.id
          )
          AND (a.followers_declared,a.followers_collected,a.following_declared,a.following_collected)
              =(411,411,216,215)
          AND (a.public_total,a.private_total,a.target_post_count)=(133,42,0)
          AND (a.target_comments_declared,a.target_likes_declared)=(0,0)
      )$new$),
      ($old$      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:0'
          AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL)
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:1'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id=source.id)=6$old$,
       $new$      AND (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND j.job_key ~ '^track:profiles:batch:[0-3]$'
          AND j.status='cancelled' AND j.attempt_count=0 AND j.first_started_at IS NULL
          AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs run WHERE (run.request_id,run.job_key)=(j.request_id,j.job_key)))=4
      AND EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id AND j.job_key='track:profiles:batch:4'
          AND j.status='cancelled' AND j.attempt_count=1 AND j.first_started_at IS NOT NULL)
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs run WHERE run.request_id=source.id)=4$new$),
      ($old$                ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper','succeeded'),
                ('track:target-evidence:collect','target-comments','apify/instagram-comment-scraper','succeeded'),
                ('track:target-evidence:collect','target-likers','datadoping/instagram-likes-scraper','succeeded'),
                ('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','aborted')))=6$old$,
       $new$                ('track:target-evidence:collect','target-profile','apify/instagram-profile-scraper','succeeded'),
                ('track:profiles:batch:4','profile-fallback','apify/instagram-profile-scraper','aborted')))=4
      AND NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=source.id
          AND (j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL OR j.status NOT IN ('completed','failed','cancelled')))$new$)
    ) edits(before,after) LOOP
        IF strpos(body,patch.before)=0 THEN RAISE EXCEPTION 'PAID_STANDARD_235047_SOURCE_TEMPLATE_DRIFT'; END IF;
        body:=replace(body,patch.before,patch.after);
    END LOOP;
    EXECUTE body;
END;
$source$;

REVOKE ALL ON FUNCTION public.earlybird_standard_235047_profile_batches(uuid),
    public.earlybird_standard_235047_source_key(uuid,uuid)
FROM PUBLIC,anon,authenticated,service_role;

-- This is also the enrollment/preflight contract used by the earlier exact
-- private-name recovery. A Standard marker is never available outside r1.
CREATE FUNCTION public.earlybird_standard_235047_scope(p_request uuid)
RETURNS TABLE(order_id uuid,source_request_id uuid) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT marker.order_id,marker.source_request_id
    FROM public.earlybird_basic_private_name_recovery_scope(p_request) marker
    JOIN public.earlybird_orders paid ON paid.id=marker.order_id
    WHERE paid.plan_id='standard' AND paid.paid_at>=timestamptz '2026-12-02 23:50:47+09'
      AND paid.paid_at<timestamptz '2026-12-02 23:50:48+09'
      AND (paid.target_followers_count,paid.target_following_count)=(411,216);
$$;

CREATE FUNCTION public.earlybird_standard_235047_profile_receipt(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS public.analysis_v2_provider_runs LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT run.*
    FROM public.earlybird_standard_235047_scope(p_request) scoped
    JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
    JOIN public.analysis_v2_dag_batch_topology current_topology
      ON (current_topology.request_id,current_topology.topology_kind,current_topology.batch)=(p_request,'profile',4)
    JOIN public.earlybird_standard_235047_profile_batches(scoped.source_request_id) retained ON retained.batch=4
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
        ARRAY['profile-fallback-v2']||retained.usernames) expected
    JOIN public.analysis_v2_provider_runs run ON
       (run.request_id,run.job_key,run.operation_key,run.input_hash)=(scoped.source_request_id,p_job,p_operation,p_provider_hash)
    WHERE p_job='track:profiles:batch:4' AND (p_operation,p_provider_hash)=(expected.operation_key,expected.input_hash)
      AND job.status='processing' AND (job.lease_token,job.input_hash)=(p_claim,p_job_hash)
      AND job.lease_expires_at>statement_timestamp()
      AND job.claim_workload_role='paid' AND job.claim_contract_version=2
      AND (current_topology.input_hash,current_topology.item_count)=(retained.topology_hash,13)
      AND (run.logical_provider,run.credential_slot,run.actor_id,run.status)=
          ('apify','secondary','apify/instagram-profile-scraper','aborted')
      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
      AND run.actual_usage_usd=0.020 AND run.usage_reconciled_at IS NOT NULL
      AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id;
$$;

-- Domain-separated digests bind each ordered subset to the original paid
-- operation. They commit to membership without exposing candidate names.
CREATE FUNCTION public.earlybird_standard_235047_profile_membership(p_operation text,p_usernames text[])
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT identity.input_hash
    FROM public.paid_coupon_profile_replay_provider_key('profile-fallback',
        ARRAY['paid-retained-profile-membership-v1',p_operation]||p_usernames) identity;
$$;

CREATE FUNCTION public.earlybird_standard_235047_expected_profile_membership()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'collectedMembership','ef454ca052886db2ab308d40d897d7d61a6c4acb491e5bc6eb21d0c6b3ee045f',
        'missingMembership','443b3a9eeb07ced08f5eb8625b73b8e53c0a8fb11e85de486f47d9cca5df3695'
    );
$$;

CREATE FUNCTION public.load_earlybird_standard_235047_aborted_profile(
    p_request uuid,p_job text,p_claim uuid,p_job_hash text,p_operation text,p_provider_hash text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT jsonb_build_object('runId',run_id)
        || public.earlybird_standard_235047_expected_profile_membership()
    FROM public.earlybird_standard_235047_profile_receipt(p_request,p_job,p_claim,p_job_hash,p_operation,p_provider_hash)
    WHERE run_id IS NOT NULL;
$$;

CREATE FUNCTION public.earlybird_standard_235047_allows_profile_charge(
    p_request uuid,p_job text,p_claim uuid,p_key text,p_hash text,
    p_provider text,p_actor text,p_slot text,p_usd numeric
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(p_request) scoped
        JOIN public.analysis_pipeline_jobs job ON (job.request_id,job.job_key)=(p_request,p_job)
        JOIN public.earlybird_standard_235047_profile_batches(scoped.source_request_id) retained
          ON p_job='track:profiles:batch:'||retained.batch
        JOIN public.analysis_v2_dag_batch_topology topology
          ON (topology.request_id,topology.topology_kind,topology.batch)=(p_request,'profile',retained.batch)
         AND (topology.input_hash,topology.item_count)=(retained.topology_hash,cardinality(retained.usernames))
        LEFT JOIN public.analysis_v2_profile_fetch_batches batch
          ON (batch.request_id,batch.job_key)=(p_request,p_job)
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-fallback',
            ARRAY['profile-fallback-v2']||retained.usernames) original
        LEFT JOIN LATERAL (
            SELECT public.analysis_v2_profile_repair_username_set(p_request,p_job) AS usernames
            WHERE retained.batch=4
        ) missing ON true
        LEFT JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-repair',
            ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888']||missing.usernames) repair
          ON cardinality(missing.usernames)=3
        WHERE job.status='processing' AND job.lease_token=p_claim AND job.lease_expires_at>statement_timestamp()
          AND job.claim_workload_role='paid' AND job.claim_contract_version=2
          AND public.earlybird_vertex_incident_checkpoint_source(p_request)=scoped.source_request_id
          AND (
            (retained.batch BETWEEN 0 AND 3 AND (
                p_key,p_hash,p_provider,p_actor,p_slot,p_usd
            )=(original.operation_key,original.input_hash,'apify','apify/instagram-profile-scraper','secondary',0.078))
            OR (retained.batch=4 AND batch.requested_usernames=retained.usernames AND batch.fallback_completed_at IS NOT NULL
                AND batch.frozen_unresolved_usernames=missing.usernames
                AND public.earlybird_standard_235047_profile_membership(original.operation_key,missing.usernames)
                    =public.earlybird_standard_235047_expected_profile_membership()->>'missingMembership'
                AND (SELECT public.earlybird_standard_235047_profile_membership(original.operation_key,
                        array_agg(outcome.username::text ORDER BY outcome.ordinal))
                     FROM public.analysis_v2_profile_fetch_outcomes outcome
                     WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                       AND (outcome.attempt,outcome.source,outcome.status)=('fresh_apify','apify','success'))
                    =public.earlybird_standard_235047_expected_profile_membership()->>'collectedMembership'
                AND EXISTS (
                    SELECT FROM public.earlybird_standard_235047_profile_receipt(
                        p_request,p_job,p_claim,job.input_hash,original.operation_key,original.input_hash
                    ) source WHERE source.run_id IS NOT NULL
                )
                AND (SELECT count(*) FROM public.analysis_v2_profile_fetch_outcomes outcome
                    WHERE (outcome.request_id,outcome.job_key)=(p_request,p_job)
                      AND (outcome.attempt,outcome.source,outcome.status,outcome.failure_category,outcome.request_count)
                        =('fallback','apify','failed','incomplete',0)
                      AND outcome.username=ANY(missing.usernames))=3
                AND (p_key,p_hash,p_provider,p_actor,p_slot,p_usd)
                  =(repair.operation_key,repair.input_hash,'apify','apify/instagram-scraper','secondary',0.00810))
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_235047_scope(uuid),
    public.earlybird_standard_235047_profile_membership(text,text[]),
    public.earlybird_standard_235047_expected_profile_membership(),
    public.earlybird_standard_235047_profile_receipt(uuid,text,uuid,text,text,text),
    public.earlybird_standard_235047_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric),
    public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_earlybird_standard_235047_aborted_profile(uuid,text,uuid,text,text,text)
    TO service_role;

DO $migration$
DECLARE
    patch record;
    current_signature text;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
      (1, 'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
        $old$    SELECT operation.operation_key::text$old$,
        $new$    SELECT COALESCE((SELECT operation.operation_key::text$new$),
      (2, 'public.earlybird_basic_private_name_recovery_source_key(uuid,uuid)',
        $old$('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','aborted')))=6;$old$,
        $new$('track:profiles:batch:1','profile-fallback','apify/instagram-profile-scraper','aborted')))=6),
              public.earlybird_standard_235047_source_key(p_order,p_source));$new$),
      (3, 'public.enqueue_earlybird_basic_private_name_recovery(uuid,uuid)',
        $old$      AND NOT EXISTS (SELECT FROM public.paid_narrative_recoveries x WHERE x.order_id=o.id)$old$,
        $new$      AND NOT EXISTS (SELECT FROM public.paid_narrative_recoveries x WHERE x.order_id=o.id)
      AND (o.plan_id<>'standard' OR NOT EXISTS (
          SELECT FROM public.analysis_requests successor
          WHERE successor.user_id=o.user_id AND successor.idempotency_key LIKE 'earlybird:'||o.id::text||'.r%'
      ))$new$),
      (4, 'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
        $old$    SELECT EXISTS ($old$,
        $new$    SELECT CASE WHEN EXISTS (SELECT FROM public.earlybird_standard_235047_scope(p_request))
    THEN public.earlybird_standard_235047_allows_profile_charge(
        p_request,p_job,p_claim,p_key,p_hash,p_provider,p_actor,p_slot,p_usd
    ) ELSE EXISTS ($new$),
      (5, 'public.earlybird_basic_private_name_allows_profile_charge(uuid,text,uuid,text,text,text,text,text,numeric)',
        $old$    );$old$,
        $new$    ) END;$new$),
      (6, 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
        $old$            SELECT jsonb_build_object('paidBasicPrivateNameRecoveryKey',
                public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id))
            FROM public.earlybird_basic_private_name_recovery_scope(p_request_id) scope$old$,
        $new$            SELECT jsonb_build_object(
                CASE WHEN paid.plan_id='standard' THEN 'paidStandardRetainedPrivateNameKey'
                     ELSE 'paidBasicPrivateNameRecoveryKey' END,
                public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id))
            FROM public.earlybird_basic_private_name_recovery_scope(p_request_id) scope
            JOIN public.earlybird_orders paid ON paid.id=scope.order_id$new$),
      (7, 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
        $old$            JOIN public.earlybird_orders paid ON paid.id=scope.order_id
        ),'{}'::jsonb) ELSE '{}'::jsonb END$old$,
        $new$            JOIN public.earlybird_orders paid ON paid.id=scope.order_id
        ),'{}'::jsonb) ELSE '{}'::jsonb END
        || CASE WHEN p_job_key='track:profiles:batch:4' AND EXISTS (
            SELECT FROM public.earlybird_standard_235047_scope(p_request_id)
        ) THEN '{"paidStandardRetainedAbortedProfile":true}'::jsonb ELSE '{}'::jsonb END$new$),
      (8, 'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
        $old$    v_adopted BOOLEAN := FALSE;$old$,
        $new$    v_adopted BOOLEAN := FALSE;
    v_retained_abort BOOLEAN := FALSE;$new$),
      (9, 'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
        $old$    IF v_provider.request_id IS NULL THEN
        v_provider := public.paid_coupon_profile_replay_load_adoption($old$,
        $new$    IF p_job_key='track:profiles:batch:4' AND EXISTS (
        SELECT FROM public.earlybird_standard_235047_scope(p_request_id)
    ) THEN
        IF v_provider.request_id IS NOT NULL THEN
            RAISE EXCEPTION 'PAID_STANDARD_RETAINED_PROFILE_RECEIPT_UNAVAILABLE';
        END IF;
        v_provider := public.earlybird_standard_235047_profile_receipt(
            p_request_id,p_job_key,p_claim_token,p_job_input_hash,p_operation_key,p_provider_input_hash
        );
        v_retained_abort := v_provider.run_id IS NOT NULL;
        IF NOT v_retained_abort
           OR NOT EXISTS (
              SELECT FROM public.earlybird_standard_235047_profile_batches(v_provider.request_id) saved
              WHERE saved.batch=4 AND saved.usernames=p_requested_usernames
           )
           OR NOT EXISTS (
               SELECT FROM (
                   SELECT array_agg(value->>'username' ORDER BY position) FILTER (WHERE value->>'status'='success') AS collected,
                          array_agg(value->>'username' ORDER BY position)
                            FILTER (WHERE (value->>'status',value->>'failure_category')=('failed','incomplete')) AS missing
                   FROM jsonb_array_elements(p_outcomes) WITH ORDINALITY rows(value,position)
               ) membership
               WHERE cardinality(membership.collected)=10 AND cardinality(membership.missing)=3
                 AND jsonb_build_object(
                     'collectedMembership',public.earlybird_standard_235047_profile_membership(p_operation_key,membership.collected),
                     'missingMembership',public.earlybird_standard_235047_profile_membership(p_operation_key,membership.missing)
                 )=public.earlybird_standard_235047_expected_profile_membership()
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_RETAINED_PROFILE_CONTENT_DRIFT'; END IF;
        v_adopted := TRUE;
    ELSIF v_provider.request_id IS NULL THEN
        v_provider := public.paid_coupon_profile_replay_load_adoption($new$),
      (10, 'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
        $old$       OR v_provider.status IS DISTINCT FROM 'succeeded'$old$,
        $new$       OR v_provider.status IS DISTINCT FROM (CASE WHEN v_retained_abort THEN 'aborted' ELSE 'succeeded' END)$new$),
      (11, 'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
        $old$    ORDER BY outcome.ordinal;

    RETURN public.analysis_v2_profile_checkpoint_snapshot(p_request_id, p_job_key);$old$,
        $new$    ORDER BY outcome.ordinal;

    IF v_retained_abort THEN
        -- Seal the same Dataset's omitted subset once. No additional fallback
        -- Actor was called; zero requests on these rows records that fact.
        RETURN public.checkpoint_analysis_v2_profile_fallback(
            p_request_id,p_job_key,p_claim_token,p_job_input_hash,(
                SELECT jsonb_agg(jsonb_set(outcome.value,'{request_count}','0'::jsonb) ORDER BY outcome.ordinal)
                FROM jsonb_array_elements(p_outcomes) WITH ORDINALITY outcome(value,ordinal)
                WHERE outcome.value->>'status'='failed'
            )
        );
    END IF;
    RETURN public.analysis_v2_profile_checkpoint_snapshot(p_request_id, p_job_key);$new$),
      (12, 'public.analysis_v2_profile_repair_username_set(uuid,text)',
        $old$              THEN 'fresh_apify' ELSE 'primary' END$old$,
        $new$              OR (p_job_key='track:profiles:batch:4'
                AND EXISTS (SELECT FROM public.earlybird_standard_235047_scope(p_request_id)))
              THEN 'fresh_apify' ELSE 'primary' END$new$)
    ) AS patches(ordinal,signature,before_text,after_text) ORDER BY ordinal LOOP
        -- Compile the complete routine once. A fragment can intentionally
        -- open a SQL expression that the next fragment closes.
        IF current_signature IS DISTINCT FROM patch.signature THEN
            IF current_signature IS NOT NULL THEN EXECUTE definition; END IF;
            current_signature:=patch.signature;
            definition:=pg_get_functiondef(current_signature::regprocedure);
        END IF;
        IF cardinality(string_to_array(definition,patch.before_text))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_235047_ROUTINE_DRIFT %',patch.signature; END IF;
        definition:=replace(definition,patch.before_text,patch.after_text);
    END LOOP;
    IF current_signature IS NOT NULL THEN EXECUTE definition; END IF;
END;
$migration$;

COMMIT;
