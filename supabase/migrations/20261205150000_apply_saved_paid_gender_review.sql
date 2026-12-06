BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '25s';

-- The applied revision is separate from both the operator's edits and AI receipts.
CREATE TABLE public.analysis_v2_paid_gender_applications (
    request_id uuid PRIMARY KEY,
    revision integer NOT NULL,
    bundle_version integer NOT NULL,
    roster_size integer NOT NULL CHECK (roster_size BETWEEN 1 AND 900),
    minimum_determined integer NOT NULL CHECK (minimum_determined BETWEEN 1 AND roster_size),
    determined integer NOT NULL CHECK (determined BETWEEN minimum_determined AND roster_size),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (request_id,revision) REFERENCES public.analysis_v2_paid_gender_reviews(request_id,revision) ON DELETE CASCADE
);
ALTER TABLE public.analysis_v2_paid_gender_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analysis_v2_paid_gender_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.analysis_v2_paid_gender_applications FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    name text;
    definition text;
BEGIN
    FOREACH name IN ARRAY ARRAY[
        'analysis_v2_candidate_feature_classification_source_check',
        'analysis_v2_candidate_feature_resolution_change_check'
    ] LOOP
        SELECT pg_catalog.pg_get_expr(c.conbin,c.conrelid) INTO STRICT definition
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid='public.analysis_v2_candidate_feature_rows'::regclass AND c.conname=name;
        IF strpos(definition,'classification_source')=0 OR strpos(definition,'manual_review')<>0 THEN
            RAISE EXCEPTION 'PAID_GENDER_CLASSIFICATION_CONTRACT_DRIFT';
        END IF;
        EXECUTE format(
            'ALTER TABLE public.analysis_v2_candidate_feature_rows DROP CONSTRAINT %I, ADD CONSTRAINT %I CHECK (%s OR classification_source = %L) NOT VALID',
            name,name,definition,'manual_review'
        );
    END LOOP;

END;
$migration$;

