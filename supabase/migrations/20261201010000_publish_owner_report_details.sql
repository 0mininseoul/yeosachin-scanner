-- A small owner-only projection survives the normal purge with the report.
-- The shared report RPC and the immutable score/narrative records stay separate.
CREATE TABLE public.analysis_v2_owner_report_details (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_v2_result_summaries(request_id) ON DELETE CASCADE,
    target_name varchar(200),
    featured jsonb NOT NULL CHECK (jsonb_typeof(featured) = 'object')
);
ALTER TABLE public.analysis_v2_owner_report_details ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.analysis_v2_owner_report_details FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.analysis_owner_comment_excerpt(body text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
    SELECT CASE WHEN length(btrim(body)) BETWEEN 1 AND 40
        AND normalize(body, NFKC) !~ '[[:cntrl:][:digit:]@#/<>“”"]'
        AND normalize(body, NFKC) !~* '([[:alnum:]-]+\.[[:alpha:]]{2,}|https?:|www\.)'
        AND body !~ U&'[\200B-\200F\202A-\202E\2066-\2069]'
        AND btrim(body) ~ '[가-힣ㄱ-ㅎㅏ-ㅣa-zA-Z😀-🙏🌀-🫿♥❤]'
        THEN btrim(body) END
$$;
REVOKE ALL ON FUNCTION public.analysis_owner_comment_excerpt(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.capture_analysis_owner_report_details() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    INSERT INTO public.analysis_v2_owner_report_details(request_id, target_name, featured)
    SELECT s.request_id, coalesce(nullif(btrim(s.target_full_name), ''), (
        SELECT left(nullif(btrim(p.profile_snapshot->>'fullName'), ''), 200)
        FROM public.analysis_v2_profile_fetch_outcomes p
        WHERE p.request_id = s.request_id AND p.job_key = 'track:target-evidence:collect'
          AND p.username = s.target_instagram_id AND p.status = 'success'
          AND p.profile_snapshot->>'username' = s.target_instagram_id
        LIMIT 1
    )), coalesce((
        SELECT jsonb_object_agg(f.candidate_id, jsonb_build_object(
            'commented', i.commented, 'quote', i.quote,
            'liked', i.liked, 'likedBack', EXISTS (
                SELECT 1 FROM public.analysis_v2_reverse_like_rows r
                WHERE r.request_id = f.request_id AND r.candidate_id = f.candidate_id
                  AND r.reverse_like_status = 'observed' AND cardinality(r.evidence_ref_ids) > 0
            )))
        FROM public.analysis_v2_female_results f
        CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE signal = 'target_post_comment') > 0 AS commented,
                   count(*) FILTER (WHERE signal = 'target_post_like') > 0 AS liked,
                   (array_agg(public.analysis_owner_comment_excerpt(comment_text) ORDER BY ordinal)
                       FILTER (WHERE signal = 'target_post_comment'
                           AND public.analysis_owner_comment_excerpt(comment_text) IS NOT NULL))[1] AS quote
            FROM public.analysis_target_interactors
            WHERE request_id = f.request_id AND job_key = 'track:target-evidence:collect'
              AND actor_username = f.instagram_id AND signal IN ('target_post_comment', 'target_post_like')
        ) i
        WHERE f.request_id = s.request_id AND f.featured_rank BETWEEN 1 AND 3
          AND f.analysis_depth = 'narrative'
    ), '{}'::jsonb)
    FROM public.analysis_v2_result_summaries s WHERE s.request_id = NEW.request_id
    ON CONFLICT (request_id) DO NOTHING;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_analysis_owner_report_details() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER capture_analysis_owner_report_details AFTER INSERT ON public.analysis_progress_events
FOR EACH ROW WHEN (NEW.event_code = 'ANALYSIS_COMPLETED') EXECUTE FUNCTION public.capture_analysis_owner_report_details();

