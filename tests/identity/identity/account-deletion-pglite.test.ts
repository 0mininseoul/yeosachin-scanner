import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const migration = readFileSync(new URL(
    '../../../supabase/migrations/20260812140423_add_account_deletion_lifecycle.sql',
    import.meta.url,
), 'utf8');
const hotfixMigration = readFileSync(new URL(
    '../../../supabase/migrations/20260812153818_fix_account_deletion_preflight_scrub.sql',
    import.meta.url,
), 'utf8');
const adminWithdrawalLookupMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261204025231_add_admin_withdrawal_status_lookup.sql',
    import.meta.url,
), 'utf8');
const retainedRecordsMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261204030900_keep_withdrawn_order_request_links.sql',
    import.meta.url,
), 'utf8');
const withdrawnFilterMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261204040700_filter_admin_withdrawn_users.sql',
    import.meta.url,
), 'utf8');
const timelineMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261204050030_add_admin_order_timeline.sql',
    import.meta.url,
), 'utf8');
const finalFailureMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261130112800_read_paid_analysis_final_failures.sql',
    import.meta.url,
), 'utf8');
const timelineStatusMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261204172200_add_admin_order_status_timeline_events.sql',
    import.meta.url,
), 'utf8');
const precisionReviewHistoryMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261204220500_preserve_admin_order_precision_review.sql',
    import.meta.url,
), 'utf8');
const appendPrecisionReviewHistoryMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261205031000_append_admin_order_precision_review_history.sql',
    import.meta.url,
), 'utf8');
const bliteMigrationName = readdirSync(new URL('../../../supabase/migrations/', import.meta.url))
    .find(name => name.endsWith('_precheckout_blite_single_collection.sql'));
if (!bliteMigrationName) throw new Error('PRECHECKOUT_BLITE_MIGRATION_MISSING');
const bliteMigration = readFileSync(new URL(
    `../../../supabase/migrations/${bliteMigrationName}`,
    import.meta.url,
), 'utf8');
const groblePhoneMatching = readFileSync(new URL(
    '../../../supabase/migrations/20260719131000_add_groble_phone_matching.sql',
    import.meta.url,
), 'utf8');
const buyerMatchGuard = groblePhoneMatching.slice(
    groblePhoneMatching.indexOf('CREATE OR REPLACE FUNCTION public.protect_earlybird_order_buyer_match_snapshot()'),
    groblePhoneMatching.indexOf('EXECUTE FUNCTION public.protect_earlybird_order_buyer_match_snapshot();')
        + 'EXECUTE FUNCTION public.protect_earlybird_order_buyer_match_snapshot();'.length,
);
const landingJourneyMigration = readFileSync(new URL(
    '../../../supabase/migrations/20260909095950_add_landing_lead_journey_contract.sql',
    import.meta.url,
), 'utf8');
const sliceBetween = (source: string, start: string, end: string) =>
    source.slice(source.indexOf(start), source.indexOf(end));
// The retirement trigger that used to unlink the member's preflight log, exactly as deployed.
const landingRetirementFence = sliceBetween(
    landingJourneyMigration,
    'CREATE OR REPLACE FUNCTION public.unlink_landing_lead_journey_after_deletion(',
    'CREATE OR REPLACE FUNCTION public.load_landing_lead_admin_projection(',
) + sliceBetween(
    landingJourneyMigration,
    'CREATE OR REPLACE FUNCTION public.fence_landing_leads_on_account_retirement()',
    'REVOKE EXECUTE ON FUNCTION public.create_or_replay_landing_lead_capture',
);
const keepWithdrawnDataMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261206230000_keep_withdrawn_account_data_except_contacts.sql',
    import.meta.url,
), 'utf8');
const db = await PGlite.create({ extensions: { pgcrypto } });

const owner = '6d809496-1cb8-4e4f-a081-8efc14a7a64c';
const other = '7d809496-1cb8-4e4f-a081-8efc14a7a64c';
const ownerRequest = '8d809496-1cb8-4e4f-a081-8efc14a7a64c';
const otherRequest = '9d809496-1cb8-4e4f-a081-8efc14a7a64c';