-- Called inside the exact-order, capacity-guarded recovery transaction. The
-- original checkpoints and receipts are left available for audit and reuse.
CREATE FUNCTION public.apply_analysis_v2_paid_gender_review(
    p_request_id uuid, p_revision integer, p_bundle_version integer, p_floor integer
) RETURNS integer LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    review public.analysis_v2_paid_gender_reviews;
    selected integer;
    expected_floor integer;
    roster_count integer;
    outcomes_count integer;
    result_count integer;
    decisions_count integer;
    bound_decisions integer;
    unmaterializable integer;
    male_without_profile integer;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text,0));
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_paid_gender_applications a WHERE a.request_id=p_request_id)
       OR p_bundle_version IS DISTINCT FROM (SELECT max(a.version) FROM public.analysis_order_audit_bundles a WHERE a.request_id=p_request_id)
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_NOT_APPLICABLE'; END IF;

    SELECT * INTO STRICT review FROM public.analysis_v2_paid_gender_reviews r
    WHERE r.request_id=p_request_id ORDER BY r.revision DESC LIMIT 1;
    IF (review.revision,review.bundle_version) IS DISTINCT FROM (p_revision,p_bundle_version) THEN
        RAISE EXCEPTION 'PAID_GENDER_REVIEW_STALE';
    END IF;

    SELECT CASE
        WHEN o.paid_at>=timestamptz '2026-12-02 20:47:48+09' AND o.paid_at<timestamptz '2026-12-02 20:47:49+09' THEN 88
        WHEN o.paid_at>=timestamptz '2026-12-05 13:36:49+09' AND o.paid_at<timestamptz '2026-12-05 13:36:50+09' THEN 89
    END INTO STRICT selected FROM public.earlybird_orders o
    WHERE o.result_request_id=p_request_id AND o.plan_id='basic' AND o.actual_amount_krw=3900;
    expected_floor := CASE selected WHEN 88 THEN 46 WHEN 89 THEN 49 END;
    IF expected_floor IS NULL OR p_floor IS DISTINCT FROM expected_floor
       OR selected IS DISTINCT FROM (SELECT sum(d.item_count) FROM public.analysis_v2_dag_batch_topology d
         WHERE (d.request_id,d.topology_kind)=(p_request_id,'profile'))
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_SCOPE_MISMATCH'; END IF;

    WITH outcomes AS MATERIALIZED (
        SELECT j.outcome, j.outcome->>'candidateId' AS candidate, j.outcome->>'instagramId' AS username, c.batch_key
        FROM public.analysis_v2_ai_scoring_stage_checkpoints c
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(c.payload->'outcomes') j(outcome)
        WHERE (c.request_id,c.stage_kind)=(p_request_id,'profile_ai_batch')
          AND EXISTS (SELECT FROM public.analysis_pipeline_jobs p
              WHERE (p.request_id,p.job_key,p.status)=(c.request_id,'track:profile-ai:batch:'||c.batch_key,'completed'))
    ), roster AS MATERIALIZED (
        SELECT f.*, x.outcome,review.decisions->>f.candidate_id AS decision
        FROM public.admin_paid_gender_review_candidates_v1(p_request_id,p_bundle_version) a
        JOIN public.analysis_v2_candidate_feature_rows f ON (f.request_id,f.candidate_id)=(p_request_id,a.candidate_id)
        JOIN outcomes x ON (x.candidate,x.username,x.batch_key)=(f.candidate_id,f.instagram_id,f.batch)
    )
    SELECT (SELECT count(DISTINCT candidate_id) FROM roster),
        (SELECT count(*) FROM outcomes),
        (SELECT count(*) FROM pg_catalog.jsonb_object_keys(review.decisions)),
        count(*) FILTER (WHERE decision IS NOT NULL),
        count(*) FILTER (WHERE
            CASE WHEN decision IS NOT NULL THEN decision IN ('male','female')
                 ELSE terminal_classification IN ('verified_female','verified_non_female')
                   OR outcome->>'v29FeatureAdmission'='nonpersonal_or_official'
                   OR outcome->>'officialScreeningStatus'='corroborated_official' END),
        count(*) FILTER (WHERE decision IS NOT NULL AND (
            decision NOT IN ('male','female','unknown')
            OR pre_feature_admission IS NOT NULL
            OR (decision='female' AND terminal_classification<>'verified_female' AND (
                feature_operation_key IS NULL OR feature_result_hash IS NULL
                OR (outcome->>'featureOperationKey',outcome->>'featureResultHash')
                    IS DISTINCT FROM (feature_operation_key::text,feature_result_hash::text)
                OR jsonb_typeof(outcome->'feature'->'features') IS DISTINCT FROM 'object'
                OR NOT public.analysis_v2_result_valid_public_copy(outcome->'feature'->'features'->>'oneLineOverview',180)
            ))
            OR (decision='unknown' AND terminal_classification='verified_non_female' AND feature_operation_key IS NULL
                AND pre_feature_admission IS NULL)
        )),
        count(*) FILTER (WHERE decision='male' AND terminal_classification IN ('unavailable','media_unavailable'))
    INTO roster_count,outcomes_count,decisions_count,bound_decisions,result_count,unmaterializable,male_without_profile
    FROM roster;

    IF roster_count<>selected OR outcomes_count<>selected OR decisions_count=0 OR decisions_count<>bound_decisions
       OR unmaterializable<>0 OR result_count-male_without_profile<expected_floor
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE'; END IF;

    INSERT INTO public.analysis_v2_paid_gender_applications(request_id,revision,bundle_version,roster_size,minimum_determined,determined)
    VALUES (p_request_id,p_revision,p_bundle_version,selected,expected_floor,result_count);

    WITH approved AS MATERIALIZED (
        SELECT j.outcome->>'candidateId' AS id, j.outcome,
             review.decisions->>(j.outcome->>'candidateId') AS decision,
             j.outcome->'feature'->'features' AS features
        FROM public.analysis_v2_ai_scoring_stage_checkpoints c
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(c.payload->'outcomes') j(outcome)
        WHERE (c.request_id,c.stage_kind)=(p_request_id,'profile_ai_batch')
          AND review.decisions ? (j.outcome->>'candidateId')
    )
    UPDATE public.analysis_v2_candidate_feature_rows f
    SET terminal_classification=CASE a.decision
           WHEN 'female' THEN 'verified_female' WHEN 'male' THEN 'verified_non_female'
           WHEN 'unknown' THEN CASE WHEN f.terminal_classification IN ('unavailable','media_unavailable')
               THEN f.terminal_classification ELSE 'unresolved' END END,
        classification_source='manual_review',
        appearance_grade=CASE WHEN a.decision='female' THEN coalesce(f.appearance_grade,(a.features->>'appearanceGrade')::smallint) END,
        exposure_score=CASE WHEN a.decision='female' THEN coalesce(f.exposure_score,(a.features->>'exposureScore')::smallint) END,
        is_business_account=CASE WHEN a.decision='female' THEN coalesce(f.is_business_account,
          coalesce((a.outcome->>'accountContextOverride') IN ('individual_creator','official_group_or_brand'),false)) END,
        feature_partner_evidence_strong=CASE WHEN a.decision='female' THEN coalesce(f.feature_partner_evidence_strong,
          coalesce(a.features->>'partnerExclusionContext'='none' AND
             (a.features->>'marriageEvidence'='strong' OR a.features->>'partnerEvidence'='strong'),false)) END,
        one_line_overview=CASE WHEN a.decision='female' THEN coalesce(f.one_line_overview,a.features->>'oneLineOverview') END
    FROM approved a WHERE (f.request_id,f.candidate_id)=(p_request_id,a.id)
      AND NOT (a.decision='male' AND f.terminal_classification IN ('unavailable','media_unavailable'));

    RETURN result_count;
