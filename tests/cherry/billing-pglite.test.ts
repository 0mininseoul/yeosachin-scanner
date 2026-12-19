import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// The Cherry schema in order, then the 12/1 open billing migration under test.
const migrations = [
    '20261123120000_create_cherry_service.sql', '20261123200000_add_namchin_reservation_variant.sql',
    '20261125120000_add_namchin_reservation_source.sql', '20261127200000_allow_namchin_reservation_ex_variant.sql',
    '20261129120000_allow_namchin_reservation_ig_source.sql', '20261129140000_add_cherry_subscription_attribution.sql',
    '20261201100000_cherry_open_billing.sql', '20261201300000_cherry_target_reports.sql', '20261208180000_cherry_regular_price_offers.sql',
    '20261208190000_cherry_zero_amount_subscription_payment.sql',
    '20261208213000_cherry_tester_zero_amount_payment.sql', '20261209090000_cherry_profile_avatars.sql',
    '20261219100000_cherry_member_withdrawal.sql', '20261219125000_cherry_withdrawal_reasons.sql',
].map(name => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DAY = 86_400_000;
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
        create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
        create table public.users (
            id uuid primary key, email text, name text, provider text, lifecycle text not null default 'active',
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
}, 60_000);
afterAll(async () => db.close());

beforeEach(async () => {
    await db.exec(`
        truncate public.cherry_notifications, public.cherry_mutual_events, public.cherry_reports, public.cherry_relations,
            public.cherry_checks, public.cherry_refunds, public.cherry_payments, public.cherry_payment_events,
            public.cherry_provider_runs, public.cherry_subscriptions, public.cherry_target_checks,
            public.cherry_reservation_claims, public.cherry_reservation_claim_attempts, public.cherry_target_blocks,
            public.cherry_capacity_waitlist, public.cherry_billing_keys, public.cherry_members, public.users,
            public.namchin_launch_reservations cascade;
        insert into public.users (id, email, provider, phone_number_normalized, phone_number_verification_source) values
            ('${USER}', 'me@example.com', 'kakao', '+821011112222', 'kakao_rest_api'),
            ('${OTHER}', 'other@example.com', 'kakao', '+821033334444', 'kakao_rest_api');
        update public.cherry_settings set sales_enabled = true, tester_user_ids = '{}', monitoring_enabled = true,
            notifications_enabled = true, payment_provider = 'groble', apify_limit_usd = 100, apify_usage_usd = 10,
            apify_observed_at = now();
        update public.cherry_offers set groble_product_id = null;
        -- The earlybird era, whatever the day the suite runs: earlybird until tomorrow, the list price from then.
        update public.cherry_offers set ends_at = now() + interval '1 day' where code in ('earlybird_monthly', 'earlybird_6m');
        update public.cherry_offers set starts_at = now() + interval '1 day' where code in ('regular_monthly', 'regular_6m');
    `);
});

const reserve = (email: string, phone: string) =>
    db.query('insert into public.namchin_launch_reservations (email, phone) values ($1, $2)', [email, phone]);
const nextBilling = (months: number) => new Date(Date.now() + months * 30 * DAY).toISOString().slice(0, 10);
const kstMidnight = (date: string) => new Date(`${date}T00:00:00+09:00`).toISOString();

