import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    deliverClaimedCherryNotification, type CherryDeliveryDeps, type CherryNotificationRow, type CherryNotificationStore,
} from '@/lib/services/cherry/notifications';
import type { CherrySubscription } from '@/lib/services/cherry/store';

const migrations = [
    '20261123120000_create_cherry_service.sql', '20261123200000_add_namchin_reservation_variant.sql',
    '20261125120000_add_namchin_reservation_source.sql', '20261127200000_allow_namchin_reservation_ex_variant.sql',
    '20261129120000_allow_namchin_reservation_ig_source.sql', '20261129140000_add_cherry_subscription_attribution.sql',
    '20261201100000_cherry_open_billing.sql', '20261201300000_cherry_target_reports.sql',
].map(name => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
// Applied after the list: the migration test below replays the list's last file on its own.
const avatars = readFileSync(new URL('../../supabase/migrations/20261209090000_cherry_profile_avatars.sql', import.meta.url), 'utf8');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const THIRD = '33333333-3333-4333-8333-333333333333';
const OPERATOR = '44444444-4444-4444-8444-444444444444';
let db: PGlite;

async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
    return (await db.query<T>(sql, params)).rows[0];
}
async function rpc<T = Record<string, unknown>>(call: string, params: unknown[] = []): Promise<T> {
    return (await one<{ value: T }>(`select public.${call} as value`, params)).value;
}
async function count(sql: string, params: unknown[] = []): Promise<number> {
    return (await one<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).n;
}

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        create role anon nologin; create role authenticated nologin; create role service_role nologin;
        create table public.users (
            id uuid primary key, email text, provider text, lifecycle text not null default 'active',
            phone_number_normalized text, phone_number_verification_source text
        );
        create table public.analysis_requests (id uuid primary key default gen_random_uuid(), user_id uuid);
        create table public.analysis_preflights (id uuid primary key default gen_random_uuid(), user_id uuid);
        create table public.earlybird_orders (id uuid primary key default gen_random_uuid(), user_id uuid);
        create table public.namchin_launch_reservations (
            email text primary key, phone text not null unique, consented_at timestamptz not null default now()
        );
    `);
    for (const sql of migrations) await db.exec(sql);
    // Columns later migrations added to lookups, read by the retention batch the avatar migration replaces.
    await db.exec(`alter table public.cherry_target_checks add column if not exists analysis jsonb,
        add column if not exists profile_pic_url text, add column if not exists completed_at timestamptz,
        add column if not exists lease_token uuid, add column if not exists lease_expires_at timestamptz`);
    await db.exec(avatars);
}, 60_000);
afterAll(async () => db.close());

beforeEach(async () => {
    await db.exec(`
        truncate public.cherry_target_holds, public.cherry_target_reports, public.cherry_notifications, public.cherry_mutual_events,
            public.cherry_reports, public.cherry_relations, public.cherry_checks, public.cherry_refunds, public.cherry_payments,
            public.cherry_payment_events, public.cherry_provider_runs, public.cherry_subscriptions, public.cherry_target_checks,
            public.cherry_reservation_claims, public.cherry_target_blocks, public.cherry_capacity_waitlist, public.cherry_billing_keys,
            public.cherry_members, public.users, public.namchin_launch_reservations cascade;
        insert into public.users (id, email, provider, phone_number_normalized, phone_number_verification_source) values
            ('${USER}', 'me@example.com', 'kakao', '+821011112222', 'kakao_rest_api'),
            ('${OTHER}', 'other@example.com', 'kakao', '+821033334444', 'kakao_rest_api'),
            ('${THIRD}', 'third@example.com', 'kakao', '+821055556666', 'kakao_rest_api');
        update public.cherry_settings set sales_enabled = true, tester_user_ids = '{}', monitoring_enabled = true, notifications_enabled = true,
            payment_provider = 'groble', max_active_runs = 3, apify_limit_usd = 100, apify_usage_usd = 10, apify_observed_at = now();
        update public.cherry_offers set active = true, groble_product_id = 'prod_' || code, groble_payment_address = 'pay_' || code;
    `);
});

function relation(id: string, follower: boolean, following: boolean, extra: Record<string, unknown> = {}) {
    return { id, username: `u${id}`, full_name: null, is_private: false, is_verified: false, follower, following,
        follower_new: false, following_new: false, follower_misses: 0, following_misses: 0,
        follower_missing_since: null, following_missing_since: null, ...extra };
}
async function paidSubscription(user: string): Promise<string> {
    const check = await one<{ id: string }>(`
        insert into public.cherry_target_checks (user_id, username, status, result_code, instagram_id, followers_count, following_count)
        values ($1, 'target_user', 'done', 'ok', '9001', 400, 300) returning id`, [user]);
    const order = await rpc<{ orderRef: string; amountKrw: number; subscriptionId: string }>(
        // Since the open billing migration the card picks the early-bird month (7,900원) for everyone.
        'cherry_begin_checkout($1, $2, $3, $4)', [user, check.id, 'v1', 7900]);
    await rpc('cherry_record_payment($1,$2,$3,$4,$5,$6,now(),null)',
        [`evt_${user}`, 'groble', order.orderRef, `pay_${user}`, 'prod_earlybird_monthly', order.amountKrw]);
    return order.subscriptionId;
}
async function claimFor(subscriptionId: string) {
    const rows = await db.query<{ id: string; lease_token: string; subscription_id: string }>('select * from public.cherry_claim_checks(5, 300)');
    return rows.rows.find(row => row.subscription_id === subscriptionId)!;
}
async function applyCheck(subscriptionId: string, relations: Record<string, unknown>[]) {
    const check = await claimFor(subscriptionId);
    await rpc('cherry_apply_check($1,$2,$3)', [check.id, check.lease_token, JSON.stringify({
        followers: { count: 2, gap: 0 }, following: { count: 2, gap: 0 }, items: 4, mutuals: 1, relations, events: [],
    })]);
}
async function activate(user: string): Promise<string> {
    const subscriptionId = await paidSubscription(user);
    await applyCheck(subscriptionId, [relation('1', true, true), relation('2', true, false)]);
    return subscriptionId;
}
function report(ip = 'ip-1', username = 'target_user') {
    return rpc<{ outcome: string }>('cherry_submit_target_report($1,$2,$3,$4,$5,$6,$7)',
        [username, '010-1234-5678', 'self', '내 계정이에요', ip, 5, 300]);
}
async function openReport(): Promise<string> {
    return (await one<{ id: string }>(`select id from public.cherry_target_reports order by received_at limit 1`)).id;
}
function status(subscriptionId: string) {
    return one<{ status: string; status_reason: string | null }>('select status, status_reason from public.cherry_subscriptions where id = $1', [subscriptionId]);
}
function queue(subscriptionId: string, kind: string) {
    return rpc('cherry_queue_notification($1,$2,$3,$4)', [subscriptionId, kind, `${kind}:${subscriptionId}`, '{}']);
}

describe('cherry target reports', () => {
    it('stops every subscription of the reported account in one report', async () => {
        const mine = await activate(USER);
        const theirs = await activate(OTHER);
        for (const id of [mine, theirs]) await queue(id, 'renewal_due');
        const event = await one<{ id: string }>(`insert into public.cherry_mutual_events (subscription_id, check_id, kind, instagram_id, username, images)
            select $1, id, 'new', '77', 'u77', '[{"key":"k1"}]' from public.cherry_checks where subscription_id = $1 limit 1 returning id`, [mine]);

        expect(await report()).toEqual({ outcome: 'accepted' });

        for (const id of [mine, theirs]) expect(await status(id)).toEqual({ status: 'paused', status_reason: 'target_reported' });
        expect(await count(`public.cherry_notifications where kind = 'baseline_ready' and status = 'blocked'`)).toBe(2);
        expect(await count(`public.cherry_notifications where kind = 'renewal_due' and status = 'queued'`)).toBe(2);
        expect(await count('public.cherry_target_holds')).toBe(2);
        expect(await one(`select status, instagram_id, held_count, suspended_at is not null as stopped from public.cherry_target_reports`))
            .toEqual({ status: 'suspended', instagram_id: '9001', held_count: 2, stopped: true });
        expect(await rpc('cherry_target_suspended($1,$2)', ['9001', 'target_user'])).toBe(true);
        expect(await rpc('cherry_target_suspended($1,$2)', [null, 'Target_User'])).toBe(true);
        expect(await rpc('cherry_target_suspended($1,$2)', ['1234', 'someone_else'])).toBe(false);

        await db.exec(`update public.cherry_subscriptions set next_check_at = now() - interval '1 minute'`);
        expect(await rpc('cherry_enqueue_due(now())')).toEqual({ checks: 0 });
        await db.exec(`insert into public.cherry_checks (subscription_id, kind, check_date) values ('${mine}', 'daily', current_date)`);
        expect(await count('public.cherry_claim_checks(5, 300)')).toBe(0);

        expect(await rpc('cherry_mutual_report($1,$2)', [mine, USER])).toEqual({ suspended: true, username: 'target_user' });
        expect(await rpc('cherry_member_image($1,$2,$3)', [event.id, 0, USER])).toEqual({ key: 'k1', suspended: true });
        expect(await rpc('cherry_member_image($1,$2,$3)', [event.id, 0, OTHER])).toBeNull();
    });

    it('blocks the account for good on confirmation, refunds the rest and refuses it again', async () => {
        const mine = await activate(USER);
        const theirs = await activate(OTHER);
        await report();
        expect(await rpc('cherry_confirm_target_report($1,$2,$3)', [await openReport(), OPERATOR, '본인 확인']))
            .toMatchObject({ outcome: 'done', ended: 2 });

        for (const id of [mine, theirs]) expect(await status(id)).toEqual({ status: 'ended', status_reason: 'target_reported' });
        expect(await one('select username, instagram_id from public.cherry_target_blocks')).toEqual({ username: 'target_user', instagram_id: '9001' });
        expect(await count(`public.cherry_refunds where reason = 'target_reported' and status = 'manual_required' and amount_krw > 7000`)).toBe(2);
        expect(await count(`public.cherry_notifications where kind = 'target_unavailable' and payload ->> 'code' = 'blocked'`)).toBe(2);
        expect(await count('public.cherry_target_holds')).toBe(0);
        expect(await one(`select status, confirmed_by from public.cherry_target_reports`)).toEqual({ status: 'confirmed', confirmed_by: OPERATOR });
        expect(await rpc('cherry_confirm_target_report($1,$2,$3)', [await openReport(), OPERATOR, null])).toEqual({ outcome: 'not_allowed' });

        const check = await one<{ id: string }>(`
            insert into public.cherry_target_checks (user_id, username, status, result_code, instagram_id, followers_count, following_count)
            values ($1, 'target_user', 'done', 'ok', '9001', 400, 300) returning id`, [THIRD]);
        expect(await rpc('cherry_begin_checkout($1,$2,$3,$4)', [THIRD, check.id, 'v1', 9900])).toEqual({ outcome: 'target_blocked' });
        expect(await rpc('cherry_target_suspended($1,$2)', ['9001', 'target_user'])).toBe(true);
    });

    it('resumes only after the last open report about the account is released', async () => {
        const mine = await activate(USER);
        await report('ip-1');
        await report('ip-2');
        const [first, second] = (await db.query<{ id: string }>('select id from public.cherry_target_reports order by received_at')).rows;

        expect(await rpc('cherry_release_target_report($1,$2,$3)', [first.id, OPERATOR, null])).toMatchObject({ outcome: 'done', resumed: 0 });
        expect((await status(mine)).status).toBe('paused');
        expect(await rpc('cherry_release_target_report($1,$2,$3)', [second.id, OPERATOR, '다른 사람'])).toMatchObject({ outcome: 'done', resumed: 1 });

        expect(await status(mine)).toEqual({ status: 'active', status_reason: null });
        expect(await count('public.cherry_target_holds')).toBe(0);
        expect(await count(`public.cherry_notifications where kind = 'baseline_ready' and status = 'queued'`)).toBe(1);
        expect(await one(`select status, released_by, resolution_note from public.cherry_target_reports where id = $1`, [second.id]))
            .toEqual({ status: 'released', released_by: OPERATOR, resolution_note: '다른 사람' });
        expect(await rpc('cherry_subscription_suspended($1)', [mine])).toBe(false);
        expect(await rpc('cherry_release_target_report($1,$2,$3)', [second.id, OPERATOR, null])).toEqual({ outcome: 'not_allowed' });
    });

    it('keeps the stop on the account id when its handle changes', async () => {
        const mine = await activate(USER);
        await report();
        await db.exec(`update public.cherry_subscriptions set target_username = 'renamed_user' where id = '${mine}'`);
        expect(await rpc('cherry_subscription_suspended($1)', [mine])).toBe(true);
        // A handle that matches nothing is still stopped by its name alone.
        await report('ip-2', 'nobody_here');
        expect(await one(`select instagram_id from public.cherry_target_reports where username = 'nobody_here'`)).toEqual({ instagram_id: null });
        expect(await rpc('cherry_target_suspended($1,$2)', [null, 'nobody_here'])).toBe(true);
    });

    it('does not send a result notice the worker took just before the report', async () => {
        const mine = await activate(USER);
        await db.exec(`update public.cherry_notifications set send_after = now()`);
        const store: CherryNotificationStore = {
            claim: async () => (await db.query<CherryNotificationRow>('select * from public.cherry_claim_notifications(1, 120, true)')).rows[0] ?? null,
            loadSubscription: id => one<CherrySubscription>('select * from public.cherry_subscriptions where id = $1', [id]),
            loadAccounts: async () => [],
            loadMutualCounts: async () => ({ public: 1, private: 0 }),
            isSuspended: target => rpc<boolean>('cherry_target_suspended($1,$2)', [target.instagramId, target.username]),
            settle: async (row, patch) => {
                await db.query(`update public.cherry_notifications set status = $2, error_code = $3, lease_token = null, lease_expires_at = null
                    where id = $1 and status = 'sending' and lease_token = $4`, [row.id, patch.status, patch.error_code ?? null, row.lease_token]);
            },
        };
        const taken = await store.claim();
        expect(taken?.kind).toBe('baseline_ready');
        await report();
        expect(await count(`public.cherry_notifications where status = 'sending'`)).toBe(1);

        const sendSolapi = vi.fn(async () => ({ groupId: 'G' }));
        const deps: CherryDeliveryDeps = {
            solapi: { apiKey: 'k', apiSecret: 's', sender: '0212345678', channelId: 'pf', templates: {} },
            email: null, sendSolapi, sendEmail: vi.fn(async () => 'e'),
        };
        expect(await deliverClaimedCherryNotification(taken!, store, deps)).toBe('blocked');
        expect(sendSolapi).not.toHaveBeenCalled();
        expect(await one('select status, error_code from public.cherry_notifications where subscription_id = $1', [mine]))
            .toEqual({ status: 'blocked', error_code: 'target_reported' });
    });

    it('lets the worker stop a subscription paid after the report', async () => {
        await report();
        const later = await paidSubscription(USER);
        expect((await status(later)).status).toBe('preparing');
        expect(await rpc('cherry_hold_reported_subscription($1)', [later])).toEqual({ held: true });
        expect(await status(later)).toEqual({ status: 'paused', status_reason: 'target_reported' });
        expect(await one('select held_count from public.cherry_target_reports')).toEqual({ held_count: 1 });

        await db.exec(`update public.cherry_target_reports set status = 'released'`);
        const unrelated = await paidSubscription(OTHER);
        expect(await rpc('cherry_hold_reported_subscription($1)', [unrelated])).toEqual({ held: false });
        expect((await status(unrelated)).status).toBe('preparing');
    });

    it('shows one report page per subscription that follows the latest list', async () => {
        const mine = await activate(USER);
        const first = await rpc<Record<string, unknown>>('cherry_mutual_report($1,$2)', [mine, USER]);
        expect(first).toMatchObject({
            suspended: false, username: 'target_user', status: 'active', total: 1, public: 1, private: 0,
            accounts: [{ username: 'u1', fullName: null, isPrivate: false }],
        });
        await db.exec(`update public.cherry_subscriptions set last_checked_at = now() - interval '1 day' where id = '${mine}'`);
        await db.exec(`insert into public.cherry_checks (subscription_id, kind, check_date) values ('${mine}', 'daily', current_date)`);
        await applyCheck(mine, [relation('2', true, true, { following_new: true, is_private: true })]);

        const next = await rpc<Record<string, unknown> & { checkedAt: string }>('cherry_mutual_report($1,$2)', [mine, USER]);
        expect(next).toMatchObject({
            total: 2, public: 1, private: 1,
            accounts: [{ username: 'u2', fullName: null, isPrivate: true }, { username: 'u1', fullName: null, isPrivate: false }],
        });
        expect(Date.parse(next.checkedAt)).toBeGreaterThan(Date.parse(String(first.checkedAt)) - 1);
        expect(Date.now() - Date.parse(next.checkedAt)).toBeLessThan(60_000);
        expect(await rpc('cherry_mutual_report($1,$2)', [mine, OTHER])).toBeNull();
    });

    it('keeps the pictures of the registered account and current mutuals, and stores each picture once', async () => {
        const mine = await activate(USER);
        const key = (n: number) => `cherry/v1/${'a'.repeat(32)}/${String(n).repeat(32)}.webp`;
        const link = (anchor: string) => ({ url: `https://scontent.cdninstagram.com/v/${anchor}?oe=6A000000`, anchor });
        // '2' follows only one way and '3' is unknown: neither is kept.
        expect(await rpc('cherry_note_avatars($1,$2)', [mine, JSON.stringify([
            { id: '9001', ...link('t1.jpg') }, { id: '1', ...link('p1.jpg') }, { id: '2', ...link('p2.jpg') }, { id: '3', ...link('p3.jpg') },
        ])])).toBe(2);
        const claimed = await rpc<{ instagramId: string; anchor: string; subscriptionId: string }[]>('cherry_claim_avatars($1)', [10]);
        expect(claimed.map(row => row.instagramId).sort()).toEqual(['1', '9001']);
        expect(await rpc('cherry_claim_avatars($1)', [10])).toEqual([]);
        await rpc('cherry_settle_avatars($1)', [JSON.stringify(claimed.map((row, index) => ({ ...row, key: key(index + 1) })))]);

        const shown = await rpc<{ avatar: string; accounts: { avatar: string | null; instagramId: string }[] }>('cherry_mutual_report($1,$2)', [mine, USER]);
        expect(shown.avatar).toMatch(/^[0-9a-f]{10}$/);
        expect(shown.accounts).toEqual([expect.objectContaining({ instagramId: '1', avatar: expect.stringMatching(/^[0-9a-f]{10}$/) })]);
        expect(await rpc('cherry_member_avatar($1,$2,$3)', [mine, '1', USER])).toMatchObject({ key: expect.stringMatching(/^cherry\/v1\//), suspended: false });
        expect(await rpc('cherry_member_avatar($1,$2,$3)', [mine, '1', OTHER])).toBeNull();

        // The same picture again is left alone; a new one is copied again.
        expect(await rpc('cherry_note_avatars($1,$2)', [mine, JSON.stringify([{ id: '1', ...link('p1.jpg') }])])).toBe(0);
        expect(await rpc('cherry_note_avatars($1,$2)', [mine, JSON.stringify([{ id: '1', ...link('p1b.jpg') }])])).toBe(1);
        // Three failed copies give the picture up until a newer one appears.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            await db.exec(`update public.cherry_avatars set next_attempt_at = now() - interval '1 second'`);
            const [row] = await rpc<{ instagramId: string; anchor: string; subscriptionId: string }[]>('cherry_claim_avatars($1)', [10]);
            await rpc('cherry_settle_avatars($1)', [JSON.stringify([{ ...row, key: null }])]);
        }
        await db.exec(`update public.cherry_avatars set next_attempt_at = now() - interval '1 second'`);
        expect(await rpc('cherry_claim_avatars($1)', [10])).toEqual([]);
        expect(await rpc('cherry_note_avatars($1,$2)', [mine, JSON.stringify([{ id: '1', ...link('p1b.jpg') }])])).toBe(0);
        expect((await rpc<{ accounts: { avatar: string | null }[] }>('cherry_mutual_report($1,$2)', [mine, USER])).accounts[0].avatar)
            .toBe(shown.accounts[0].avatar);
    });

    it('keeps the stored pictures after the subscription ends and forgets them only with the account', async () => {
        const mine = await activate(USER);
        await rpc('cherry_note_avatars($1,$2)', [mine, JSON.stringify([{ id: '1', url: 'https://scontent.cdninstagram.com/v/p1.jpg', anchor: 'p1.jpg' }])]);
        // A picture handed back untried is not counted as a failure and can be taken again at once.
        const [first] = await rpc<Record<string, string>[]>('cherry_claim_avatars($1)', [10]);
        await rpc('cherry_settle_avatars($1)', [JSON.stringify([{ ...first, key: null, released: true }])]);
        const [row] = await rpc<Record<string, string>[]>('cherry_claim_avatars($1)', [10]);
        expect(row.instagramId).toBe('1');
        const stored = `cherry/v1/${'b'.repeat(32)}/${'c'.repeat(32)}.webp`;
        expect(await rpc('cherry_settle_avatars($1)', [JSON.stringify([{ ...row, key: stored }])])).toEqual({ settled: 1, orphans: [] });
        expect(await rpc('cherry_account_image_keys($1)', [USER])).toEqual([stored]);

        await db.exec(`update public.cherry_subscriptions set status = 'ended', ended_at = now() - interval '31 days' where id = '${mine}'`);
        await rpc('cherry_retention_batch($1)', [50]);
        expect((await one<{ purged_at: string | null }>('select purged_at from public.cherry_subscriptions where id = $1', [mine])).purged_at).not.toBeNull();
        expect(await count('public.cherry_avatars where image_key = $1', [stored])).toBe(1);

        expect(await rpc('cherry_forget_account_avatars($1)', [USER])).toEqual([stored]);
        expect(await count('public.cherry_avatars')).toBe(0);
        // A copy that finishes after the account went has nothing to attach to: its key comes back for deletion.
        expect(await rpc('cherry_settle_avatars($1)', [JSON.stringify([{ ...row, key: stored }])])).toEqual({ settled: 0, orphans: [stored] });
    });

    it('gives the paused time back on release and keeps a payment made during the hold', async () => {
        const mine = await activate(USER);
        await report();
        // Ten days on hold, and the paid month ran out five days ago.
        await db.exec(`update public.cherry_target_holds set held_at = now() - interval '10 days';
            update public.cherry_subscriptions set current_period_end = now() - interval '5 days' where id = '${mine}';
            update public.cherry_payments set period_end = now() - interval '5 days' where subscription_id = '${mine}'`);
        expect(await rpc('cherry_release_target_report($1,$2,$3)', [await openReport(), OPERATOR, null])).toMatchObject({ resumed: 1 });
        const back = await one<{ status: string; days: number; paid_days: number }>(`select status,
            round(extract(epoch from current_period_end - now()) / 86400) as days,
            (select round(extract(epoch from period_end - now()) / 86400) from public.cherry_payments where subscription_id = $1) as paid_days
            from public.cherry_subscriptions where id = $1`, [mine]);
        expect({ ...back, days: Number(back.days), paid_days: Number(back.paid_days) }).toEqual({ status: 'active', days: 5, paid_days: 5 });
        await rpc('cherry_enqueue_due(now())');
        expect((await status(mine)).status).toBe('active');
        expect(await count(`public.cherry_notifications where kind in ('subscription_lapsed', 'payment_failed')`)).toBe(0);

        // A lapsed plan renewed while on hold comes back active, not lapsed.
        const theirs = await activate(OTHER);
        await db.exec(`update public.cherry_subscriptions set status = 'past_due', status_reason = 'renewal_required',
            current_period_end = now() - interval '1 day' where id = '${theirs}'`);
        await report('ip-2');
        expect(await status(theirs)).toEqual({ status: 'paused', status_reason: 'target_reported' });
        await db.exec(`update public.cherry_subscriptions set status_reason = null, current_period_end = now() + interval '30 days' where id = '${theirs}'`);
        expect(await rpc('cherry_release_target_report($1,$2,$3)', [
            (await one<{ id: string }>(`select id from public.cherry_target_reports where status = 'suspended'`)).id, OPERATOR, null,
        ])).toMatchObject({ resumed: 2 });
        expect(await status(theirs)).toEqual({ status: 'active', status_reason: null });
    });

    it('does not bring back notices of a subscription that ended while on hold', async () => {
        const mine = await activate(USER);
        await report();
        await db.exec(`update public.cherry_subscriptions set status = 'ended', status_reason = 'target_private' where id = '${mine}'`);
        expect(await rpc('cherry_release_target_report($1,$2,$3)', [await openReport(), OPERATOR, null])).toEqual({ outcome: 'done', resumed: 0 });
        expect(await status(mine)).toEqual({ status: 'ended', status_reason: 'target_private' });
        expect(await count(`public.cherry_notifications where kind = 'baseline_ready' and status = 'blocked'`)).toBe(1);
        expect(await count('public.cherry_target_holds')).toBe(0);
    });

    it('stops subscriptions under an old handle once the worker finds the reported account', async () => {
        const mine = await activate(USER);
        await report('ip-1', 'new_handle');
        expect((await status(mine)).status).toBe('active');
        expect(await db.query('select username from public.cherry_report_accounts_pending(5)').then(result => result.rows))
            .toEqual([{ username: 'new_handle' }]);
        expect(await rpc('cherry_set_report_account($1,$2)', [await openReport(), '9001'])).toEqual({ held: 1 });
        expect(await status(mine)).toEqual({ status: 'paused', status_reason: 'target_reported' });
        expect(await one('select instagram_id, held_count from public.cherry_target_reports')).toEqual({ instagram_id: '9001', held_count: 1 });
        expect(await count('public.cherry_report_accounts_pending(5)')).toBe(0);
        // A handle that does not exist is looked up once.
        await report('ip-2', 'no_such_handle');
        const missing = (await one<{ id: string }>(`select id from public.cherry_target_reports where username = 'no_such_handle'`)).id;
        expect(await rpc('cherry_set_report_account($1,$2)', [missing, null])).toEqual({ held: 0 });
        expect(await count('public.cherry_report_accounts_pending(5)')).toBe(0);
    });

    it('limits reports per visitor and per day', async () => {
        for (let index = 0; index < 5; index += 1) expect((await report('ip-x', `name_${index}`)).outcome).toBe('accepted');
        expect((await report('ip-x', 'name_5')).outcome).toBe('limited');
        expect(await rpc('cherry_submit_target_report($1,$2,$3,$4,$5,$6,$7)', ['other_name', 'a@b.co', 'proxy', '', 'ip-y', 5, 5]))
            .toEqual({ outcome: 'limited' });
    });

    it('queues one welcome notice per new paid subscription', async () => {
        await paidSubscription(USER);
        expect(await rpc('cherry_queue_welcome($1)', [10])).toBe(1);
        expect(await rpc('cherry_queue_welcome($1)', [10])).toBe(0);
        expect(await count(`public.cherry_notifications where kind = 'welcome' and status = 'queued'`)).toBe(1);
    });

    it('is closed to browser roles', async () => {
        for (const role of ['anon', 'authenticated']) {
            await db.exec(`set role ${role}`);
            await expect(db.query('select * from public.cherry_target_reports')).rejects.toThrow('permission denied');
            await expect(db.query(`select public.cherry_target_suspended(null, 'x')`)).rejects.toThrow('permission denied');
            await expect(db.query('select * from public.cherry_avatars')).rejects.toThrow('permission denied');
            await expect(db.query(`select public.cherry_claim_avatars(1)`)).rejects.toThrow('permission denied');
            await expect(db.query(`select public.cherry_forget_account_avatars('${USER}')`)).rejects.toThrow('permission denied');
            await expect(db.query(`select public.cherry_submit_target_report('x','x@y.co','self','','ip',5,300)`)).rejects.toThrow('permission denied');
            await db.exec('reset role');
        }
        await db.exec('set role service_role');
        await expect(db.query(`select public.cherry_target_suspended(null, 'x')`)).resolves.toBeTruthy();
        await db.exec('reset role');
    });
});

