-- Preserve the provider count before the profile checkpoint's post limit.
-- Replace in place so existing CHECK constraints retain the validator's OID.
DO $migration$
DECLARE
    original text := pg_get_functiondef('public.analysis_v2_valid_profile_snapshot(jsonb)'::regprocedure);
    updated text;
BEGIN
    updated := replace(original, 'AND public.analysis_v2_valid_profile_snapshot_without_hidden_counts(',
        $new$AND (NOT p_profile ? 'returnedPostCount' OR (
            jsonb_typeof(p_profile->'returnedPostCount') = 'number'
            AND p_profile->>'returnedPostCount' ~ '^[0-9]{1,10}$'
            AND p_profile->'returnedPostCount' <= '2000000000'::jsonb
        ))
    AND public.analysis_v2_valid_profile_snapshot_without_hidden_counts($new$);
    IF original = updated OR position($old$) - 'profilePicUrlHD'$old$ in updated) = 0 THEN
        RAISE EXCEPTION 'Unexpected profile validator definition';
    END IF;
    EXECUTE replace(updated, $old$) - 'profilePicUrlHD'$old$, $new$) - 'profilePicUrlHD' - 'returnedPostCount'$new$);
END
$migration$;

ALTER TABLE public.analysis_v2_candidate_feature_rows ADD COLUMN resolver_audit jsonb;
ALTER TABLE public.analysis_order_audit_candidates ADD COLUMN resolver_audit jsonb;

CREATE FUNCTION public.analysis_v2_valid_resolver_audit(a jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
    SELECT jsonb_typeof(a) = 'object'
        AND a ?& ARRAY['skipReason','reportedPosts','returnedPosts','selectedFeedImages','usableFeedImages']
        AND a - ARRAY['skipReason','reportedPosts','returnedPosts','selectedFeedImages','usableFeedImages'] = '{}'::jsonb
        AND (a->'skipReason' = 'null'::jsonb OR a->>'skipReason' IN (
            'disabled','profile_unavailable','private_profile','triage_media_unavailable',
            'feature_media_unavailable','triage_response_unavailable','feature_response_unavailable',
            'already_verified','official_or_group','uncertain_or_absent','insufficient_media',
            'capacity_skipped','deferred_to_final_pass','dispatch_interrupted'))
        AND NOT EXISTS (
            SELECT 1 FROM unnest(ARRAY['reportedPosts','returnedPosts']) AS k
            WHERE a->k <> 'null'::jsonb AND (jsonb_typeof(a->k) <> 'number'
                OR a->>k !~ '^[0-9]{1,10}$' OR a->k > '2000000000'::jsonb)
        )
        AND NOT EXISTS (
            SELECT 1 FROM unnest(ARRAY['selectedFeedImages','usableFeedImages']) AS k
            WHERE jsonb_typeof(a->k) <> 'number' OR a->>k !~ '^(10|[0-9])$'
        )
        AND a->'usableFeedImages' <= a->'selectedFeedImages';
$$;
REVOKE ALL ON FUNCTION public.analysis_v2_valid_resolver_audit(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Keep observational counts outside the model/result fingerprint. The existing
-- fenced checkpoint still validates and writes the authoritative feature rows.
CREATE OR REPLACE FUNCTION public.checkpoint_analysis_v2_candidate_features(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text,
    p_batch integer, p_analyzed_count integer, p_rows jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    feature_rows jsonb;
    receipt jsonb;
BEGIN
    IF jsonb_typeof(p_rows) = 'array' AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_rows) AS r WHERE r ? 'resolverAudit'
    ) THEN
        IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) AS r
            WHERE r ? 'resolverAudit' AND public.analysis_v2_valid_resolver_audit(r->'resolverAudit') IS NOT TRUE) THEN
            RAISE EXCEPTION 'ANALYSIS_V2_RESOLVER_AUDIT_INVALID';
        END IF;
        SELECT jsonb_agg(r.value - 'resolverAudit' ORDER BY r.ordinality) INTO feature_rows
        FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS r(value, ordinality);
    END IF;
    receipt := public.analysis_v2_checkpoint_candidate_features_complete(
        p_request_id, p_job_key, p_claim_token, p_job_input_hash, p_batch,
        p_analyzed_count, coalesce(feature_rows, p_rows)
    );
    IF feature_rows IS NOT NULL THEN
        UPDATE public.analysis_v2_candidate_feature_rows AS f
        SET resolver_audit = r->'resolverAudit'
        FROM jsonb_array_elements(p_rows) AS r
        WHERE r ? 'resolverAudit' AND f.request_id = p_request_id AND f.batch = p_batch
            AND f.candidate_id = r->>'candidateId' AND f.resolver_audit IS NULL;
    END IF;
    RETURN receipt;
END;
$$;

-- Both branches are needed: take a fresh snapshot, or copy the previous
-- immutable audit version after the source data has been purged.
DO $migration$
DECLARE
    assembly text := pg_get_functiondef('public.assemble_analysis_order_audit_bundle(uuid)'::regprocedure);
    reader text := pg_get_functiondef('public.load_analysis_order_audit_bundle(uuid,text,integer,integer,text)'::regprocedure);
    insertion text := E'partner_safety_operation_key, partner_safety_result_hash\n        )';
    reused text := 'candidate.partner_safety_operation_key, candidate.partner_safety_result_hash';
    fresh text := 'score.partner_safety_operation_key, score.partner_safety_result_hash';
    gender_branch text := E'ELSIF v_section = ''gender'' THEN\n            SELECT COALESCE(pg_catalog.jsonb_agg(';
BEGIN
    IF cardinality(string_to_array(assembly, insertion)) <> 3
        OR cardinality(string_to_array(assembly, reused)) <> 2
        OR cardinality(string_to_array(assembly, fresh)) <> 2
        OR cardinality(string_to_array(reader, gender_branch)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected order audit projections';
    END IF;
    assembly := replace(assembly, insertion, E'partner_safety_operation_key, partner_safety_result_hash, resolver_audit\n        )');
    assembly := replace(assembly, reused, reused || ', candidate.resolver_audit');
    assembly := replace(assembly, fresh, fresh || $new$, CASE
        WHEN feature.gender_resolution_status = 'ready_applied' THEN
            jsonb_set(feature.resolver_audit, '{skipReason}', 'null'::jsonb)
        ELSE feature.resolver_audit END$new$);
    EXECUTE assembly;
    -- Preserve the response shape for pre-upgrade audit versions.
    EXECUTE replace(reader, gender_branch, gender_branch || $new$
                CASE WHEN page.resolver_audit IS NULL THEN '{}'::jsonb
                     ELSE jsonb_build_object('resolverAudit', page.resolver_audit) END ||$new$);
END
$migration$;