async function targetCheck(): Promise<string> {
    return (await one<{ id: string }>(`
        insert into public.cherry_target_checks (username, status, result_code, instagram_id, followers_count, following_count)
        values ('target_user', 'done', 'ok', '9001', 400, 300) returning id`)).id;
}
async function checkout(user: string, code: string, amount: number) {
    return rpc<Record<string, string & number>>('cherry_begin_plan_checkout($1,$2,$3,$4,$5,$6,$7)',
        [user, await targetCheck(), 'cherry-2026-12-v1', code, amount, null, null]);
}
interface Charge { event?: string; payment?: string; reason?: 'INITIAL' | 'RENEWAL'; round?: number; next?: string; months?: number; amount?: number }
async function charge(order: Record<string, unknown>, charge: Charge = {}) {
    return rpc<{ disposition: string; subscriptionId?: string }>(
        'cherry_record_subscription_payment($1,$2,$3,$4,$5,now(),$6,$7,$8::date,$9,null)', [
            charge.event ?? 'evt_1', order.orderRef, charge.payment ?? 'mu_1', 'gprod', charge.amount ?? order.amountKrw,
            charge.reason ?? 'INITIAL', charge.round ?? 1, charge.next ?? nextBilling(1), charge.months ?? 1,
        ]);
}
async function lifecycle(order: Record<string, unknown>, event: string, type: string, final = false) {
    return rpc<{ disposition: string }>('cherry_record_subscription_event($1,$2,$3,$4,$5,now(),$6)',
        [event, type, order.orderRef, `attempt_${event}`, Number(order.amountKrw), final]);
}
async function storeFirstList() {
    const check = await one<{ id: string; lease_token: string }>('select * from public.cherry_claim_checks(5, 300)');
    await rpc('cherry_apply_check($1,$2,$3)', [check.id, check.lease_token, JSON.stringify({
        followers: { count: 1, gap: 0 }, following: { count: 1, gap: 0 }, items: 2, mutuals: 1, events: [],
        relations: [{ id: '1', username: 'u1', full_name: null, is_private: false, is_verified: false, follower: true, following: true,
            follower_new: false, following_new: false, follower_misses: 0, following_misses: 0,
            follower_missing_since: null, following_missing_since: null }],
    })]);
}
async function subscription(id: unknown) {
    return one<Record<string, unknown>>('select * from public.cherry_subscriptions where id = $1', [id]);
}
async function startMonthly() {
    const order = await checkout(USER, 'earlybird_monthly', 7900);
    const next = nextBilling(1);
    expect((await charge(order, { next })).disposition).toBe('activated');
    await storeFirstList();
    return { order, next, subscriptionId: order.subscriptionId };
}