await db.exec(`
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA extensions;
CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
CREATE OR REPLACE FUNCTION extensions.gen_random_uuid() RETURNS uuid LANGUAGE sql AS $$
    SELECT '40000000-0000-4000-8000-000000000001'::uuid
$$;
CREATE TABLE public.users (
 id uuid primary key, email text not null unique, provider text not null, analysis_count int default 0,
 is_paid_user boolean default false, is_unlimited boolean default false, created_at timestamptz default now(),
 updated_at timestamptz default now(), name text, nickname text, profile_image text, phone_number text,
 phone_number_normalized text, phone_number_verification_source text, phone_number_verified_at timestamptz,
 gender text, birthyear text, signup_attribution_label text, account_class text not null, traffic_class text not null, lifecycle text not null
);
CREATE TABLE public.account_classification_audit (
 id bigint generated always as identity primary key, account_id uuid not null references public.users(id),
 command_version text not null, reason_code text not null, previous_account_class text not null,
 previous_traffic_class text not null, previous_lifecycle text not null, next_account_class text not null,
 next_traffic_class text not null, next_lifecycle text not null
);
CREATE TABLE public.analysis_requests (
 id uuid primary key, user_id uuid not null references public.users(id), target_instagram_id text not null,
 share_enabled boolean default false, share_token text, step_data jsonb default '{}', gender_stats jsonb default '{}',
 error_message text, progress_step text, status text, created_at timestamptz, completed_at timestamptz,
 pipeline_version text, current_step text
);
CREATE TABLE public.analysis_results (id uuid primary key, request_id uuid not null references public.analysis_requests(id), suspect_instagram_id text);
CREATE TABLE public.private_accounts (id uuid primary key, request_id uuid not null references public.analysis_requests(id), instagram_id text);
CREATE TABLE public.analysis_v2_result_summaries (request_id uuid primary key references public.analysis_requests(id), target_instagram_id text);
CREATE TABLE public.analysis_v2_ai_result_checkpoints (request_id uuid references public.analysis_requests(id), operation_key text, primary key(request_id, operation_key));
CREATE TABLE public.analysis_v2_private_name_manifests (request_id uuid references public.analysis_requests(id), batch int, primary key(request_id,batch));
CREATE TABLE public.analysis_v2_narrative_manifests (request_id uuid primary key references public.analysis_requests(id));
CREATE TABLE public.analysis_v2_score_audit_intents (request_id uuid primary key references public.analysis_requests(id));
CREATE TABLE public.analysis_v2_score_audit_sources (request_id uuid references public.analysis_requests(id), source_result_hash text, primary key(request_id,source_result_hash));
CREATE TABLE public.analysis_v2_score_audit_scan_locators (request_id uuid primary key references public.analysis_requests(id));
CREATE TABLE public.analysis_v2_result_coverage_telemetry (request_id uuid primary key references public.analysis_requests(id));
CREATE TABLE public.analysis_v2_result_image_manifests (request_id uuid primary key references public.analysis_requests(id));
CREATE TABLE public.analysis_v2_result_image_objects (
 request_id uuid references public.analysis_requests(id), kind text not null default 'female',
 candidate_locator text not null, status text not null default 'ready', object_key text unique,
 primary key(request_id, kind, candidate_locator)
);
CREATE TABLE public.paid_result_email_recipients (order_id uuid primary key, sealed_recipient text not null, expires_at timestamptz);
CREATE TABLE public.analysis_result_share_observations (id uuid primary key, request_id uuid references public.analysis_requests(id));
CREATE TABLE public.analysis_preflights (
 id uuid primary key, user_id uuid references public.users(id), target_instagram_id text not null,
 target_full_name text, target_bio text, target_profile_image_url text, excluded_instagram_id text,
 exclusion_decision text, status text not null, created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(), claimed_at timestamptz, dispatch_reserved_at timestamptz,
 dispatched_at timestamptz, exclusion_decided_at timestamptz, ready_at timestamptz, blocked_at timestamptz,
 consumed_at timestamptz, pii_scrubbed_at timestamptz, expires_at timestamptz not null default now() + interval '30 minutes',
 target_input_hash varchar(64), lease_token uuid, lease_expires_at timestamptz,
 target_followers_count integer, target_following_count integer, target_is_private boolean,
 capacity_required_plan_id text, required_plan_id text, plan_cards_snapshot jsonb,
 CONSTRAINT analysis_preflights_timestamp_order_check CHECK (
  pii_scrubbed_at IS NULL OR status IN ('expired', 'consumed')
 )
);
CREATE TABLE public.analysis_preflight_provider_runs (
 preflight_id uuid not null references public.analysis_preflights(id) on delete cascade,
 operation_key text not null default 'target-profile-fallback',
 input_hash varchar(64) not null, logical_provider text not null, status text not null, run_id varchar(64),
 primary key(preflight_id, operation_key)
);
CREATE TABLE public.precheckout_blite_cache (
 preflight_id uuid primary key references public.analysis_preflights(id) on delete cascade,
 state text not null default 'pending' check (state in ('pending', 'complete')),
 lease_token uuid not null, lease_expires_at timestamptz not null, dto jsonb,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(), completed_at timestamptz,
 constraint precheckout_blite_cache_payload_check check (
  (state = 'pending' and dto is null and completed_at is null)
  or (state = 'complete' and dto is not null and completed_at is not null)
 ),
 constraint precheckout_blite_cache_timestamp_check check (
  updated_at >= created_at and lease_expires_at >= created_at
  and (completed_at is null or completed_at >= created_at)
 )
);
CREATE FUNCTION public.claim_precheckout_blite_v1(uuid) RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"disposition":"pending"}'::jsonb
$$;
CREATE FUNCTION public.complete_precheckout_blite_v1(uuid,uuid,jsonb) RETURNS boolean LANGUAGE sql AS $$
 SELECT FALSE
$$;
CREATE FUNCTION public.release_precheckout_blite_v1(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
 SELECT FALSE
$$;
CREATE FUNCTION public.complete_analysis_v2_preflight(
 p_preflight_id uuid,p_user_id uuid,p_claim_token uuid,p_target_full_name text,p_target_bio text,
 p_target_profile_image_url text,p_target_followers_count integer,p_target_following_count integer,
 p_target_is_private boolean,p_capacity_required_plan_id text,p_required_plan_id text,p_plan_cards_snapshot jsonb
) RETURNS boolean LANGUAGE sql AS $$ SELECT TRUE $$;
CREATE FUNCTION public.complete_anonymous_analysis_v2_preflight(
 p_preflight_id uuid,p_claim_token uuid,p_target_full_name text,p_target_bio text,
 p_target_profile_image_url text,p_target_followers_count integer,p_target_following_count integer,
 p_target_is_private boolean,p_capacity_required_plan_id text,p_required_plan_id text,p_plan_cards_snapshot jsonb
) RETURNS boolean LANGUAGE sql AS $$ SELECT TRUE $$;
CREATE TABLE public.earlybird_orders (
 id uuid primary key, user_id uuid references public.users(id), target_instagram_id text not null,
 target_followers_count int not null, target_following_count int not null, exclusion_decision text not null,
 excluded_instagram_id text, expected_buyer_phone_number_normalized text,
 expected_buyer_phone_verification_source text, expected_buyer_phone_verified_at timestamptz,
 buyer_match_policy text, groble_buyer_email text, groble_buyer_phone_number text,
 groble_buyer_display_name text, disclosure_text text not null, result_request_id uuid, status text not null,
 paid_at timestamptz, actual_amount_krw int, expected_amount_krw int, preflight_id uuid, payment_id text,
 updated_at timestamptz default now(), created_at timestamptz, expected_groble_product_id text, actual_groble_product_id text,
 disclosure_version text, seller_reference_confirmed_at timestamptz
);
CREATE TABLE public.earlybird_waitlist (id uuid primary key, user_id uuid references public.users(id));
CREATE TABLE public.result_feedback (
 id uuid PRIMARY KEY, user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
 request_id uuid REFERENCES public.analysis_requests(id) ON DELETE CASCADE, body text
);
CREATE TABLE public.earlybird_fulfillments (
 order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id), request_id uuid UNIQUE REFERENCES public.analysis_requests(id),
 status text, completed_at timestamptz, created_at timestamptz, manual_review_at timestamptz, last_error_code text
);
CREATE TABLE public.earlybird_webhook_events (
 order_id uuid, payment_id text, event_type text, disposition text, occurred_at timestamptz, refunded_at timestamptz,
 event_id text PRIMARY KEY, product_id text, amount_krw integer, refund_amount_krw integer, partial_refund boolean, processed_at timestamptz
);
CREATE TABLE public.analysis_v2_failure_receipts (request_id uuid PRIMARY KEY);
CREATE TABLE public.earlybird_basic_private_name_recoveries (order_id uuid PRIMARY KEY, source_request_id uuid NOT NULL);
CREATE TABLE public.earlybird_basic_profile_shortfall_recoveries (order_id uuid PRIMARY KEY, source_request_id uuid NOT NULL);
CREATE TABLE public.earlybird_relationship_evidence_recoveries (order_id uuid PRIMARY KEY, source_request_id uuid NOT NULL);
CREATE TABLE public.earlybird_standard_narrative_replays (order_id uuid PRIMARY KEY, source_request_id uuid NOT NULL, replay_kind text NOT NULL);
CREATE TABLE public.analysis_pipeline_jobs (request_id uuid, status text);
CREATE TABLE public.paid_coupon_pilot_recovery_holds (order_id uuid PRIMARY KEY, expires_at timestamptz);
CREATE TABLE public.analysis_order_audit_bundles (
 request_id uuid, order_id uuid, version integer, cost_known_usd numeric, cost_conservative_usd numeric, cost_status text
);
CREATE TABLE public.analysis_v2_cost_rollup_snapshots (
 request_id uuid PRIMARY KEY, order_id uuid, total_known_cost_usd numeric, total_conservative_cost_usd numeric,
 directly_attributable_cost_complete boolean, usage_unknown boolean
);
CREATE FUNCTION public.admin_console_is_real_order(integer,integer,uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT coalesce($1,$2,0) > 0 $$;
CREATE FUNCTION public.load_admin_orders_filtered(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid)
RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('rows',coalesce(jsonb_agg(jsonb_build_object(
    'orderId', o.id, 'requestId', COALESCE($8,
        (SELECT bundle.request_id FROM public.analysis_order_audit_bundles AS bundle
         WHERE bundle.order_id=o.id ORDER BY bundle.version DESC LIMIT 1), o.result_request_id),
    'bundle', jsonb_build_object(
        'knownUsd', 0.20, 'conservativeUsd', 0.30, 'costStatus', 'partial'
    ), 'costSnapshot', NULL,
    'resultPublished', o.result_request_id IS NOT NULL, 'preflightId', o.preflight_id, 'preflightScreenArchived', true
  )), '[]'::jsonb))
 FROM public.earlybird_orders o WHERE o.paid_at IS NOT NULL
    AND ($7 IS NULL OR o.id=$7)
    AND ($8 IS NULL OR o.result_request_id=$8 OR EXISTS(
        SELECT 1 FROM public.analysis_order_audit_bundles AS bundle WHERE bundle.order_id=o.id AND bundle.request_id=$8
    ))
$$;
CREATE TABLE public.cherry_members (user_id uuid, signed_up_via_cherry boolean);
CREATE TABLE public.landing_leads (
 id uuid primary key, journey_id uuid, auth_user_id uuid, input_context text not null default 'target',
 source_preflight_id uuid, mapping_status text not null, mapping_source text, linked_at timestamptz
);
CREATE VIEW public.admin_user_paid_orders AS
 SELECT user_id,status,false AS partially_refunded,actual_amount_krw,paid_at FROM public.earlybird_orders WHERE paid_at IS NOT NULL;
CREATE FUNCTION public.load_admin_users_filtered(
 p_user_id uuid,p_search text,p_cursor_created_at timestamptz,p_cursor_id uuid,p_page_size integer
) RETURNS jsonb
LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('rows',coalesce(jsonb_agg(to_jsonb(account)),'[]'::jsonb))
 FROM public.users account WHERE $1 IS NULL OR account.id=$1
$$;
ALTER TABLE public.earlybird_fulfillments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_fulfillments FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.earlybird_orders,public.analysis_requests,public.users TO service_role;
`);
await db.exec(buyerMatchGuard);
await db.exec(landingRetirementFence);
await db.exec(migration);
await db.exec(hotfixMigration);
await db.exec(bliteMigration);
await db.exec(adminWithdrawalLookupMigration);
await db.exec(retainedRecordsMigration);
await db.exec(withdrawnFilterMigration);
await db.exec(timelineMigration);
await db.exec(finalFailureMigration);
await db.exec(timelineStatusMigration);
await db.exec(precisionReviewHistoryMigration);
await db.exec(appendPrecisionReviewHistoryMigration);

