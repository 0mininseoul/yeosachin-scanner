BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

-- Account deletion could never purge a buyer with an order. Two things stopped it:
-- 1. The buyer phone snapshot on an order was immutable, so erasing the phone raised
--    EARLYBIRD_BUYER_MATCH_SNAPSHOT_IMMUTABLE and rolled the whole purge back.
-- 2. Vercel holds only a read credential for result images, so deleting them there failed.
--    The paid worker, which holds the write credential, already drains the purge outbox.

-- An account deletion may erase the phone, and only into the empty legacy shape.
-- finalize_account_deletion_database_v* moves the job to objects_purged first, in the same
-- transaction, and only the service role can write deletion jobs.
CREATE OR REPLACE FUNCTION public.protect_earlybird_order_buyer_match_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF OLD.buyer_match_policy IS NOT DISTINCT FROM NEW.buyer_match_policy
       AND OLD.expected_buyer_phone_number_normalized
            IS NOT DISTINCT FROM NEW.expected_buyer_phone_number_normalized
       AND OLD.expected_buyer_phone_verification_source
            IS NOT DISTINCT FROM NEW.expected_buyer_phone_verification_source
       AND OLD.expected_buyer_phone_verified_at
            IS NOT DISTINCT FROM NEW.expected_buyer_phone_verified_at THEN
        RETURN NEW;
    END IF;
    IF NEW.buyer_match_policy = 'legacy_email'
       AND NEW.expected_buyer_phone_number_normalized IS NULL
       AND NEW.expected_buyer_phone_verification_source IS NULL
       AND NEW.expected_buyer_phone_verified_at IS NULL
       AND NEW.disclosure_text = 'retained_order_ledger'
       AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id
       AND EXISTS (
           SELECT 1
           FROM public.account_deletion_jobs AS job
           WHERE job.account_id = NEW.user_id AND job.state = 'objects_purged'
       ) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'EARLYBIRD_BUYER_MATCH_SNAPSHOT_IMMUTABLE';
END;
$$;
REVOKE ALL ON FUNCTION public.protect_earlybird_order_buyer_match_snapshot()
    FROM PUBLIC, anon, authenticated, service_role;