describe('cherry plan offers and checkout', () => {
    it('offers early-bird plans to members and reservation plans to reservation holders until 2027-11-30', async () => {
        const offers = (user: string, at = 'now()') => db.query<Record<string, unknown>>(
            `select code, price_krw, billing_months, audience, groble_payment_address from public.cherry_resolve_plan_offers($1, ${at})`, [user],
        ).then(result => result.rows);
        expect(await offers(USER)).toEqual([
            { code: 'earlybird_monthly', price_krw: 7900, billing_months: 1, audience: 'everyone', groble_payment_address: 'KEKYDL' },
            { code: 'earlybird_6m', price_krw: 39000, billing_months: 6, audience: 'everyone', groble_payment_address: 'VFVdLk' },
        ]);
        await reserve('me@example.com', '+821099998888');
        expect(await offers(USER)).toEqual([
            { code: 'reservation', price_krw: 4900, billing_months: 1, audience: 'reservation', groble_payment_address: 'EkE6Vv' },
            { code: 'reservation_6m', price_krw: 27000, billing_months: 6, audience: 'reservation', groble_payment_address: 'KVEWDL' },
        ]);
        expect((await offers(USER, `'2027-11-30T23:59:00+09'`)).map(row => row.code)).toEqual(['reservation', 'reservation_6m']);
        expect((await offers(USER, `'2027-12-01T00:00:00+09'`)).map(row => row.code)).toEqual(['regular_monthly', 'regular_6m']);
        expect(await one('select price_krw, active from public.cherry_offers where code = $1', ['standard'])).toEqual({ price_krw: 10000, active: false });
    });

    it('sells the list price on the same Groble pages once the earlybird ends', async () => {
        // The boundary as beforeEach set it, not a second now() that may have moved on.
        const offers = (at: string) => db.query<Record<string, unknown>>(
            `select code, price_krw, groble_payment_address from public.cherry_resolve_plan_offers($1,
                (select ends_at from public.cherry_offers where code = 'earlybird_monthly') ${at})`, [USER],
        ).then(result => result.rows);
        expect((await offers(`- interval '1 microsecond'`)).map(row => row.code)).toEqual(['earlybird_monthly', 'earlybird_6m']);
        expect(await offers('')).toEqual([
            { code: 'regular_monthly', price_krw: 10000, groble_payment_address: 'KEKYDL' },
            { code: 'regular_6m', price_krw: 60000, groble_payment_address: 'VFVdLk' },
        ]);
        await db.exec(`
            update public.cherry_offers set ends_at = now() - interval '1 second' where code in ('earlybird_monthly', 'earlybird_6m');
            update public.cherry_offers set starts_at = now() - interval '1 second' where code in ('regular_monthly', 'regular_6m');
        `);
        expect(await checkout(USER, 'earlybird_6m', 39000)).toEqual({ outcome: 'offer_unavailable' });
        expect(await checkout(USER, 'regular_6m', 60000)).toMatchObject({ outcome: 'ready', provider: 'groble', amountKrw: 60000, grobleAddress: 'VFVdLk' });
    });

    it('starts a checkout only for an offer the member can buy, at the price shown', async () => {
        expect(await checkout(USER, 'reservation_6m', 27000)).toEqual({ outcome: 'offer_unavailable' });
        expect(await checkout(USER, 'earlybird_6m', 4900)).toEqual({ outcome: 'price_changed', amountKrw: 39000 });
        const six = await checkout(USER, 'earlybird_6m', 39000);
        expect(six).toMatchObject({ outcome: 'ready', provider: 'groble', amountKrw: 39000, grobleAddress: 'VFVdLk' });
        const monthly = await checkout(USER, 'earlybird_monthly', 7900);
        expect(monthly).toMatchObject({ outcome: 'ready', amountKrw: 7900, grobleAddress: 'KEKYDL' });
        expect(monthly.orderRef).not.toBe(six.orderRef);
        expect(await one('select status from public.cherry_payments where order_ref = $1', [six.orderRef])).toEqual({ status: 'canceled' });
        await db.exec(`update public.cherry_settings set payment_provider = 'toss'`);
        expect(await checkout(USER, 'earlybird_6m', 39000)).toEqual({ outcome: 'payment_unavailable' });
    });
});