-- The one previously published QA report already purged its working set.
-- Tie its archived display name and short public comment excerpts to this exact paid event.
WITH source AS (
    SELECT o.result_request_id AS request_id, a.target_full_name AS archived_name
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id = o.result_request_id AND r.user_id = o.user_id AND r.status = 'completed'
    JOIN public.earlybird_first15_canary_provider_rearms re ON re.order_id = o.id AND re.rearmed_preflight_id = r.preflight_id
    JOIN public.analysis_preflights p ON p.id = re.profile_source_preflight_id AND p.user_id = r.user_id
    JOIN public.admin_preflight_screen_archive a ON a.preflight_id = p.id AND a.target_instagram_id = o.target_instagram_id
      AND (a.user_id IS NULL OR a.user_id = o.user_id)
    WHERE o.target_instagram_id = 'yo0orami' AND o.plan_id = 'plus' AND o.operator_paid_checkout_pilot
      AND o.actual_amount_krw = 0 AND o.status = 'completed'
      AND o.paid_at >= timestamptz '2026-11-30 21:58:45+09' AND o.paid_at < timestamptz '2026-11-30 21:58:46+09'
), scoped AS (
    SELECT * FROM source WHERE (SELECT count(*) FROM source) = 1
)
INSERT INTO public.analysis_v2_owner_report_details(request_id, target_name, featured)
SELECT s.request_id, CASE WHEN regexp_replace(normalize(s.archived_name, NFKC), '[^가-힣]', '', 'g') = '최요람'
                          THEN '최요람' ELSE s.archived_name END, coalesce((
    SELECT jsonb_object_agg(f.candidate_id, jsonb_build_object(
        'commented', i.commented, 'quote', i.quote, 'liked', i.liked, 'likedBack', i.liked_back))
    FROM public.analysis_v2_female_results f
    CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE signal = 'target_post_comment') > 0 AS commented,
               count(*) FILTER (WHERE signal = 'target_post_like') > 0 AS liked,
               count(*) FILTER (WHERE signal = 'candidate_post_like' AND reverse_like_status = 'observed') > 0 AS liked_back,
               (array_agg(public.analysis_owner_comment_excerpt(comment_text) ORDER BY ordinal)
                   FILTER (WHERE signal = 'target_post_comment'
                       AND public.analysis_owner_comment_excerpt(comment_text) IS NOT NULL))[1] AS quote
        FROM public.analysis_order_audit_interactions
        WHERE request_id = f.request_id AND username = f.instagram_id AND candidate_id = f.candidate_id
          AND version = (SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id = f.request_id)
    ) i
    WHERE f.request_id = s.request_id AND f.analysis_depth = 'narrative' AND f.featured_rank BETWEEN 1 AND 3
), '{}'::jsonb) FROM scoped s ON CONFLICT (request_id) DO NOTHING;

CREATE FUNCTION public.load_analysis_v2_owner_report_page(
    p_request_id uuid, p_user_id uuid, p_female_after_ordinal integer, p_female_after_candidate_id text,
    p_private_after_ordinal integer, p_private_after_candidate_id text, p_page_size integer
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE page jsonb; details public.analysis_v2_owner_report_details%ROWTYPE;
BEGIN
    page := public.load_analysis_v2_result_page(p_request_id, p_user_id, p_female_after_ordinal,
        p_female_after_candidate_id, p_private_after_ordinal, p_private_after_candidate_id, p_page_size);
    IF page IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO details FROM public.analysis_v2_owner_report_details WHERE request_id = p_request_id;
    IF NOT FOUND THEN RETURN page; END IF;
    IF nullif(btrim(page#>>'{summary,targetFullName}'), '') IS NULL AND details.target_name IS NOT NULL THEN
        page := jsonb_set(page, '{summary,targetFullName}', to_jsonb(details.target_name));
    END IF;
    RETURN jsonb_set(page, '{femaleAccounts}', coalesce((
        SELECT jsonb_agg(CASE WHEN entry#>>'{row,analysisDepth}' = 'narrative' AND details.featured ? (entry->>'candidateId')
            THEN jsonb_set(entry, '{row,ownerEvidence}', details.featured->(entry->>'candidateId'))
            ELSE entry END ORDER BY pos)
        FROM jsonb_array_elements(page->'femaleAccounts') WITH ORDINALITY AS items(entry, pos)
    ), '[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public.load_analysis_v2_owner_report_page(uuid,uuid,integer,text,integer,text,integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_owner_report_page(uuid,uuid,integer,text,integer,text,integer) TO service_role;