describe('cherry target report migration', () => {
    it('keeps every value another migration already added to a check', async () => {
        const fresh = await PGlite.create();
        await fresh.exec(`
            create role anon nologin; create role authenticated nologin; create role service_role nologin;
            create table public.users (id uuid primary key, email text, provider text, lifecycle text not null default 'active',
                phone_number_normalized text, phone_number_verification_source text);
            create table public.analysis_requests (id uuid primary key default gen_random_uuid(), user_id uuid);
            create table public.analysis_preflights (id uuid primary key default gen_random_uuid(), user_id uuid);
            create table public.earlybird_orders (id uuid primary key default gen_random_uuid(), user_id uuid);
            create table public.namchin_launch_reservations (email text primary key, phone text not null unique, consented_at timestamptz not null default now());
        `);
        for (const sql of migrations.slice(0, -1)) await fresh.exec(sql);
        await fresh.exec(`alter table public.cherry_refunds drop constraint cherry_refunds_reason_check;
            alter table public.cherry_refunds add constraint cherry_refunds_reason_check
                check (reason in ('operator', 'baseline_failed', 'target_blocked', 'groble_6m_refund', 'TargetX'))`);
        await fresh.exec(migrations.at(-1)!);
        const definition = (await fresh.query<{ d: string }>(`select pg_get_constraintdef(oid) as d from pg_constraint
            where conname = 'cherry_refunds_reason_check'`)).rows[0].d;
        for (const value of ['groble_6m_refund', 'TargetX', 'target_reported', 'operator']) expect(definition).toContain(`'${value}'`);
        await fresh.close();
    }, 60_000);
});