// A member withdrawn before this release, whose preflight log the retirement trigger unlinked.
const former = 'cd809496-1cb8-4e4f-a081-8efc14a7a64c';
const formerPreflight = 'dd809496-1cb8-4e4f-a081-8efc14a7a64c';
await db.query(`INSERT INTO public.users(id,email,provider,account_class,traffic_class,lifecycle,created_at)
    VALUES ($1,'retired@deleted.invalid','retired','production','external','retired','2025-06-01')`, [former]);
await db.query(`INSERT INTO public.account_deletion_jobs(account_id,state,objects_purged_at,database_purged_at,completed_at)
    VALUES ($1,'completed',now(),now(),now())`, [former]);
await db.query(`INSERT INTO public.analysis_preflights(id,user_id,target_instagram_id,status)
    VALUES ($1,$2,'deleted','consumed')`, [formerPreflight, former]);
await db.query(`INSERT INTO public.landing_leads(id,input_context,source_preflight_id,mapping_status,mapping_source) VALUES
    ('e0000000-0000-4000-8000-000000000001','target',$1,'unlinked_after_deletion','account_deletion_v1'),
    ('e0000000-0000-4000-8000-000000000002','excluded',$1,'unlinked_after_deletion','account_deletion_v1'),
    ('e0000000-0000-4000-8000-000000000003','target','ed809496-1cb8-4e4f-a081-8efc14a7a64c','unlinked_after_deletion','account_deletion_v1')`,
    [formerPreflight]);

await db.exec(keepWithdrawnDataMigration);