END;
$$;

-- The report counts a human-confirmed man even if collection failed. Retain
-- that row's failure provenance for finalization, which checks the fetch receipt.
DO $migration$
DECLARE
    definition text := pg_catalog.pg_get_functiondef('public.analysis_v2_populate_result_gender_stats()'::regprocedure);
    anchor constant text := 'FROM public.analysis_v2_candidate_feature_rows AS feature';
    projection constant text := $projection$FROM (
        SELECT CASE
            WHEN raw.terminal_classification IN ('unavailable','media_unavailable')
                AND review.decisions->>raw.candidate_id='male' THEN 'verified_non_female'
            ELSE raw.terminal_classification END AS terminal_classification,
            raw.request_id
        FROM public.analysis_v2_candidate_feature_rows raw
        LEFT JOIN public.analysis_v2_paid_gender_applications applied ON applied.request_id=raw.request_id
        LEFT JOIN public.analysis_v2_paid_gender_reviews review
          ON (review.request_id,review.revision)=(applied.request_id,applied.revision)
        WHERE raw.request_id=NEW.request_id
    ) AS feature$projection$;
BEGIN
    IF cardinality(string_to_array(definition,anchor))<>2 THEN
        RAISE EXCEPTION 'PAID_GENDER_RESULT_STATS_CONTRACT_DRIFT';
    END IF;
    EXECUTE replace(definition,anchor,projection);
END;
$migration$;

CREATE FUNCTION public.analysis_v2_paid_gender_review_for_batch(p_request_id uuid,p_envelope jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT p_envelope || coalesce((
        SELECT jsonb_build_object('paidGenderReview',jsonb_build_object(
            'rosterSize',a.roster_size,'minimumDetermined',a.minimum_determined,
            'decisions',coalesce((SELECT jsonb_object_agg(d.key,d.value)
                FROM jsonb_each(r.decisions) d
                WHERE EXISTS (SELECT FROM jsonb_array_elements(p_envelope->'payload'->'outcomes') o
                    WHERE o->>'candidateId'=d.key)), '{}'::jsonb)
        ))
        FROM public.analysis_v2_paid_gender_applications a
        JOIN public.analysis_v2_paid_gender_reviews r ON (r.request_id,r.revision,r.bundle_version)=(a.request_id,a.revision,a.bundle_version)
        JOIN public.earlybird_orders o ON o.result_request_id=a.request_id
        JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,a.request_id)
        WHERE a.request_id=p_request_id AND o.status='analysis_in_progress' AND f.status='analysis_in_progress'
    ), '{}'::jsonb);
$$;

REVOKE ALL ON FUNCTION public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer),
    public.analysis_v2_paid_gender_review_for_batch(uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    definition text := pg_catalog.pg_get_functiondef('public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)'::regprocedure);
    anchor constant text := 'public.analysis_v2_ai_scoring_stage_envelope(checkpoint)';
BEGIN
    IF cardinality(string_to_array(definition,anchor))<>2
       OR (strpos(definition,'analysis_v2_assert_scoring_read_job_fence')=0
           AND strpos(definition,'analysis_v2_assert_result_job_fence')=0)
       OR strpos(definition,'analysis_v2_assert_ai_scoring_stage_consumer')=0
    THEN RAISE EXCEPTION 'PAID_GENDER_PROFILE_READER_CONTRACT_DRIFT'; END IF;
    EXECUTE replace(definition,anchor,'public.analysis_v2_paid_gender_review_for_batch(p_request_id,'||anchor||')');
END;
$migration$;

COMMIT;
