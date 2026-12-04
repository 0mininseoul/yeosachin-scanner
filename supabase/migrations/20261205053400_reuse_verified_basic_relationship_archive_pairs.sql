BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- Match by the original signed order binding independently of the archive
-- availability. A missing archive cannot reopen the paid collection path.
CREATE FUNCTION public.earlybird_basic_retained_archive_batch_scope(p_request uuid)
RETURNS TABLE(order_id uuid, followers integer, following integer, old_task_sha text, ledger_sha text, target_sha text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT paid.id, evidence.followers, evidence.following, evidence.old_task_sha,
           evidence.ledger_sha, evidence.target_sha
    FROM public.earlybird_orders paid
    JOIN public.analysis_requests request ON (request.id,request.user_id)=(paid.result_request_id,paid.user_id)
    JOIN (VALUES
        (timestamptz '2026-12-03 12:30:36.161169+09',83,136,83,136,
         '3431185e3b4e3bac29e73b562f888c23296c25fd8008b51f43debced44293217','64d71cd97d808199e3fd72a4297a3b6ce8cc7008f7ef35c2d9eed968d4e2f51d','c5ebdb52c2c71a430a2985a0fde209c7af64abeabe1bd393db5e8ae093ed7221'),
        (timestamptz '2026-12-03 13:57:33.678738+09',263,375,263,375,
         'c9cd2cfca737304f14672907559dd6b563f8b0f0119a9d4e7565c38d9a1b4777','284b4e98a67899cef35c77e2b80e5c87f45bf1cb1d86959748847e358c752d1c','eaf26e8fb50629275401bf35d6d41c020776237beb269a4e3b8646587bd4fd0a')
    ) evidence(paid_at,checkout_followers,checkout_following,followers,following,old_task_sha,ledger_sha,target_sha)
      ON (paid.paid_at,paid.target_followers_count,paid.target_following_count)
         =(evidence.paid_at,evidence.checkout_followers,evidence.checkout_following)
    WHERE request.id=p_request AND request.idempotency_key='earlybird:'||paid.id::text
      AND (paid.plan_id,paid.actual_amount_krw)=('basic',3900);
$$;

CREATE FUNCTION public.earlybird_basic_retained_archive_batch_bindings(p_request uuid)
RETURNS TABLE(side text,declared integer,collected integer,receipt text,membership text,operation_key text,input_hash text)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT source.side,source.declared,source.collected,source.receipt,source.membership,destination.operation_key,destination.input_hash
    FROM public.earlybird_basic_retained_archive_batch_scope(p_request) scope
    JOIN public.earlybird_orders paid ON paid.id=scope.order_id
    JOIN (VALUES
        (83,'followers',83,82,'a640fba53cdaf52fd20d63344499be59e98e655e7e82a96d0433993a5de04ab0',
         '4490b49944f56c553d46b6c79121e9a8d5d8d56a810b4332fa11ea526d546270',0.07055,0.0533),
        (83,'following',136,132,'eb8c96d8feee5599587ae507d2697d56a7f625acac50332c7714b14e49be9f4f',
         'abd02b54c6b1bcc72fa7754073bb7fda52ffd3322b975c7a4494a74dda3fb9b0',0.1156,0.0858),
        (263,'followers',263,258,'0514fea20a2cacd84af8b416bed9e4a863ca4694426ebbc04af1680094ef3a21',
         'f3e89e63b7af82b5cbbb7441ac712c205dd1e48281eaf348afb5fcd739334a25',0.22355,0.1677),
        (263,'following',375,368,'4e03947d29c499cbcd7521213d106d8193d5b19acbee5f3e0d5b0d4d284bd3ac',
         '58eba43e30275810120e8dbaaa9a054cff6083632d75e0e11c28cf726c792115',0.31875,0.2392)
    ) source(family,side,declared,collected,receipt,membership,cap,actual) ON source.family=scope.followers
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        paid.target_instagram_id,source.side,source.declared,'basic',NULL) origin
    CROSS JOIN LATERAL public.earlybird_following_recovery_provider_key(
        paid.target_instagram_id,source.side,source.declared,'basic','relationship-paid-retained-tolerance-v1') destination
    JOIN public.analysis_v2_provider_runs run
      ON (run.request_id,run.job_key,run.operation_key,run.input_hash)
         =(p_request,'track:relationships:collect',origin.operation_key,origin.input_hash)
    WHERE (run.status,run.logical_provider,run.actor_id,run.credential_slot,run.max_charge_usd,run.actual_usage_usd)
       =('succeeded','apify','scraping_solutions/instagram-scraper-followers-following-no-cookies','secondary',source.cap,source.actual)
      AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
      AND encode(sha256(convert_to(run.run_id,'UTF8')),'hex')=source.receipt;
$$;