-- Same purge as v1, except that result images are queued for the paid worker in this
-- transaction instead of being deleted by the caller first, and a running analysis is
-- left to finish so it cannot write results after the purge.
CREATE FUNCTION public.finalize_account_deletion_database_v2(p_account_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_job public.account_deletion_jobs%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
    SELECT * INTO v_job
    FROM public.account_deletion_jobs AS job
    WHERE job.account_id = p_account_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING MESSAGE = 'ACCOUNT_DELETION_JOB_NOT_FOUND', ERRCODE = 'P0001';
    END IF;
    IF v_job.state IN ('database_purged', 'completed') THEN
        RETURN pg_catalog.jsonb_build_object('state', v_job.state);
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.analysis_requests AS request
        WHERE request.user_id = p_account_id AND request.status IN ('pending', 'processing')
    ) THEN
        RAISE EXCEPTION USING MESSAGE = 'ACCOUNT_DELETION_ANALYSIS_ACTIVE', ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.analysis_v2_result_image_purge_outbox (
        object_key, request_id, kind, candidate_locator, reason
    )
    SELECT image_object.object_key, image_object.request_id,
        image_object.kind, image_object.candidate_locator, 'owner_delete'
    FROM public.analysis_v2_result_image_objects AS image_object
    JOIN public.analysis_requests AS request ON request.id = image_object.request_id
    WHERE request.user_id = p_account_id AND image_object.object_key IS NOT NULL
    ON CONFLICT (object_key) DO NOTHING;

    UPDATE public.account_deletion_jobs SET state = 'objects_purged', objects_purged_at = v_now, updated_at = v_now
    WHERE account_id = p_account_id AND state = 'requested';

    DELETE FROM public.analysis_result_share_observations AS observation
    USING public.analysis_requests AS request
    WHERE observation.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_results AS result
    USING public.analysis_requests AS request
    WHERE result.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.private_accounts AS private_account
    USING public.analysis_requests AS request
    WHERE private_account.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_ai_result_checkpoints AS checkpoint
    USING public.analysis_requests AS request
    WHERE checkpoint.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_private_name_manifests AS manifest
    USING public.analysis_requests AS request
    WHERE manifest.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_narrative_manifests AS manifest
    USING public.analysis_requests AS request
    WHERE manifest.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_score_audit_intents AS audit
    USING public.analysis_requests AS request
    WHERE audit.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_score_audit_sources AS audit
    USING public.analysis_requests AS request
    WHERE audit.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_score_audit_scan_locators AS audit
    USING public.analysis_requests AS request
    WHERE audit.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_result_coverage_telemetry AS telemetry
    USING public.analysis_requests AS request
    WHERE telemetry.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_result_summaries AS summary
    USING public.analysis_requests AS request
    WHERE summary.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_result_image_objects AS image_object
    USING public.analysis_requests AS request
    WHERE image_object.request_id = request.id AND request.user_id = p_account_id;
    DELETE FROM public.analysis_v2_result_image_manifests AS manifest
    USING public.analysis_requests AS request
    WHERE manifest.request_id = request.id AND request.user_id = p_account_id;

    UPDATE public.analysis_requests AS request
    SET target_instagram_id = 'deleted', share_enabled = FALSE, share_token = NULL,
        step_data = '{}'::JSONB, gender_stats = '{}'::JSONB,
        error_message = NULL, progress_step = NULL
    WHERE request.user_id = p_account_id;

    UPDATE public.analysis_preflights AS preflight
    SET target_instagram_id = 'deleted', target_full_name = NULL, target_bio = NULL,
        target_profile_image_url = NULL, excluded_instagram_id = NULL,
        exclusion_decision = 'skip', pii_scrubbed_at = COALESCE(preflight.pii_scrubbed_at, v_now)
    WHERE preflight.user_id = p_account_id;

    UPDATE public.earlybird_orders AS earlybird_order
    SET target_instagram_id = 'deleted', target_followers_count = 0, target_following_count = 0,
        exclusion_decision = 'skip', excluded_instagram_id = NULL,
        expected_buyer_phone_number_normalized = NULL,
        expected_buyer_phone_verification_source = NULL,
        expected_buyer_phone_verified_at = NULL,
        buyer_match_policy = 'legacy_email', groble_buyer_email = NULL,
        groble_buyer_phone_number = NULL, groble_buyer_display_name = NULL,
        disclosure_text = 'retained_order_ledger', result_request_id = NULL,
        updated_at = v_now
    WHERE earlybird_order.user_id = p_account_id;

    DELETE FROM public.earlybird_waitlist AS waitlist WHERE waitlist.user_id = p_account_id;

    UPDATE public.users AS account
    SET email = 'retired+' || pg_catalog.replace(account.id::TEXT, '-', '') || '@deleted.invalid',
        provider = 'retired', analysis_count = 0, name = NULL, nickname = NULL,
        profile_image = NULL, phone_number = NULL, phone_number_normalized = NULL,
        phone_number_verification_source = NULL, phone_number_verified_at = NULL,
        gender = NULL, birthyear = NULL, updated_at = v_now
    WHERE account.id = p_account_id AND account.lifecycle = 'retired';

    UPDATE public.account_deletion_jobs
    SET state = 'database_purged', objects_purged_at = COALESCE(objects_purged_at, v_now),
        database_purged_at = v_now, updated_at = v_now
    WHERE account_id = p_account_id;
    RETURN pg_catalog.jsonb_build_object('state', 'database_purged');
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_account_deletion_database_v2(UUID)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_account_deletion_database_v2(UUID) TO service_role;

COMMIT;