describe('cherry recurring webhooks', () => {
    it('starts the six-month period from the first payment and keeps it after the first list', async () => {
        const order = await checkout(USER, 'earlybird_6m', 39000);
        const next = nextBilling(6);
        expect(await charge(order, { next, months: 6 })).toMatchObject({ disposition: 'activated', subscriptionId: order.subscriptionId });
        const row = await subscription(order.subscriptionId);
        expect(row).toMatchObject({ status: 'preparing', groble_cycle_months: 6, price_lock_until: null, offer_code: 'earlybird_6m' });
        expect(new Date(String(row.current_period_end)).toISOString()).toBe(kstMidnight(next));
        expect(await one('select groble_product_id from public.cherry_offers where code = $1', ['earlybird_6m'])).toEqual({ groble_product_id: 'gprod' });
        await storeFirstList();
        const active = await subscription(order.subscriptionId);
        expect(active.status).toBe('active');
        expect(new Date(String(active.current_period_end)).toISOString()).toBe(kstMidnight(next));
        const payment = await one<{ period_end: string }>('select period_end from public.cherry_payments where order_ref = $1', [order.orderRef]);
        expect(new Date(payment.period_end).toISOString()).toBe(kstMidnight(next));
    });

    it('extends the period once per renewal round, however often it is delivered', async () => {
        const { order, subscriptionId } = await startMonthly();
        const next = nextBilling(2);
        const renewal = { reason: 'RENEWAL', round: 2, next, event: 'evt_2', payment: 'mu_2' } as const;
        expect((await charge(order, renewal)).disposition).toBe('renewed');
        expect((await charge(order, renewal)).disposition).toBe('duplicate_event');
        expect((await charge(order, { ...renewal, event: 'evt_2b' })).disposition).toBe('duplicate_payment');
        expect((await charge(order, { ...renewal, event: 'evt_2c', payment: 'mu_2c' })).disposition).toBe('duplicate_round');
        expect(await count('public.cherry_payments where granted')).toBe(2);
        const row = await subscription(subscriptionId);
        expect(new Date(String(row.current_period_end)).toISOString()).toBe(kstMidnight(next));
        expect(await one('select cycle, status, amount_krw from public.cherry_payments where provider_payment_id = $1', ['mu_2']))
            .toEqual({ cycle: 2, status: 'paid', amount_krw: 7900 });
        expect((await charge(order, { ...renewal, round: 3, event: 'evt_3', payment: 'mu_3', amount: 9900 })).disposition).toBe('review');
        expect(await count('public.cherry_payments where granted')).toBe(2);
    });

    it('activates a tester\'s 0원 first payment (a 100% coupon) but no one else\'s', async () => {
        await db.query('update public.cherry_settings set tester_user_ids = $1', [[USER]]);
        const order = await checkout(USER, 'earlybird_monthly', 7900);
        expect(await charge(order, { amount: 0 })).toMatchObject({ disposition: 'activated' });
        // Paid: the subscription prepares its first list like any paid order.
        expect((await subscription(order.subscriptionId)).status).toBe('preparing');
        expect(await one('select status, granted, amount_krw from public.cherry_payments where order_ref = $1', [order.orderRef]))
            .toEqual({ status: 'paid', granted: true, amount_krw: 7900 });
        expect(await one('select amount_krw, disposition from public.cherry_payment_events where event_id = $1', ['evt_1']))
            .toEqual({ amount_krw: 0, disposition: 'activated' });

        const other = await checkout(OTHER, 'earlybird_monthly', 7900);
        expect(await charge(other, { amount: 0, payment: 'mu_2', event: 'evt_2' })).toMatchObject({ disposition: 'review' });
        expect((await subscription(other.subscriptionId)).status).toBe('awaiting_payment');
    });

    it('keeps a 0원 first payment (a 100% coupon) for an operator instead of failing the webhook', async () => {
        const order = await checkout(USER, 'earlybird_monthly', 7900);
        expect(await charge(order, { amount: 0 })).toMatchObject({ disposition: 'review' });
        expect((await subscription(order.subscriptionId)).status).toBe('awaiting_payment');
        expect(await one('select status, review_reason, provider_payment_id, amount_krw from public.cherry_payments where order_ref = $1', [order.orderRef]))
            .toEqual({ status: 'review', review_reason: 'amount_or_product_mismatch', provider_payment_id: 'mu_1', amount_krw: 7900 });
        expect(await one('select amount_krw, disposition from public.cherry_payment_events where event_id = $1', ['evt_1']))
            .toEqual({ amount_krw: 0, disposition: 'review' });
    });

    it('records a 0원 renewal as a review event without extending the period', async () => {
        const { order, subscriptionId } = await startMonthly();
        const before = await subscription(subscriptionId);
        expect((await charge(order, { reason: 'RENEWAL', round: 2, event: 'evt_zero', payment: 'mu_zero', amount: 0 })).disposition).toBe('review');
        expect(await count("public.cherry_payments where provider_payment_id = 'mu_zero'")).toBe(0);
        expect((await subscription(subscriptionId)).current_period_end).toEqual(before.current_period_end);
        expect(await one('select disposition from public.cherry_payment_events where event_id = $1', ['evt_zero'])).toEqual({ disposition: 'review' });
        await expect(charge(order, { reason: 'RENEWAL', round: 3, event: 'evt_neg', payment: 'mu_neg', amount: -1 }))
            .rejects.toThrow(/CHERRY_SUBSCRIPTION_PAYMENT_INVALID/);
    });

    it('records a renewal that arrives before the first payment without starting anything', async () => {
        const order = await checkout(USER, 'earlybird_monthly', 7900);
        expect((await charge(order, { reason: 'RENEWAL', round: 2, event: 'evt_early', payment: 'mu_early' })).disposition)
            .toBe('renewal_before_initial');
        expect((await subscription(order.subscriptionId)).status).toBe('awaiting_payment');
        expect(await count('public.cherry_payments where granted')).toBe(0);
        expect(await one('select disposition from public.cherry_payment_events where event_id = $1', ['evt_early']))
            .toEqual({ disposition: 'renewal_before_initial' });
        expect((await charge(order)).disposition).toBe('activated');
    });

    it('keeps the service after a round refund and closes the refund the operator opened', async () => {
        const { subscriptionId } = await startMonthly();
        const payment = await one<{ id: string }>('select id from public.cherry_payments where provider_payment_id = $1', ['mu_1']);
        const refund = await one<{ id: string }>(`insert into public.cherry_refunds (payment_id, subscription_id, amount_krw, reason, status)
            values ($1, $2, 3000, 'target_reported', 'manual_required') returning id`, [payment.id, subscriptionId]);
        expect((await rpc<{ disposition: string }>('cherry_record_subscription_refund($1,$2,$3,$4)', ['gsub-refund:1', 'mu_1', 3000, true])).disposition)
            .toBe('partially_refunded');
        expect(await one('select status, refunded_krw from public.cherry_payments where id = $1', [payment.id])).toEqual({ status: 'partially_refunded', refunded_krw: 3000 });
        expect(await one('select status from public.cherry_refunds where id = $1', [refund.id])).toEqual({ status: 'done' });
        expect(await count(`public.cherry_notifications where kind = 'refund_done' and dedupe_key = $1`, [`refund:${refund.id}`])).toBe(1);
        expect((await rpc<{ disposition: string }>('cherry_record_subscription_refund($1,$2,$3,$4)', ['gsub-refund:2', 'mu_1', 7900, false])).disposition).toBe('refunded');
        expect((await subscription(subscriptionId)).status).toBe('active');
        expect((await rpc<{ disposition: string }>('cherry_record_subscription_refund($1,$2,$3,$4)', ['gsub-refund:3', 'nope', 100, true])).disposition).toBe('unmatched');
    });

    it('waits for the final failure, a cancel request, and the end Groble announces', async () => {
        const { order, subscriptionId } = await startMonthly();
        expect((await lifecycle(order, 'f1', 'subscription_payment.failed')).disposition).toBe('payment_failed');
        expect((await subscription(subscriptionId)).status).toBe('active');
        expect((await lifecycle(order, 'f3', 'subscription_payment.failed', true)).disposition).toBe('payment_failed_final');
        expect(await subscription(subscriptionId)).toMatchObject({ status: 'past_due', status_reason: 'payment_failed' });
        expect(await count(`public.cherry_notifications where kind = 'payment_failed'`)).toBe(1);
        expect((await lifecycle(order, 'c1', 'subscription.cancel_requested')).disposition).toBe('subscription_cancel_requested');
        expect((await subscription(subscriptionId)).cancel_at_period_end).toBe(true);
        expect((await lifecycle(order, 't1', 'subscription.terminated')).disposition).toBe('terminated');
        expect(await subscription(subscriptionId)).toMatchObject({ status: 'ended', status_reason: 'groble_terminated' });
        expect((await subscription(subscriptionId)).groble_terminated_at).not.toBeNull();
        expect((await lifecycle(order, 't1', 'subscription.terminated')).disposition).toBe('duplicate_event');
        expect((await lifecycle({ orderRef: `chr_${'f'.repeat(32)}`, amountKrw: 1 }, 'x1', 'subscription.terminated')).disposition).toBe('unmatched');
    });

    it('never sends pass renewal notices or lapses a recurring plan at its period end', async () => {
        const { subscriptionId } = await startMonthly();
        expect(await rpc('cherry_member_action($1,$2)', [USER, 'cancel'])).toEqual({ outcome: 'groble_managed' });
        expect(await rpc('cherry_begin_renewal($1,$2)', [USER, 7900])).toEqual({ outcome: 'not_renewable' });
        await db.query(`update public.cherry_subscriptions set current_period_end = now() + interval '2 days' where id = $1`, [subscriptionId]);
        await rpc('cherry_enqueue_due(now())');
        await db.query(`update public.cherry_subscriptions set current_period_end = now() - interval '1 minute' where id = $1`, [subscriptionId]);
        await rpc('cherry_enqueue_due(now())');
        expect((await subscription(subscriptionId)).status).toBe('active');
        expect(await count(`public.cherry_notifications where kind in ('renewal_due', 'subscription_lapsed', 'price_change')`)).toBe(0);
        await db.query(`update public.cherry_subscriptions set current_period_end = now() - interval '15 days' where id = $1`, [subscriptionId]);
        await rpc('cherry_enqueue_due(now())');
        expect(await subscription(subscriptionId)).toMatchObject({ status: 'ended', status_reason: 'payment_lapsed' });
    });

    it('ends a canceled recurring plan when its paid period runs out', async () => {
        const { order, subscriptionId } = await startMonthly();
        await lifecycle(order, 'c1', 'subscription.cancel_requested');
        await db.query(`update public.cherry_subscriptions set current_period_end = now() - interval '1 minute' where id = $1`, [subscriptionId]);
        await rpc('cherry_enqueue_due(now())');
        expect(await subscription(subscriptionId)).toMatchObject({ status: 'ended', status_reason: 'canceled' });
    });

    it('refunds the rest of a reported target as a manual Groble refund', async () => {
        const { subscriptionId } = await startMonthly();
        await db.query(`update public.cherry_payments set period_start = now() - interval '15 days', period_end = now() + interval '15 days'`);
        const ended = await rpc<{ ended: boolean; refundKrw: number }>('cherry_end_with_refund($1,$2)', [subscriptionId, 'target_reported']);
        expect(ended.ended).toBe(true);
        expect(ended.refundKrw).toBeGreaterThan(3900);
        expect(await one('select reason, status from public.cherry_refunds')).toEqual({ reason: 'target_reported', status: 'manual_required' });
    });
});