CREATE FUNCTION public.earlybird_basic_retained_archive_batch_authorized(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' SET TimeZone = 'UTC' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_basic_retained_archive_batch_scope(p_request) scope
        JOIN public.earlybird_orders paid ON paid.id=scope.order_id
        JOIN public.users buyer ON (buyer.id,buyer.lifecycle)=(paid.user_id,'active')
        JOIN auth.users identity ON identity.id=buyer.id AND identity.deleted_at IS NULL
        JOIN public.earlybird_fulfillments fulfillment ON (fulfillment.order_id,fulfillment.request_id)=(paid.id,p_request)
        JOIN public.analysis_requests request ON (request.id,request.user_id,request.preflight_id)
             =(fulfillment.request_id,paid.user_id,paid.preflight_id)
        JOIN public.analysis_preflights preflight ON (preflight.id,preflight.user_id,preflight.consumed_request_id)
             =(request.preflight_id,paid.user_id,request.id)
        JOIN public.analysis_pipeline_jobs relationships
          ON (relationships.request_id,relationships.job_key)=(request.id,'track:relationships:collect')
        JOIN public.analysis_pipeline_jobs target ON (target.request_id,target.job_key,target.status)
             =(request.id,'track:target-evidence:collect','completed')
        JOIN public.analysis_v2_target_evidence_manifests evidence
          ON (evidence.request_id,evidence.job_key,evidence.result_hash)=(target.request_id,target.job_key,scope.target_sha)
        JOIN public.maintenance_jobs marker ON (marker.kind,marker.state,marker.target_key_hash)
             =('rearm','succeeded',encode(sha256(convert_to('paid_basic_retained_archive_batch:'||request.id::text,'UTF8')),'hex'))
        WHERE paid.status='analysis_in_progress' AND paid.seller_reference_confirmed_at IS NOT NULL
          AND paid.actual_groble_product_id=paid.expected_groble_product_id
          AND paid.concierge_apify_credential_slot='secondary' AND NOT paid.operator_paid_checkout_pilot
          AND fulfillment.status='analysis_in_progress' AND fulfillment.capacity_acquired_at IS NOT NULL
          AND fulfillment.capacity_queued_at=paid.paid_at
          AND (request.status,request.pipeline_version,request.plan_access_mode_snapshot,
               request.selected_plan_id_snapshot,request.relationship_coverage_policy)
              =('processing','v2','production','basic','allow_missing_10_v1')
          AND (preflight.status,preflight.admission_status,preflight.admission_selected_plan_id,
               preflight.admission_target_followers_count,preflight.admission_target_following_count)
              =('consumed','ready','basic',scope.followers,scope.following)
          AND preflight.pii_scrubbed_at IS NULL
          AND (request.target_instagram_id,preflight.target_instagram_id,evidence.target_username)
              =(paid.target_instagram_id,paid.target_instagram_id,paid.target_instagram_id)
          AND request.exclusion_decision_snapshot=paid.exclusion_decision AND preflight.exclusion_decision=paid.exclusion_decision
          AND request.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id
          AND preflight.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id
          AND evidence.excluded_username IS NOT DISTINCT FROM paid.excluded_instagram_id
          AND evidence.frozen_at IS NOT NULL
          AND (relationships.dispatch_generation,relationships.dispatch_workload_role,relationships.dispatch_contract_version)
              =(2,'paid',2)
          AND (marker.payload->>'archive_operation',marker.payload->>'old_generation',marker.payload->>'old_task_sha256')
              =('paid_basic_retained_archive_batch','1',scope.old_task_sha)
          AND marker.content_hash=encode(sha256(convert_to(marker.payload::text,'UTF8')),'hex')
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e
              WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
                    =(paid.id,paid.payment_id,paid.expected_groble_product_id,3900,'payment.completed','accepted'))
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id=paid.payment_id
              AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                   OR coalesce(e.refund_amount_krw,0)>0))
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id=paid.id AND e.expires_at>statement_timestamp())
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id OR e.request_id=request.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=request.id)
          AND (SELECT count(*) FROM public.earlybird_basic_retained_archive_batch_bindings(p_request))=2
          AND scope.ledger_sha=(
              SELECT encode(sha256(convert_to(string_agg(encode(sha256(convert_to(to_jsonb(run)::text,'UTF8')),'hex'),
                  chr(10) ORDER BY run.operation_key),'UTF8')),'hex')
              FROM public.analysis_v2_provider_runs run WHERE run.request_id=p_request
          )
    );
$$;

REVOKE ALL ON FUNCTION public.earlybird_basic_retained_archive_batch_scope(uuid),
    public.earlybird_basic_retained_archive_batch_bindings(uuid),
    public.earlybird_basic_retained_archive_batch_authorized(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Add the exact cases to the existing archive-only branch. Its checkpoint and
-- freeze guards verify the membership and new policy, and it forbids new runs.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.earlybird_basic_retained_tolerance_required(uuid)',
         $old$             AND j.dispatch_generation>=4
       );$old$,
         $new$             AND j.dispatch_generation>=4
       )
       OR EXISTS (
           SELECT FROM public.earlybird_basic_retained_archive_batch_scope(p_request) scope
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key)=(p_request,'track:relationships:collect')
           WHERE j.dispatch_generation>=2
       );$new$),
        ('public.earlybird_basic_retained_tolerance_bindings(uuid)',
         $old$      AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')=source.receipt;$old$,
         $new$      AND encode(sha256(convert_to(d.run_id,'UTF8')),'hex')=source.receipt
    UNION ALL SELECT * FROM public.earlybird_basic_retained_archive_batch_bindings(p_request);$new$),
        ('public.earlybird_basic_retained_tolerance_authorized(uuid)',
         $old$          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=p_request)
    );$old$,
         $new$          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries e WHERE e.request_id=p_request)
    )
    OR public.earlybird_basic_retained_archive_batch_authorized(p_request);$new$)
    ) AS patches(signature,original,replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.original))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_RETAINED_ARCHIVE_BATCH_ROUTINE_DRIFT %',patch.signature;
        END IF;
        EXECUTE replace(definition,patch.original,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
