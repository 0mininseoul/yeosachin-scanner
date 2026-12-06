BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

-- Withdrawal now erases only the member's name, phone number, email and profile photo.
-- Everything else stays: nickname, gender, birth year, signup source, analysis count,
-- analyses, results, result images, targets, preflights, the admin preflight log and orders
-- as they are.
-- begin_account_deletion_v1 still retires the account and turns share links off, and the
-- application still deletes the Auth user (its email, phone and Kakao identity).
--
-- Until now no account with an order could finish deletion: erasing the buyer phone on
-- an order hit the buyer-match guard (EARLYBIRD_BUYER_MATCH_SNAPSHOT_IMMUTABLE).

-- An account deletion may erase the order's buyer phone, and only into the empty legacy
-- shape. finalize_account_deletion_database_v2 moves the job to objects_purged first in
-- the same transaction, and only the service role can write deletion jobs.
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

    -- No result object is deleted any more; the step is recorded so the job keeps its shape.
    UPDATE public.account_deletion_jobs SET state = 'objects_purged', objects_purged_at = v_now, updated_at = v_now
    WHERE account_id = p_account_id AND state = 'requested';

    -- Buyer phone, email and name on orders. The order itself, its target and its result
    -- link stay. A verified phone cannot be kept without the number, so matching falls back
    -- to the legacy shape.
    UPDATE public.earlybird_orders AS earlybird_order
    SET expected_buyer_phone_number_normalized = NULL,
        expected_buyer_phone_verification_source = NULL,
        expected_buyer_phone_verified_at = NULL,
        buyer_match_policy = 'legacy_email', groble_buyer_email = NULL,
        groble_buyer_phone_number = NULL, groble_buyer_display_name = NULL,
        updated_at = v_now
    WHERE earlybird_order.user_id = p_account_id
      AND (
          earlybird_order.buyer_match_policy IS DISTINCT FROM 'legacy_email'
          OR earlybird_order.expected_buyer_phone_number_normalized IS NOT NULL
          OR earlybird_order.expected_buyer_phone_verification_source IS NOT NULL
          OR earlybird_order.expected_buyer_phone_verified_at IS NOT NULL
          OR earlybird_order.groble_buyer_email IS NOT NULL
          OR earlybird_order.groble_buyer_phone_number IS NOT NULL
          OR earlybird_order.groble_buyer_display_name IS NOT NULL
      );

    -- The sealed result-email address of the member's orders.
    DELETE FROM public.paid_result_email_recipients AS recipient
    USING public.earlybird_orders AS earlybird_order
    WHERE recipient.order_id = earlybird_order.id AND earlybird_order.user_id = p_account_id;

    UPDATE public.users AS account
    SET email = 'retired+' || pg_catalog.replace(account.id::TEXT, '-', '') || '@deleted.invalid',
        name = NULL, profile_image = NULL,
        phone_number = NULL, phone_number_normalized = NULL,
        phone_number_verification_source = NULL, phone_number_verified_at = NULL,
        updated_at = v_now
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

-- The application running before this release still calls v1. It follows the same policy;
-- the object-key proof no longer applies because no object is deleted.
CREATE OR REPLACE FUNCTION public.finalize_account_deletion_database_v1(
    p_account_id UUID,
    p_deleted_object_keys JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RETURN public.finalize_account_deletion_database_v2(p_account_id);
END;
$$;

-- The admin preflight log (landing_leads) stays linked to the member. Until now a trigger
-- cut the link when the account retired, so the member's preflights dropped out of their
-- admin record. Another account still cannot take these rows over:
-- claim_landing_lead_journey rejects rows already linked to a different account.
DROP TRIGGER IF EXISTS landing_leads_account_retirement_fence ON public.users;

-- Re-link the rows that earlier withdrawals cut, where the preflight still names its owner.
-- The original link time was not kept, so linked_at stays empty.
UPDATE public.landing_leads AS lead
SET auth_user_id = preflight.user_id,
    mapping_status = 'authenticated_user',
    mapping_source = 'preflight_v1'
FROM public.analysis_preflights AS preflight
JOIN public.account_deletion_jobs AS job ON job.account_id = preflight.user_id
WHERE lead.source_preflight_id = preflight.id
  AND lead.mapping_status = 'unlinked_after_deletion'
  AND lead.mapping_source = 'account_deletion_v1';

COMMIT;