describe('cherry reservation by phone', () => {
    const claim = (user: string, phone: string, ip: string) =>
        rpc<{ outcome: string }>('cherry_claim_reservation_by_phone($1,$2,$3)', [user, phone, ip]);

    it('links a reservation by its phone once, and only the operator can move it', async () => {
        await reserve('reserved@example.com', '+821055556666');
        expect(await claim(USER, '+821099990000', 'ip1')).toEqual({ outcome: 'not_found' });
        expect(await claim(USER, '+821055556666', 'ip1')).toEqual({ outcome: 'claimed' });
        expect((await db.query<{ code: string }>('select code from public.cherry_resolve_plan_offers($1)', [USER])).rows.map(row => row.code))
            .toEqual(['reservation', 'reservation_6m']);
        expect(await claim(OTHER, '+821055556666', 'ip2')).toEqual({ outcome: 'in_use' });
        const order = await checkout(USER, 'reservation_6m', 27000);
        expect(order).toMatchObject({ outcome: 'ready', grobleAddress: 'KVEWDL' });
        expect((await charge(order, { months: 6, next: nextBilling(6) })).disposition).toBe('activated');
        expect(await one('select confirmed from public.cherry_reservation_claims where user_id = $1', [USER])).toEqual({ confirmed: true });
        expect(await rpc('cherry_release_reservation_claim($1)', ['+821055556666'])).toEqual({ outcome: 'confirmed' });
        await db.exec('update public.cherry_reservation_claims set confirmed = false');
        expect(await rpc('cherry_release_reservation_claim($1)', ['+821055556666'])).toEqual({ outcome: 'done' });
        expect(await claim(OTHER, '+821055556666', 'ip2')).toEqual({ outcome: 'claimed' });
    });

    it('refuses a number another member already holds', async () => {
        await reserve('other@example.com', '+821055556666');
        await checkout(OTHER, 'reservation', 4900);
        expect(await claim(USER, '+821055556666', 'ip1')).toEqual({ outcome: 'in_use' });
    });

    it('stops the sixth attempt of a day for a member and for an address', async () => {
        for (let attempt = 0; attempt < 5; attempt += 1) expect(await claim(USER, '+821099990000', 'ipA')).toEqual({ outcome: 'not_found' });
        expect(await claim(USER, '+821099990000', 'ipB')).toEqual({ outcome: 'limited' });
        expect(await claim(OTHER, '+821099990000', 'ipA')).toEqual({ outcome: 'limited' });
        expect(await claim(OTHER, '+821099990000', 'ipB')).toEqual({ outcome: 'not_found' });
        await db.exec(`update public.cherry_reservation_claim_attempts set created_at = now() - interval '1 day'`);
        expect(await claim(USER, '+821099990000', 'ipA')).toEqual({ outcome: 'not_found' });
    });
});

