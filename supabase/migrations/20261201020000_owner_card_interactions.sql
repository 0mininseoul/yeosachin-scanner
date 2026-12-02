-- Keep display data on the existing owner report's retention and deletion lifecycle.
ALTER TABLE public.analysis_v2_owner_report_details ADD COLUMN card_activity jsonb;

CREATE FUNCTION public.analysis_owner_comment_text(body text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = '' AS $$
DECLARE cleaned text := btrim(body); normalized text := normalize(cleaned, NFKC);
BEGIN
    -- Preserve the original spelling and emoji when no redaction is needed.
    IF normalized ~* '(@|https?://|www\.|[[:alnum:]-]+\.[a-z]{2,}|[0-9][0-9 ()+.\-]{5,}[0-9])' THEN
        cleaned := regexp_replace(normalized, '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]+', '[이메일]', 'gi');
        cleaned := regexp_replace(cleaned, '(https?://|www\.)[^[:space:]]+|[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(/[^[:space:]]*)?', '[링크]', 'gi');
        cleaned := regexp_replace(cleaned, '@[a-zA-Z0-9._]+', '[계정]', 'g');
        cleaned := regexp_replace(cleaned, '\+?[0-9][0-9 ().-]{5,}[0-9]', '[연락처]', 'g');
    END IF;
    RETURN nullif(btrim(regexp_replace(cleaned, U&'[[:cntrl:]\202A-\202E\2066-\2069]', ' ', 'g')), '');
END;
$$;
REVOKE ALL ON FUNCTION public.analysis_owner_comment_text(text) FROM PUBLIC, anon, authenticated, service_role;

-- Called once on completion, before the collector's working set is purged.
-- Only the one historically approved report uses its directly bound audit version.
CREATE FUNCTION public.analysis_owner_card_activity(req uuid, audit_version integer DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH featured AS (
        SELECT candidate_id, instagram_id FROM public.analysis_v2_female_results
        WHERE request_id = req AND analysis_depth = 'narrative' AND featured_rank BETWEEN 1 AND 3
    ), evidence AS (
        SELECT f.candidate_id, i.ordinal, i.post_id, i.signal, i.comment_text, i.occurred_at
        FROM featured f JOIN public.analysis_target_interactors i ON i.actor_username = f.instagram_id
        WHERE audit_version IS NULL AND i.request_id = req AND i.job_key = 'track:target-evidence:collect'
        UNION ALL
        SELECT f.candidate_id, i.ordinal, i.source_post_id, i.signal, i.comment_text, i.occurred_at
        FROM featured f JOIN public.analysis_order_audit_interactions i
          ON i.username = f.instagram_id AND i.candidate_id = f.candidate_id
        WHERE i.request_id = req AND i.version = audit_version AND i.signal IN ('target_post_comment', 'target_post_like')
    ), counts AS (
        SELECT candidate_id,
            jsonb_agg(public.analysis_owner_comment_text(comment_text) ORDER BY ordinal)
                FILTER (WHERE signal = 'target_post_comment') AS comments,
            count(DISTINCT post_id) FILTER (WHERE signal = 'target_post_comment') AS comment_posts,
            count(DISTINCT post_id) FILTER (WHERE signal = 'target_post_like') AS liked_posts,
            max((occurred_at::timestamptz AT TIME ZONE 'Asia/Seoul')::date) FILTER (WHERE signal = 'target_post_comment')
              - min((occurred_at::timestamptz AT TIME ZONE 'Asia/Seoul')::date) FILTER (WHERE signal = 'target_post_comment') AS span_days
        FROM evidence GROUP BY candidate_id
    ), scope AS (
        SELECT jsonb_array_length(m.liker_source->'coverage') AS post_count
        FROM public.analysis_v2_target_evidence_manifests m
        WHERE audit_version IS NULL AND m.request_id = req AND m.job_key = 'track:target-evidence:collect'
    )
    SELECT coalesce(jsonb_object_agg(f.candidate_id, jsonb_build_object(
        'comments', coalesce(c.comments, '[]'::jsonb), 'commentPosts', coalesce(c.comment_posts, 0),
        'spanDays', c.span_days, 'likedPosts', coalesce(c.liked_posts, 0), 'likeScope', (SELECT post_count FROM scope)
    )), '{}'::jsonb) FROM featured f LEFT JOIN counts c USING (candidate_id)
$$;
REVOKE ALL ON FUNCTION public.analysis_owner_card_activity(uuid,integer) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.capture_analysis_owner_card_activity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    NEW.card_activity := public.analysis_owner_card_activity(NEW.request_id);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_analysis_owner_card_activity() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER capture_analysis_owner_card_activity BEFORE INSERT ON public.analysis_v2_owner_report_details
FOR EACH ROW EXECUTE FUNCTION public.capture_analysis_owner_card_activity();

WITH signed AS (
    SELECT o.result_request_id AS request_id
    FROM public.earlybird_orders o JOIN public.analysis_requests r ON r.id = o.result_request_id AND r.user_id = o.user_id
    WHERE o.target_instagram_id = 'yo0orami' AND o.plan_id = 'plus' AND o.operator_paid_checkout_pilot
      AND o.expected_amount_krw = 10900 AND o.actual_amount_krw = 0 AND o.status = 'completed' AND r.status = 'completed'
      AND o.disclosure_version = 'earlybird-auto-email-v4' AND o.disclosure_accepted_at IS NOT NULL
      AND EXISTS (
          SELECT 1 FROM public.earlybird_webhook_events e
          WHERE e.order_id = o.id AND e.payment_id = o.payment_id AND e.product_id = o.expected_groble_product_id
            AND e.event_type = 'payment.completed' AND e.disposition = 'accepted' AND e.amount_krw = 0
      )
      AND EXISTS (
          SELECT 1 FROM public.earlybird_first15_canary_provider_rearms re
          JOIN public.analysis_preflights p ON p.id = re.rearmed_preflight_id
          WHERE re.order_id = o.id AND re.rearm_generation = 2 AND p.id = r.preflight_id AND p.consumed_request_id = r.id
      )
      AND o.paid_at >= timestamptz '2026-11-30 21:58:45+09' AND o.paid_at < timestamptz '2026-11-30 21:58:46+09'
), src AS (
    SELECT s.request_id, max(b.version) AS version FROM signed s
    JOIN public.analysis_order_audit_bundles b ON b.request_id = s.request_id
    WHERE (SELECT count(*) FROM signed) = 1 GROUP BY s.request_id
)
UPDATE public.analysis_v2_owner_report_details d SET card_activity = public.analysis_owner_card_activity(src.request_id, src.version)
FROM src WHERE d.request_id = src.request_id AND d.card_activity IS NULL;

-- The old web release keeps its original strict DTO during a rolling deploy.
CREATE FUNCTION public.load_analysis_v2_owner_report_page_v2(
    p_request_id uuid, p_user_id uuid, p_female_after_ordinal integer, p_female_after_candidate_id text,
    p_private_after_ordinal integer, p_private_after_candidate_id text, p_page_size integer
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE page jsonb; activity jsonb;
BEGIN
    page := public.load_analysis_v2_owner_report_page(p_request_id,p_user_id,p_female_after_ordinal,p_female_after_candidate_id,
        p_private_after_ordinal,p_private_after_candidate_id,p_page_size);
    IF page IS NULL THEN RETURN NULL; END IF;
    SELECT card_activity INTO activity FROM public.analysis_v2_owner_report_details WHERE request_id = p_request_id;
    IF activity IS NULL OR activity = '{}'::jsonb THEN RETURN page; END IF;
    RETURN jsonb_set(page, '{femaleAccounts}', coalesce((
        SELECT jsonb_agg(CASE WHEN entry#>>'{row,analysisDepth}' = 'narrative' AND activity ? (entry->>'candidateId')
            THEN jsonb_set(entry,'{row,ownerActivity}',activity->(entry->>'candidateId'))
            ELSE entry END ORDER BY pos)
        FROM jsonb_array_elements(page->'femaleAccounts') WITH ORDINALITY AS items(entry,pos)
    ), '[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public.load_analysis_v2_owner_report_page_v2(uuid,uuid,integer,text,integer,text,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_analysis_v2_owner_report_page_v2(uuid,uuid,integer,text,integer,text,integer) TO service_role;