describe('account deletion migration', () => {
    afterAll(async () => db.close());

    it('retires the account, turns shares off and erases only contacts, keeping results and orders', async () => {
        await db.query(`INSERT INTO public.users(id,email,provider,name,phone_number,account_class,traffic_class,lifecycle)
            VALUES ($1,'owner@example.test','kakao','Owner','01012345678','production','external','active'),
                   ($2,'other@example.test','kakao','Other','01087654321','production','external','active')`, [owner, other]);
        await db.query(`UPDATE public.users SET gender='female',birthyear='1997',signup_attribution_label='UTM: 카카오',
            nickname='오너',profile_image='https://example.test/owner.jpg',analysis_count=2 WHERE id=$1`, [owner]);
        await db.query(`INSERT INTO public.analysis_requests(id,user_id,target_instagram_id,share_enabled,share_token)
            VALUES ($1,$2,'target_owner',true,'secret'),($3,$4,'target_other',true,'other-secret')`, [ownerRequest, owner, otherRequest, other]);
        await db.query(`INSERT INTO public.result_feedback(id,user_id,request_id,body)
            VALUES ('a0000000-0000-4000-8000-000000000001',$1,$2,'결과 검토를 요청합니다.')`, [owner, ownerRequest]);
        await db.query(`INSERT INTO public.analysis_results(id,request_id,suspect_instagram_id) VALUES
            ('1d809496-1cb8-4e4f-a081-8efc14a7a64c',$1,'candidate_owner'),
            ('2d809496-1cb8-4e4f-a081-8efc14a7a64c',$2,'candidate_other')`, [ownerRequest, otherRequest]);
        await db.query(`INSERT INTO public.earlybird_orders(id,user_id,target_instagram_id,target_followers_count,target_following_count,
            exclusion_decision,buyer_match_policy,groble_buyer_email,disclosure_text,status,result_request_id)
            VALUES ('3d809496-1cb8-4e4f-a081-8efc14a7a64c',$1,'target_owner',10,11,'skip','legacy_email','owner@example.test','accepted','payment_pending',$2)`, [owner, ownerRequest]);
        await db.query(`INSERT INTO public.earlybird_orders(id,user_id,target_instagram_id,target_followers_count,target_following_count,
            exclusion_decision,buyer_match_policy,groble_buyer_email,disclosure_text,status,result_request_id,paid_at,actual_amount_krw,payment_id)
            VALUES ('3d809496-1cb8-4e4f-a081-8efc14a7a64d',$1,'target_owner',10,11,'skip','legacy_email','owner@example.test','accepted',
                'refunded',$2,'2026-08-10T00:00:00Z',14900,'test-payment')`, [owner, ownerRequest]);
        await db.query(`INSERT INTO public.analysis_order_audit_bundles VALUES
            ('8d809496-1cb8-4e4f-a081-8efc14a7a64e','3d809496-1cb8-4e4f-a081-8efc14a7a64d',2,0.20,0.30,'partial'),
            ($1,'3d809496-1cb8-4e4f-a081-8efc14a7a64d',1,0.30,0.50,'partial')`, [ownerRequest]);
        await db.query(`INSERT INTO public.analysis_preflights(
            id,user_id,target_instagram_id,target_full_name,target_bio,target_profile_image_url,
            exclusion_decision,status
        ) VALUES (
            '4d809496-1cb8-4e4f-a081-8efc14a7a64c',$1,'target_owner','Target','private bio',
            'https://example.test/profile.jpg','skip','pending'
        )`, [owner]);
        await db.query(`INSERT INTO public.analysis_preflight_provider_runs(
            preflight_id,operation_key,input_hash,logical_provider,status,run_id
        ) VALUES (
            '4d809496-1cb8-4e4f-a081-8efc14a7a64c','target-profile-fallback',repeat('a',64),'apify','succeeded','ApifyRun123456'
        )`);
        await db.query(`INSERT INTO public.precheckout_blite_sources(
            preflight_id,schema_version,target_input_hash,provider_run_id,provider_operation_key,provider_run_reference,
            payload,payload_bytes,payload_hash,collected_at,expires_at
        ) VALUES (
            '4d809496-1cb8-4e4f-a081-8efc14a7a64c',1,repeat('a',64),
            '4d809496-1cb8-4e4f-a081-8efc14a7a64c','target-profile-fallback','ApifyRun123456','{}'::jsonb,2,$1,
            clock_timestamp(),clock_timestamp() + interval '10 minutes'
        )`, [createHash('sha256').update('{}', 'utf8').digest('hex')]);
        await db.query(`INSERT INTO public.precheckout_blite_cache(
            preflight_id,state,lease_token,lease_expires_at,attempt_count,created_at,updated_at
        ) VALUES (
            '4d809496-1cb8-4e4f-a081-8efc14a7a64c','pending',
            '40000000-0000-4000-8000-000000000002',clock_timestamp() + interval '2 minutes',
            0,clock_timestamp(),clock_timestamp()
        )`);

        await db.query(`INSERT INTO public.landing_leads(id,journey_id,auth_user_id,input_context,source_preflight_id,
            mapping_status,mapping_source,linked_at)
            VALUES ('e0000000-0000-4000-8000-000000000010','f0000000-0000-4000-8000-000000000010',$1,'target',
                '4d809496-1cb8-4e4f-a081-8efc14a7a64c','authenticated_user','preflight_v1','2026-08-01T00:00:00Z')`, [owner]);

        await db.query(`SELECT public.begin_account_deletion_v1($1)`, [owner]);
        await db.query(`SELECT public.finalize_account_deletion_database_v1($1, '[]'::jsonb)`, [owner]);

        expect((await db.query(`SELECT auth_user_id,mapping_status,mapping_source,linked_at
            FROM public.landing_leads WHERE id='e0000000-0000-4000-8000-000000000010'`)).rows).toEqual([{
            auth_user_id: owner, mapping_status: 'authenticated_user', mapping_source: 'preflight_v1',
            linked_at: new Date('2026-08-01T00:00:00Z'),
        }]);
        const account = (await db.query(
            `SELECT lifecycle,email,provider,name,phone_number,profile_image,nickname,gender,birthyear,signup_attribution_label,analysis_count
             FROM public.users WHERE id=$1`, [owner],
        )).rows[0];
        const order = (await db.query<{ status: string; target_instagram_id: string; groble_buyer_email: string | null }>(
            `SELECT status,target_instagram_id,groble_buyer_email FROM public.earlybird_orders WHERE user_id=$1 AND status='payment_pending'`, [owner],
        )).rows[0];
        expect(account).toEqual({
            lifecycle: 'retired', email: `retired+${owner.replaceAll('-', '')}@deleted.invalid`, provider: 'kakao',
            name: null, phone_number: null, profile_image: null, nickname: '오너', gender: 'female', birthyear: '1997',
            signup_attribution_label: 'UTM: 카카오', analysis_count: 2,
        });
        expect(order).toEqual({ status: 'payment_pending', target_instagram_id: 'target_owner', groble_buyer_email: null });
        expect((await db.query(`SELECT status,actual_amount_krw,payment_id,paid_at,groble_buyer_email
            FROM public.earlybird_orders WHERE user_id=$1 AND status='refunded'`, [owner])).rows[0]).toEqual({
            status: 'refunded', actual_amount_krw: 14900, payment_id: 'test-payment',
            paid_at: new Date('2026-08-10T00:00:00Z'), groble_buyer_email: null,
        });
        await db.query(`SELECT public.complete_account_deletion_v1($1)`, [owner]);
        expect((await db.query(`SELECT state,completed_at FROM public.account_deletion_jobs WHERE account_id=$1`, [owner])).rows[0])
            .toEqual({ state: 'completed', completed_at: expect.any(Date) });
        expect((await db.query(`SELECT request_id,body FROM public.result_feedback WHERE user_id=$1`, [owner])).rows)
            .toEqual([{ request_id: ownerRequest, body: '결과 검토를 요청합니다.' }]);
        expect((await db.query(`SELECT result_request_id,disclosure_text FROM public.earlybird_orders WHERE user_id=$1 ORDER BY id`, [owner])).rows)
            .toEqual([
                { result_request_id: ownerRequest, disclosure_text: 'accepted' },
                { result_request_id: ownerRequest, disclosure_text: 'accepted' },
            ]);
        expect((await db.query(`SELECT request_id,order_id FROM public.admin_retained_order_request_links`)).rows).toEqual([]);
        expect((await db.query(`SELECT gender,birthyear FROM public.admin_retained_withdrawal_demographics WHERE account_id=$1`, [owner])).rows)
            .toEqual([]);
        expect((await db.query(`SELECT public.load_admin_users_with_withdrawal($1,NULL,NULL,NULL,1)->'rows' AS rows`, [owner])).rows[0])
            .toMatchObject({ rows: [{ withdrawal_state: 'completed', gender: 'female', birthyear: '1997', lead_input_count: 1 }] });
        expect((await db.query(`SELECT suspect_instagram_id FROM public.analysis_results WHERE request_id=$1`, [ownerRequest])).rows)
            .toEqual([{ suspect_instagram_id: 'candidate_owner' }]);
        expect((await db.query(`SELECT target_instagram_id,share_enabled,share_token FROM public.analysis_requests WHERE id=$1`, [ownerRequest])).rows[0])
            .toEqual({ target_instagram_id: 'target_owner', share_enabled: false, share_token: null });
        expect((await db.query(`SELECT suspect_instagram_id FROM public.analysis_results WHERE request_id=$1`, [otherRequest])).rows[0]).toEqual({ suspect_instagram_id: 'candidate_other' });
        expect((await db.query(`SELECT target_instagram_id,target_full_name,target_bio,target_profile_image_url,pii_scrubbed_at
            FROM public.analysis_preflights WHERE user_id=$1`, [owner])).rows[0]).toEqual({
            target_instagram_id: 'target_owner',
            target_full_name: 'Target',
            target_bio: 'private bio',
            target_profile_image_url: 'https://example.test/profile.jpg',
            pii_scrubbed_at: null,
        });
        expect((await db.query(`SELECT
            (SELECT count(*)::int FROM public.precheckout_blite_sources
             WHERE preflight_id='4d809496-1cb8-4e4f-a081-8efc14a7a64c') AS sources,
            (SELECT count(*)::int FROM public.precheckout_blite_cache
             WHERE preflight_id='4d809496-1cb8-4e4f-a081-8efc14a7a64c') AS caches`)).rows[0])
            .toEqual({ sources: 1, caches: 1 });
    });

    it('re-links the preflight log that earlier withdrawals unlinked, where the preflight names its owner', async () => {
        expect((await db.query(`SELECT id,auth_user_id,mapping_status,mapping_source,linked_at
            FROM public.landing_leads WHERE id::text LIKE 'e0000000-0000-4000-8000-00000000000_' ORDER BY id`)).rows).toEqual([
            { id: 'e0000000-0000-4000-8000-000000000001', auth_user_id: former, mapping_status: 'authenticated_user',
                mapping_source: 'preflight_v1', linked_at: null },
            { id: 'e0000000-0000-4000-8000-000000000002', auth_user_id: former, mapping_status: 'authenticated_user',
                mapping_source: 'preflight_v1', linked_at: null },
            // Its preflight is gone, so nothing says whose it was.
            { id: 'e0000000-0000-4000-8000-000000000003', auth_user_id: null, mapping_status: 'unlinked_after_deletion',
                mapping_source: 'account_deletion_v1', linked_at: null },
        ]);
        expect((await db.query(`SELECT count(*)::int AS fences FROM pg_trigger
            WHERE tgname='landing_leads_account_retirement_fence'`)).rows[0]).toEqual({ fences: 0 });
    });

    it('still opens orders and demographics retained by the earlier full purge', async () => {
        const retainedOrder = '3d809496-1cb8-4e4f-a081-8efc14a7a64d';
        // The purge before 2026-12-06 unlinked the report and moved demographics aside.
        await db.query(`UPDATE public.earlybird_orders SET result_request_id=NULL,disclosure_text='retained_order_ledger'
            WHERE id=$1`, [retainedOrder]);
        await db.query(`INSERT INTO public.admin_retained_withdrawal_demographics(account_id,gender,birthyear)
            VALUES ($1,'female','1997')`, [owner]);
        expect((await db.query(`SELECT request_id,order_id FROM public.admin_retained_order_request_links`)).rows)
            .toEqual([{ request_id: ownerRequest, order_id: retainedOrder }]);
        await db.exec('SET ROLE service_role');
        try {
            expect((await db.query(`SELECT public.load_admin_order_detail_with_retained_link(NULL,$1,1)->'rows' AS rows`, [ownerRequest])).rows)
                .toMatchObject([{ rows: [{ orderId: retainedOrder, requestId: null, bundle: null,
                    retainedOrder: true, resultPublished: false, preflightId: null, preflightScreenArchived: false,
                    costSnapshot: { knownUsd: 0.30, conservativeUsd: 0.50, complete: false, usageUnknown: false, costStatus: 'partial' } }] }]);
            expect((await db.query(`SELECT public.load_admin_order_detail_with_retained_link($1,NULL,1)->'rows' AS rows`,
                [retainedOrder])).rows[0])
                .toMatchObject({ rows: [{ costSnapshot: { knownUsd: 0.30, conservativeUsd: 0.50 } }] });
        } finally {
            await db.exec('RESET ROLE');
        }
        expect((await db.query(`SELECT public.load_admin_users_with_withdrawal($1,NULL,NULL,NULL,1)->'rows' AS rows`, [owner])).rows[0])
            .toMatchObject({ rows: [{ retained_demographics: true, gender: 'female', birthyear: '1997' }] });
        await db.query(`SET ROLE service_role`);
        try {
            await db.query(`DELETE FROM public.admin_retained_withdrawal_demographics WHERE account_id=$1`, [owner]);
        } finally {
            await db.query(`RESET ROLE`);
        }
        expect((await db.query(`SELECT gender,birthyear FROM public.admin_retained_withdrawal_demographics WHERE account_id=$1`, [owner])).rows)
            .toEqual([]);
        expect((await db.query(`SELECT public.load_admin_order_detail_with_retained_link(NULL,$1,1)->'rows' AS rows`, [ownerRequest])).rows[0])
            .toMatchObject({ rows: [{ orderId: retainedOrder }] });
    });

    it('uses the verified fulfillment link when an older retained order has no saved request link', async () => {
        const oldOrder = '3d809496-1cb8-4e4f-a081-8efc14a7a64e';
        await db.query(`INSERT INTO public.earlybird_orders(
            id,user_id,target_instagram_id,target_followers_count,target_following_count,exclusion_decision,
            disclosure_text,status,paid_at,actual_amount_krw)
            VALUES ($1,$2,'deleted',0,0,'skip','retained_order_ledger','completed','2026-08-10T00:00:00Z',14900)`, [oldOrder, other]);
        await db.query(`INSERT INTO public.earlybird_fulfillments VALUES ($1,$2,'completed')`, [oldOrder, otherRequest]);
        await db.query(`INSERT INTO public.analysis_v2_cost_rollup_snapshots VALUES ($1,$2,0.80,0.80,true,false)`, [otherRequest, oldOrder]);
        await db.exec('SET ROLE service_role');
        try {
            await expect(db.query('SELECT 1 FROM public.earlybird_fulfillments')).rejects.toThrow(/permission denied/);
            expect((await db.query(`SELECT public.load_admin_order_detail_with_retained_link(NULL,$1,1)->'rows' AS rows`, [otherRequest])).rows[0])
                .toMatchObject({ rows: [{ orderId: oldOrder, requestId: null, bundle: null,
                    costSnapshot: { knownUsd: 0.80, conservativeUsd: 0.80, complete: true, usageUnknown: false } }] });
        } finally {
            await db.exec('RESET ROLE');
        }
        await db.exec('SET ROLE authenticated');
        try {
            await expect(db.query(`SELECT public.load_admin_order_detail_with_retained_link(NULL,$1,1)`, [otherRequest]))
                .rejects.toThrow(/permission denied/);
        } finally {
            await db.exec('RESET ROLE');
        }

        await db.query(`UPDATE public.earlybird_fulfillments SET request_id=$1 WHERE order_id=$2`, [ownerRequest, oldOrder]);
        expect((await db.query(`SELECT public.load_admin_order_detail_with_retained_link(NULL,$1,1)->'rows' AS rows`, [otherRequest])).rows)
            .toEqual([{ rows: [] }]);
        expect((await db.query(`SELECT public.load_admin_order_detail_with_retained_link(NULL,$1,1)->'rows' AS rows`, [ownerRequest])).rows[0])
            .toMatchObject({ rows: [{ orderId: '3d809496-1cb8-4e4f-a081-8efc14a7a64d', requestId: null }] });
    });

    it('reports the retained paid timeline using the actual analysis completion and verified refund events', async () => {
        const accountId = '3d809496-1cb8-4e4f-a081-8efc14a7a650';
        const orderId = '3d809496-1cb8-4e4f-a081-8efc14a7a651';
        const linkedRequest = '3d809496-1cb8-4e4f-a081-8efc14a7a652';
        const historicalRequest = '3d809496-1cb8-4e4f-a081-8efc14a7a653';
        await db.query(`INSERT INTO public.users(id,email,provider,account_class,traffic_class,lifecycle)
            VALUES ($1,'timeline@example.test','retired','production','external','retired')`, [accountId]);
        await db.query(`INSERT INTO public.analysis_requests(id,user_id,target_instagram_id,status,created_at,completed_at)
            VALUES ($1,$2,'deleted','completed','2026-08-10 00:02Z','2026-08-10 00:20:13Z'),
                   ($3,$2,'deleted','completed','2026-08-10 00:01Z','2026-08-10 00:16:00Z')`, [linkedRequest, accountId, historicalRequest]);
        await db.query(`INSERT INTO public.earlybird_orders(
            id,user_id,target_instagram_id,target_followers_count,target_following_count,exclusion_decision,
            disclosure_text,status,created_at,paid_at,actual_amount_krw,payment_id,expected_groble_product_id,actual_groble_product_id
        ) VALUES ($1,$2,'deleted',0,0,'skip','retained_order_ledger','refunded',
            '2026-08-09 23:55Z','2026-08-10 00:00Z',14900,'timeline-payment','basic-product','basic-product')`, [orderId, accountId]);
        await db.query(`INSERT INTO public.admin_retained_order_request_links VALUES ($1,$2)`, [linkedRequest, orderId]);
        await db.query(`INSERT INTO public.earlybird_fulfillments VALUES ($1,$2,'completed','2026-08-10 00:23Z')`, [orderId, linkedRequest]);
        await db.query(`INSERT INTO public.analysis_order_audit_bundles VALUES ($1,$2,1,0.20,0.30,'partial')`, [historicalRequest, orderId]);
        await db.query(`INSERT INTO public.earlybird_webhook_events VALUES
            ($1,'timeline-payment','payment.cancel_requested','cancel_requested','2026-08-10 01:00Z',NULL,'cancel','basic-product',14900,NULL,NULL),
            ($1,'timeline-payment','payment.cancel_requested','cancel_requested','2026-08-10 01:05Z',NULL,'wrong-product','wrong-product',14900,NULL,NULL),
            ($1,'timeline-payment','payment.refunded','partial_refund_recorded','2026-08-10 01:11Z','2026-08-10 01:10Z','partial-1','basic-product',14900,1000,TRUE),
            (NULL,'timeline-payment','payment.refunded','refund_unmatched','2026-08-10 01:11Z','2026-08-10 01:10Z','partial-2','basic-product',14900,1000,TRUE),
            (NULL,'timeline-payment','payment.refunded','refund_unmatched','2026-08-10 01:15Z','2026-08-10 01:15Z','wrong-amount','basic-product',11900,1000,TRUE),
            ($1,'timeline-payment','payment.refunded','refunded','2026-08-10 01:22Z','2026-08-10 01:20Z','full-1','basic-product',14900,14900,FALSE),
            ($1,'timeline-payment','payment.refunded','refunded','2026-08-10 01:23Z','2026-08-10 01:20Z','full-2','basic-product',14900,14900,FALSE),
            ($1,'wrong-payment','payment.refunded','refunded','2026-08-10 01:50Z','2026-08-10 01:50Z','wrong-payment','basic-product',14900,14900,FALSE),
            ($1,'timeline-payment','payment.refunded','refund_mismatch','2026-08-10 01:55Z','2026-08-10 01:55Z','bad-refund','basic-product',14900,14900,FALSE)`, [orderId]);

        const detail = async (order: string | null = orderId, request: string | null = null) => (await db.query<{ detail: { timeline: { kind: string; at: string }[] } }>(
            `SELECT public.load_admin_order_detail_with_retained_link($1,$2,1)->'rows'->0 AS detail`, [order, request],
        )).rows[0].detail;
        await db.exec('SET ROLE service_role');
        try {
            const { timeline } = await detail();
            expect(timeline.map(event => event.kind)).toEqual([
                'order_created', 'payment_completed', 'analysis_requested', 'analysis_completed',
                'order_completed', 'cancellation_requested', 'partial_refund', 'partial_refund', 'refund_completed',
            ]);
            expect(new Date(timeline[3].at).toISOString()).toBe('2026-08-10T00:20:13.000Z');
            expect(new Date(timeline[8].at).toISOString()).toBe('2026-08-10T01:20:00.000Z');
            const historical = (await detail(null, historicalRequest)).timeline.find(event => event.kind === 'analysis_completed');
            expect(new Date(historical!.at).toISOString()).toBe('2026-08-10T00:16:00.000Z');
        } finally {
            await db.exec('RESET ROLE');
        }
        await db.query(`UPDATE public.analysis_requests SET status='failed' WHERE id=$1`, [linkedRequest]);
        expect((await detail()).timeline.some(event => event.kind === 'analysis_completed')).toBe(false);
    });

    it('uses the current analysis attempt for order ID lookup and the chosen attempt for request ID lookup', async () => {
        const accountId = '3d809496-1cb8-4e4f-a081-8efc14a7a660';
        const orderId = '3d809496-1cb8-4e4f-a081-8efc14a7a661';
        const previous = '3d809496-1cb8-4e4f-a081-8efc14a7a662';
        const current = '3d809496-1cb8-4e4f-a081-8efc14a7a663';
        await db.query(`INSERT INTO public.users(id,email,provider,account_class,traffic_class,lifecycle)
            VALUES ($1,'timeline-retry@example.test','kakao','production','external','active')`, [accountId]);
        await db.query(`INSERT INTO public.analysis_requests(id,user_id,target_instagram_id,status,created_at,completed_at)
            VALUES ($1,$3,'example','completed','2026-08-10 00:02Z','2026-08-10 00:20Z'),
                   ($2,$3,'example','processing','2026-08-10 01:02Z',NULL)`, [previous, current, accountId]);
        await db.query(`INSERT INTO public.earlybird_orders(
            id,user_id,target_instagram_id,target_followers_count,target_following_count,exclusion_decision,
            disclosure_text,status,created_at,paid_at,actual_amount_krw,payment_id,result_request_id
        ) VALUES ($1,$2,'example',10,11,'skip','accepted','analysis_in_progress',
            '2026-08-09 23:55Z','2026-08-10 00:00Z',14900,'timeline-retry-payment',$3)`, [orderId, accountId, current]);
        await db.query(`INSERT INTO public.analysis_order_audit_bundles VALUES ($1,$2,1,0.30,0.50,'partial')`, [previous, orderId]);

        const readTimeline = async (order: string | null, request: string | null) =>
            (await db.query<{ timeline: { kind: string; at: string }[] }>(
                `SELECT public.load_admin_order_detail_with_retained_link($1,$2,1)->'rows'->0->'timeline' AS timeline`, [order, request],
            )).rows[0].timeline;
        const orderTimeline = await readTimeline(orderId, null);
        expect(orderTimeline.map(event => event.kind)).toEqual(['order_created', 'payment_completed', 'analysis_requested']);
        expect(new Date(orderTimeline[2].at).toISOString()).toBe('2026-08-10T01:02:00.000Z');
        expect((await readTimeline(null, previous)).map(event => event.kind)).toContain('analysis_completed');
        await db.query(`UPDATE public.earlybird_orders SET status='paid',result_request_id=NULL WHERE id=$1`, [orderId]);
        expect((await readTimeline(orderId, null)).map(event => event.kind)).toEqual(['order_created', 'payment_completed']);
        expect((await readTimeline(null, previous)).map(event => event.kind)).toContain('analysis_completed');
    });

    it('shows recorded waiting and final manual-review times separately from the linked preflight and order creation', async () => {
        const accountId = '3d809496-1cb8-4e4f-a081-8efc14a7a670';
        const orderId = '3d809496-1cb8-4e4f-a081-8efc14a7a671';
        const requestId = '3d809496-1cb8-4e4f-a081-8efc14a7a672';
        const preflightId = '3d809496-1cb8-4e4f-a081-8efc14a7a673';
        await db.query(`INSERT INTO public.users(id,email,provider,account_class,traffic_class,lifecycle)
            VALUES ($1,'timeline-status@example.test','kakao','production','external','active')`, [accountId]);
        await db.query(`INSERT INTO public.analysis_preflights(id,user_id,target_instagram_id,status,created_at)
            VALUES ($1,$2,'example','pending','2026-08-09 23:50Z')`, [preflightId, accountId]);
        await db.query(`INSERT INTO public.earlybird_orders(
            id,user_id,target_instagram_id,target_followers_count,target_following_count,exclusion_decision,
            disclosure_text,disclosure_version,status,preflight_id,created_at,paid_at,actual_amount_krw,
            expected_amount_krw,payment_id,expected_groble_product_id,actual_groble_product_id,seller_reference_confirmed_at
        ) VALUES ($1,$2,'example',10,11,'skip','accepted','earlybird-auto-email-v4','paid',$3,
            '2026-08-09 23:55Z','2026-08-10 00:00Z',14900,14900,'timeline-status-pay','basic','basic','2026-08-09 23:57Z')`,
        [orderId, accountId, preflightId]);
        await db.query(`INSERT INTO public.earlybird_webhook_events(
            order_id,payment_id,event_type,disposition,event_id,product_id,amount_krw,processed_at
        ) VALUES ($1,'timeline-status-pay','payment.completed','accepted','timeline-status-event','basic',14900,'2026-08-10 00:00:10Z')`,
        [orderId]);
        const times = async () => {
            const result = await db.query<{ timeline: { kind: string; at: string }[] }>(
                `SELECT public.load_admin_order_detail_with_retained_link($1,NULL,1)->'rows'->0->'extendedTimeline' AS timeline`, [orderId],
            );
            return Object.fromEntries(result.rows[0].timeline.map(event => [event.kind, new Date(event.at).toISOString()]));
        };
        expect(await times()).toEqual({
            preflight_created: '2026-08-09T23:50:00.000Z',
            order_created: '2026-08-09T23:55:00.000Z',
            payment_completed: '2026-08-10T00:00:00.000Z',
        });
        const legacy = await db.query<{ timeline: { kind: string }[] }>(
            `SELECT public.load_admin_order_detail_with_retained_link($1,NULL,1)->'rows'->0->'timeline' AS timeline`, [orderId],
        );
        expect(legacy.rows[0].timeline.map(event => event.kind)).toEqual(['order_created', 'payment_completed']);

        await db.query(`INSERT INTO public.analysis_requests(id,user_id,target_instagram_id,status,created_at,pipeline_version,current_step)
            VALUES ($1,$2,'example','failed','2026-08-10 00:02Z','v2','failed')`, [requestId, accountId]);
        await db.query(`UPDATE public.earlybird_orders SET status='analysis_in_progress',result_request_id=$2 WHERE id=$1`, [orderId, requestId]);
        await db.query(`INSERT INTO public.analysis_v2_failure_receipts VALUES ($1)`, [requestId]);
        await db.query(`INSERT INTO public.paid_coupon_pilot_recovery_holds VALUES ($1, now() + interval '1 hour')`, [orderId]);
        await db.query(`INSERT INTO public.earlybird_fulfillments(order_id,request_id,status,created_at,manual_review_at,last_error_code)
            VALUES ($1,$2,'manual_review','2026-08-10 00:00:08Z','2026-08-10 00:18:31Z','ANALYSIS_FAILED')`, [orderId, requestId]);

        await db.exec('SET ROLE service_role');
        try {
            expect(await times()).toMatchObject({
                analysis_waiting: '2026-08-10T00:00:08.000Z',
                analysis_requested: '2026-08-10T00:02:00.000Z',
                precision_review: '2026-08-10T00:18:31.000Z',
            });
        } finally {
            await db.exec('RESET ROLE');
        }
        await db.query(`DELETE FROM public.paid_coupon_pilot_recovery_holds WHERE order_id=$1`, [orderId]);
        await db.query(`INSERT INTO public.analysis_pipeline_jobs VALUES ($1,'retryable')`, [requestId]);
        for (let replay = 0; replay < 2; replay += 1) {
            await db.query(`UPDATE public.earlybird_fulfillments SET manual_review_at='2026-08-10 00:19:31Z' WHERE order_id=$1`, [orderId]);
        }
        await db.query(`UPDATE public.earlybird_fulfillments
            SET status='completed', request_id=NULL, manual_review_at=NULL, completed_at='2026-08-10 01:20Z'
            WHERE order_id=$1`, [orderId]);
        await db.query(`UPDATE public.earlybird_orders SET status='completed', result_request_id=NULL WHERE id=$1`, [orderId]);
        expect((await times()).precision_review).toBe('2026-08-10T00:19:31.000Z');
        const history = await db.query<{ times: string[] }>(
            `SELECT public.load_admin_order_detail_with_retained_link($1,NULL,1)->'rows'->0->'precisionReviewHistory' AS times`, [orderId],
        );
        expect(history.rows[0].times.map(at => new Date(at).toISOString())).toEqual([
            '2026-08-10T00:18:31.000Z', '2026-08-10T00:19:31.000Z',
        ]);

        // Simulate a completed legacy recovery with proof of review but no saved review time.
        await db.query(`DELETE FROM public.admin_order_precision_reviews WHERE order_id=$1`, [orderId]);
        await db.query(`INSERT INTO public.earlybird_basic_private_name_recoveries VALUES ($1,$2)`, [orderId, requestId]);
        const { rows } = await db.query<{ row: { precisionReviewTimeUnknown: boolean; extendedTimeline: { kind: string }[] } }>(
            `SELECT public.load_admin_order_detail_with_retained_link($1,NULL,1)->'rows'->0 AS row`, [orderId],
        );
        expect(rows[0].row.precisionReviewTimeUnknown).toBe(true);
        expect(rows[0].row.extendedTimeline.map(event => event.kind)).not.toContain('precision_review');
        await db.query(`DELETE FROM public.earlybird_basic_private_name_recoveries WHERE order_id=$1`, [orderId]);
        await db.query(`INSERT INTO public.earlybird_standard_narrative_replays VALUES ($1,$2,'profile_api_2345')`, [orderId, requestId]);
        for (const kind of ['narrative', 'profile_schema_0109', 'profile_api_2345', 'profile_api_0101']) {
            await db.query(`UPDATE public.earlybird_standard_narrative_replays SET replay_kind=$2 WHERE order_id=$1`, [orderId, kind]);
            const standard = await db.query<{ unknown: boolean }>(
                `SELECT (public.load_admin_order_detail_with_retained_link($1,NULL,1)->'rows'->0->>'precisionReviewTimeUnknown')::boolean AS unknown`, [orderId],
            );
            expect(standard.rows[0].unknown).toBe(true);
        }
    });

    it('filters withdrawn accounts before paging and preserves exact account search', async () => {
        const pending = 'ad809496-1cb8-4e4f-a081-8efc14a7a64c';
        const inactive = 'bd809496-1cb8-4e4f-a081-8efc14a7a64c';
        await db.query(`INSERT INTO public.users(id,email,provider,account_class,traffic_class,lifecycle,created_at)
            VALUES ($1,'pending@example.test','kakao','production','external','active','2026-01-01'),
                   ($2,'inactive@example.test','kakao','production','external','retired','2026-11-03')`, [pending, inactive]);
        await db.query(`UPDATE public.users SET created_at = '2026-11-03' WHERE id = $1`, [other]);
        await db.query(`UPDATE public.users SET created_at = '2026-02-01' WHERE id = $1`, [owner]);
        await db.query(`SELECT public.begin_account_deletion_v1($1)`, [pending]);
        const read = async (userId: string | null = null, cursorTime: string | null = null, cursorId: string | null = null) =>
            (await db.query<{ rows: Array<{ id: string; cursor_created_at: string }> }>(
                `SELECT public.load_admin_users_with_withdrawal($1,NULL,$2,$3,1,TRUE)->'rows' AS rows`, [userId, cursorTime, cursorId],
            )).rows[0].rows;

        await db.exec('SET ROLE service_role');
        try {
            const firstPage = await read();
            expect(firstPage).toMatchObject([{ id: owner, withdrawal_state: 'completed' }]);
            expect(await read(null, firstPage[0].cursor_created_at, owner))
                .toMatchObject([{ id: pending, withdrawal_state: 'in_progress' }]);
            expect(await read(other)).toEqual([]);
            expect(await read(inactive)).toEqual([]);
            expect(await read(owner)).toMatchObject([{ id: owner, withdrawal_state: 'completed' }]);
            expect((await db.query(`SELECT public.load_admin_users_with_withdrawal($1,NULL,NULL,NULL,1)->'rows' AS rows`, [other])).rows[0])
                .toMatchObject({ rows: [{ id: other, lifecycle: 'active' }] });
        } finally {
            await db.exec('RESET ROLE');
        }
    });

    it('rejects operator self-deletion', async () => {
        await db.query(`UPDATE public.users SET traffic_class='operator', lifecycle='active' WHERE id=$1`, [other]);
        await expect(db.query(`SELECT public.begin_account_deletion_v1($1)`, [other])).rejects.toThrow('ACCOUNT_DELETION_NOT_ALLOWED');
    });

    it('does not allow an active preflight to be marked scrubbed while PII remains', async () => {
        await db.query(`INSERT INTO public.analysis_preflights(
            id,user_id,target_instagram_id,target_full_name,exclusion_decision,status
        ) VALUES (
            '5d809496-1cb8-4e4f-a081-8efc14a7a64c',$1,'target_other','Other Target','skip','pending'
        )`, [other]);

        await expect(db.query(`UPDATE public.analysis_preflights
            SET pii_scrubbed_at = now() WHERE id = '5d809496-1cb8-4e4f-a081-8efc14a7a64c'`))
            .rejects.toThrow('analysis_preflights_timestamp_order_check');
    });

    it('finishes a phone-matched paid buyer, erasing contacts and keeping the order, results and images', async () => {
        const buyer = 'b1000000-0000-4000-8000-000000000001';
        const request = 'b1000000-0000-4000-8000-000000000002';
        const order = 'b1000000-0000-4000-8000-000000000003';
        const imageKey = `v1/${'a'.repeat(32)}/female/${'1'.repeat(32)}.webp`;
        await db.query(`INSERT INTO public.users(id,email,provider,name,nickname,profile_image,gender,birthyear,
            phone_number,phone_number_normalized,phone_number_verification_source,phone_number_verified_at,
            account_class,traffic_class,lifecycle)
            VALUES ($1,'buyer@example.test','kakao','구매자','닉네임','https://example.test/buyer.jpg','male','1995',
                '01012345678','+821012345678','kakao_rest_api','2026-12-01T00:00:00Z','production','external','active')`, [buyer]);
        await db.query(`INSERT INTO public.analysis_requests(id,user_id,target_instagram_id,status)
            VALUES ($1,$2,'buyer_target','completed')`, [request, buyer]);
        await db.query(`INSERT INTO public.analysis_results(id,request_id,suspect_instagram_id)
            VALUES ('b1000000-0000-4000-8000-000000000004',$1,'candidate_buyer')`, [request]);
        await db.query(`INSERT INTO public.analysis_v2_result_image_objects(request_id,kind,candidate_locator,status,object_key)
            VALUES ($1,'female','c1','ready',$2)`, [request, imageKey]);
        await db.query(`INSERT INTO public.earlybird_orders(id,user_id,target_instagram_id,target_followers_count,target_following_count,
            exclusion_decision,buyer_match_policy,expected_buyer_phone_number_normalized,expected_buyer_phone_verification_source,
            expected_buyer_phone_verified_at,disclosure_text,status,result_request_id,paid_at,actual_amount_krw,payment_id)
            VALUES ($1,$2,'buyer_target',10,11,'skip','verified_kakao_phone','+821012345678','kakao_rest_api',
                '2026-12-03T00:00:00Z','accepted','completed',$3,'2026-12-03T00:00:00Z',14900,'phone-payment')`, [order, buyer, request]);
        await db.query(`INSERT INTO public.paid_result_email_recipients(order_id,sealed_recipient) VALUES ($1,$2)`, [order, 'x'.repeat(40)]);

        await db.query(`SELECT public.begin_account_deletion_v1($1)`, [buyer]);
        expect((await db.query(`SELECT public.finalize_account_deletion_database_v2($1) AS result`, [buyer])).rows[0])
            .toEqual({ result: { state: 'database_purged' } });

        expect((await db.query(`SELECT name,nickname,profile_image,gender,birthyear,phone_number,phone_number_normalized,
            phone_number_verification_source,phone_number_verified_at,email FROM public.users WHERE id=$1`, [buyer])).rows[0]).toEqual({
            name: null, nickname: '닉네임', profile_image: null, gender: 'male', birthyear: '1995',
            phone_number: null, phone_number_normalized: null, phone_number_verification_source: null,
            phone_number_verified_at: null, email: `retired+${buyer.replaceAll('-', '')}@deleted.invalid`,
        });
        expect((await db.query(`SELECT buyer_match_policy,expected_buyer_phone_number_normalized,expected_buyer_phone_verification_source,
            expected_buyer_phone_verified_at,disclosure_text,status,payment_id,actual_amount_krw,target_instagram_id,result_request_id
            FROM public.earlybird_orders WHERE id=$1`, [order])).rows[0]).toEqual({
            buyer_match_policy: 'legacy_email', expected_buyer_phone_number_normalized: null,
            expected_buyer_phone_verification_source: null, expected_buyer_phone_verified_at: null,
            disclosure_text: 'accepted', status: 'completed', payment_id: 'phone-payment',
            actual_amount_krw: 14900, target_instagram_id: 'buyer_target', result_request_id: request,
        });
        expect((await db.query(`SELECT 1 FROM public.paid_result_email_recipients WHERE order_id=$1`, [order])).rows).toHaveLength(0);
        expect((await db.query(`SELECT suspect_instagram_id FROM public.analysis_results WHERE request_id=$1`, [request])).rows)
            .toEqual([{ suspect_instagram_id: 'candidate_buyer' }]);
        expect((await db.query(`SELECT object_key FROM public.analysis_v2_result_image_objects WHERE request_id=$1`, [request])).rows)
            .toEqual([{ object_key: imageKey }]);
        expect((await db.query(`SELECT finalize_account_deletion_database_v1 AS result
            FROM public.finalize_account_deletion_database_v1($1, '[]'::jsonb)`, [buyer])).rows[0])
            .toEqual({ result: { state: 'database_purged' } });
    });

    it('keeps the buyer phone snapshot immutable outside an account deletion', async () => {
        const buyer = 'b2000000-0000-4000-8000-000000000001';
        const order = 'b2000000-0000-4000-8000-000000000003';
        await db.query(`INSERT INTO public.users(id,email,provider,account_class,traffic_class,lifecycle)
            VALUES ($1,'active-buyer@example.test','kakao','production','external','active')`, [buyer]);
        await db.query(`INSERT INTO public.earlybird_orders(id,user_id,target_instagram_id,target_followers_count,target_following_count,
            exclusion_decision,buyer_match_policy,expected_buyer_phone_number_normalized,expected_buyer_phone_verification_source,
            expected_buyer_phone_verified_at,disclosure_text,status)
            VALUES ($1,$2,'buyer_target',10,11,'skip','verified_kakao_phone','+821012345678','kakao_rest_api',
                '2026-12-03T00:00:00Z','accepted','payment_pending')`, [order, buyer]);
        const scrub = `UPDATE public.earlybird_orders SET buyer_match_policy='legacy_email',
            expected_buyer_phone_number_normalized=NULL,expected_buyer_phone_verification_source=NULL,
            expected_buyer_phone_verified_at=NULL,disclosure_text='retained_order_ledger' WHERE id=$1`;

        await expect(db.query(scrub, [order])).rejects.toThrow('EARLYBIRD_BUYER_MATCH_SNAPSHOT_IMMUTABLE');
        await db.query(`SELECT public.begin_account_deletion_v1($1)`, [buyer]);
        await expect(db.query(scrub, [order])).rejects.toThrow('EARLYBIRD_BUYER_MATCH_SNAPSHOT_IMMUTABLE');
        await expect(db.query(`UPDATE public.earlybird_orders SET expected_buyer_phone_number_normalized='+821099999999'
            WHERE id=$1`, [order])).rejects.toThrow('EARLYBIRD_BUYER_MATCH_SNAPSHOT_IMMUTABLE');
    });
});