describe('cherry member withdrawal', () => {
    const contacts = () => db.query<Record<string, unknown>>('select account_id, name, email, phone_number_normalized from public.cherry_withdrawn_contacts')
        .then(result => result.rows);
    const MINE = { account_id: USER, name: '김체리', email: 'me@example.com', phone_number_normalized: '+821011112222' };
    /** What finalize_account_deletion_database_v2 does to the account right after. */
    const eraseAccount = () => db.exec(`update public.users set lifecycle = 'retired', name = null, phone_number_normalized = null,
        email = 'retired+11111111111141118111111111111111@deleted.invalid' where id = '${USER}'`);
    beforeEach(async () => { await db.query(`update public.users set name = '김체리' where id = $1`, [USER]); });

    it('ends a running plan without a refund and keeps the contacts until Groble is cancelled', async () => {
        const { subscriptionId } = await startMonthly();
        await rpc('cherry_queue_notification($1, $2, $3, $4)', [subscriptionId, 'payment_failed', 'failed:test', '{}']);
        await rpc('cherry_withdraw_account($1)', [USER]);
        await eraseAccount();
        expect(await subscription(subscriptionId)).toMatchObject({ status: 'ended', status_reason: 'account_deleted', next_check_at: null,
            target_username: 'target_user', recipient_phone: null, recipient_email: null, purged_at: null, cancel_at_period_end: false });
        expect(await count('public.cherry_refunds')).toBe(0);
        expect(await count(`public.cherry_notifications where status = 'queued'`)).toBe(0);
        expect(await count('public.cherry_relations')).toBe(1);
        expect(await contacts()).toEqual([MINE]);

        // A deletion that failed further on runs this step again; the kept contacts must not become the placeholder.
        await rpc('cherry_withdraw_account($1)', [USER]);
        expect(await contacts()).toEqual([MINE]);

        // The console's 해지 완료.
        await db.query('update public.cherry_subscriptions set cancel_at_period_end = true where id = $1', [subscriptionId]);
        expect(await contacts()).toEqual([]);
        await rpc('cherry_withdraw_account($1)', [USER]);
        expect(await contacts()).toEqual([]);
    });

    it('keeps the contacts past Groble\'s own cancel notice while a refund is still owed', async () => {
        const { order, subscriptionId } = await startMonthly();
        const payment = await one<{ id: string }>('select id from public.cherry_payments where provider_payment_id = $1', ['mu_1']);
        await db.query(`insert into public.cherry_refunds (payment_id, subscription_id, amount_krw, reason, status)
            values ($1, $2, 3000, 'operator', 'manual_required')`, [payment.id, subscriptionId]);
        await rpc('cherry_withdraw_account($1)', [USER]);
        await lifecycle(order, 'evt_cancel', 'subscription.cancel_requested');
        expect(await contacts()).toEqual([MINE]);
        await db.exec(`update public.cherry_refunds set status = 'done'`);
        expect(await contacts()).toEqual([]);
    });

    it('keeps the contacts of a plan already set to stop until Groble ends it', async () => {
        const { order } = await startMonthly();
        await lifecycle(order, 'evt_cancel', 'subscription.cancel_requested');
        await rpc('cherry_withdraw_account($1)', [USER]);
        expect(await contacts()).toEqual([MINE]);
        await lifecycle(order, 'evt_end', 'subscription.terminated');
        expect(await contacts()).toEqual([]);
    });

    it('drops the mutual report\'s profile pictures and nothing else it observed', async () => {
        const { subscriptionId } = await startMonthly();
        const key = `cherry/v1/${'a'.repeat(32)}/${'b'.repeat(32)}.webp`;
        await db.query(`insert into public.cherry_avatars (subscription_id, instagram_id, source_anchor, image_key) values ($1, '1', 'a', $2)`, [subscriptionId, key]);
        await rpc('cherry_withdraw_account($1)', [USER]);
        expect(await rpc('cherry_account_avatar_keys($1)', [USER])).toEqual([key]);
        expect(await rpc('cherry_forget_account_avatars($1)', [USER])).toEqual([key]);
        expect(await rpc('cherry_account_avatar_keys($1)', [USER])).toEqual([]);
        expect(await count('public.cherry_relations')).toBe(1);
    });

    it('keeps nothing for a member without a running plan and closes an open checkout', async () => {
        const order = await checkout(USER, 'earlybird_monthly', 7900);
        await rpc('cherry_withdraw_account($1)', [USER]);
        expect(await contacts()).toEqual([]);
        expect((await subscription(order.subscriptionId)).status).toBe('ended');
        // Money that still arrives for it goes to an operator instead of starting a plan.
        expect((await charge(order)).disposition).toBe('review');
        expect(await contacts()).toEqual([]);
    });

    it('is closed to browser roles', async () => {
        for (const role of ['anon', 'authenticated']) {
            await db.exec(`set role ${role}`);
            await expect(db.query('select * from public.cherry_withdrawn_contacts')).rejects.toThrow('permission denied');
            await expect(rpc('cherry_withdraw_account($1)', [OTHER])).rejects.toThrow('permission denied');
            await expect(db.query('select * from public.cherry_withdrawal_reasons')).rejects.toThrow('permission denied');
            await db.exec('reset role');
        }
        await db.exec('set role service_role');
        const explain = (reason: string) => db.query('insert into public.cherry_withdrawal_reasons (account_id, reason) values ($1, $2)', [USER, reason]);
        await expect(explain('가'.repeat(501))).rejects.toThrow('check constraint');
        await explain('가'.repeat(500));
        // saveCherryWithdrawalReason counts on this code to let the first answer stand.
        await expect(explain('다른 이유')).rejects.toMatchObject({ code: '23505' });
        // Kept for a year, then dropped by the daily clean-up.
        await rpc('cherry_retention_batch(10)');
        expect(await count('public.cherry_withdrawal_reasons')).toBe(1);
        await db.exec(`reset role; update public.cherry_withdrawal_reasons set created_at = now() - interval '366 days'; set role service_role`);
        await rpc('cherry_retention_batch(10)');
        expect(await count('public.cherry_withdrawal_reasons')).toBe(0);
        await expect(db.query('delete from public.cherry_withdrawn_contacts')).rejects.toThrow('permission denied');
        await expect(rpc('cherry_withdraw_account($1)', [OTHER])).resolves.toBeDefined();
        await db.exec('reset role');
    });
});
