import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { refundWithToss } from './billing';
import { CHERRY_TERMS_VERSION } from './contracts';
import { normalizeKoreanMobileNumber } from '@/lib/services/identity/phone-number';
import { normalizeTargetUsername } from './instagram';
import { loadCherryLoginReads } from './admin-login-reads';
import { CHERRY_MEMBER_COLUMNS, cherryMemberCell, cherryMemberContact } from './member-contact';
import { assertNoDatabaseError, cherryRpc } from './rpc';
import { loadCherrySettings, recordCherryAudit, type CherrySettings } from './store';
import { CHERRY_BASELINE_DELAY_MS, cherryManualStatuses, loadCherryManualNotices } from './manual-notices';
import {
    CHERRY_REPORT_BLOCKED_KINDS, cherryNoticeText, cherryNotificationStore, composeCherryNotice, readCherryEmailConfig,
    type CherryNotificationKind,
} from './notifications';
import { readSolapiConfig } from './solapi';
import { CHERRY_GENDER_ASK_BELOW } from './target-analysis';
import { targetLookupPreview, type CherryLookupPreview, type CherryLookupPreviewRow } from './target-checks';
import { isCherrySubscriptionSuspended } from './target-reports';
import { readTossConfig } from './toss';
import { kickCherryWorker } from './worker-kick';
import { cherryEntryLabel, cherryEntryTagsText } from '@/public/cherry/entry-source.mjs';

const uuid = z.string().uuid();

export const cherryAdminActionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('settings'), patch: z.object({
        sales_enabled: z.boolean(), monitoring_enabled: z.boolean(), notifications_enabled: z.boolean(), ai_enabled: z.boolean(),
        auto_refund_enabled: z.boolean(), payment_provider: z.enum(['groble', 'toss']),
        analyzer_reserve_usd: z.number().min(0).max(1000), max_active_runs: z.number().int().min(1).max(8),
        monthly_item_limit: z.number().int().min(1000).max(100_000),
    }).partial().strict().refine(value => Object.keys(value).length > 0) }).strict(),
    z.object({ action: z.literal('offer'), code: z.string().regex(/^[a-z0-9_]{2,40}$/), patch: z.object({
        name: z.string().trim().min(1).max(60), price_krw: z.number().int().min(100).max(1_000_000),
        audience: z.enum(['everyone', 'reservation']), lock_months: z.number().int().min(1).max(24).nullable(), active: z.boolean(),
        starts_at: z.string().datetime({ offset: true }).nullable(), ends_at: z.string().datetime({ offset: true }).nullable(),
        groble_product_id: z.string().trim().min(1).max(128).nullable(), groble_payment_address: z.string().trim().min(1).max(128).nullable(),
    }).partial().strict() }).strict(),
    z.object({ action: z.literal('tester'), email: z.string().trim().email(), enabled: z.boolean() }).strict(),
    z.object({ action: z.literal('grant'), email: z.string().trim().email(), username: z.string().min(1).max(120) }).strict(),
    z.object({ action: z.literal('recheck'), subscriptionId: uuid }).strict(),
    z.object({ action: z.literal('end'), subscriptionId: uuid }).strict(),
    z.object({ action: z.literal('refund_approve'), refundId: uuid }).strict(),
    z.object({ action: z.literal('refund_done'), refundId: uuid }).strict(),
    z.object({ action: z.literal('resend'), notificationId: uuid }).strict(),
    // Texts sent by hand from the notice phone while "알림 발송" is off.
    z.object({ action: z.literal('manual_sent'), notificationId: uuid }).strict(),
    z.object({ action: z.literal('manual_skip'), notificationId: uuid }).strict(),
    z.object({ action: z.literal('block'), username: z.string().min(1).max(120), note: z.string().max(500).default('') }).strict(),
    z.object({ action: z.literal('unblock'), blockId: uuid }).strict(),
    // The operator cancelled the Groble subscription by hand; it leaves the "cancel in Groble" list.
    z.object({ action: z.literal('groble_cancel_done'), subscriptionId: uuid }).strict(),
    // Erases the name, email and phone number kept for a member who left with a running subscription.
    z.object({ action: z.literal('withdrawn_contact_delete'), accountId: uuid }).strict(),
    // Frees a reservation another member linked by number first, so the reserver can link it.
    z.object({ action: z.literal('reservation_release'), phone: z.string().trim().min(9).max(20) }).strict(),
]);
export type CherryAdminAction = z.infer<typeof cherryAdminActionSchema>;

async function rows(table: string, query: (builder: ReturnType<typeof supabaseAdmin.from>) => unknown): Promise<Record<string, unknown>[]> {
    const { data, error } = await (query(supabaseAdmin.from(table)) as PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>);
    assertNoDatabaseError(`admin_${table}`, error);
    return (data ?? []) as Record<string, unknown>[];
}

export interface CherryArmRow { arm: string; basis: string; members: number; payments: number; netKrw: number }

/** Rows from cherry_paid_by_arm, labeled the way reservations are split. */
export function paidByArm(payments: readonly Record<string, unknown>[]): CherryArmRow[] {
    const rows = new Map<string, CherryArmRow>();
    for (const payment of payments) {
        const arm = payment.variant ? `v=${payment.variant}` : payment.source ? `utm=${payment.source}` : '없음';
        const basis = payment.attribution === 'reservation' ? '사전 예약' : payment.attribution === 'visit' ? '방문' : '-';
        const key = `${arm}|${basis}`;
        const row = rows.get(key) ?? { arm, basis, members: 0, payments: 0, netKrw: 0 };
        row.members += Number(payment.members ?? 0);
        row.payments += Number(payment.payments ?? 0);
        row.netKrw += Number(payment.net_krw ?? 0);
        rows.set(key, row);
    }
    return [...rows.values()].sort((a, b) => b.netKrw - a.netKrw);
}

/**
 * The member's name for the live-subscription table: `users.name` holds the Kakao account name (real name) when the
 * member agreed to share it, else the profile nickname (auth callback). Operators only; never sent to member APIs.
 */
export function cherryMemberName(user: unknown): string | null {
    const contact = cherryMemberContact(user);
    return contact.name ?? contact.nickname;
}

/** A refund row with the paying member's name, birth year and gender (owner, 2026-12-18), read through its subscription. */
export function cherryRefundWithMember(refund: Record<string, unknown>): Record<string, unknown> & {
    member_name: string | null; member_birthyear: string | null; member_gender: string | null;
} {
    const subscription = refund.cherry_subscriptions as { users?: unknown } | null;
    const user = (Array.isArray(subscription?.users) ? subscription.users[0] : subscription?.users) as
        { gender?: unknown; birthyear?: unknown } | null | undefined;
    const value = (field: unknown) => typeof field === 'string' && field.trim() ? field.trim() : null;
    return { ...refund, member_name: cherryMemberName(subscription?.users), member_birthyear: value(user?.birthyear), member_gender: value(user?.gender) };
}

/** A live subscription's newest collection of the last day, for the 서비스 운영 table. */
export interface CherryLatestCheck {
    kind: string; status: string; at: string; read: string[]; paced: string[]; moved: string[]; newCount: number | null; errorCode: string | null;
}
/** Its newest notice of the last week. */
export interface CherryLatestNotice { kind: string; status: string; channel: string | null; at: string; delivered: boolean }

/** Lists come newest first, so the first row for the subscription is its latest. */
function latestCheck(checks: readonly Record<string, unknown>[], subscriptionId: string): CherryLatestCheck | null {
    const check = checks.find(row => row.subscription_id === subscriptionId);
    if (!check) return null;
    const result = (check.result ?? {}) as { read?: unknown; paced?: unknown; moved?: unknown; new?: unknown };
    const list = (value: unknown) => Array.isArray(value) ? value.map(String) : [];
    return {
        kind: String(check.kind), status: String(check.status), at: String(check.finished_at ?? check.created_at),
        read: list(result.read), paced: list(result.paced), moved: list(result.moved),
        newCount: typeof result.new === 'number' ? result.new : null, errorCode: (check.error_code as string | null) ?? null,
    };
}

function latestNotice(notifications: readonly Record<string, unknown>[], subscriptionId: string): CherryLatestNotice | null {
    const notice = notifications.find(row => row.subscription_id === subscriptionId);
    if (!notice) return null;
    return {
        kind: String(notice.kind), status: String(notice.status), channel: (notice.channel as string | null) ?? null,
        at: String(notice.sent_at ?? notice.created_at),
        // An Alimtalk counts as delivered once the receipt check settled it as sent; hand-sent texts have no receipt.
        delivered: notice.status === 'sent' && (notice.channel !== 'alimtalk' || Boolean(notice.delivery_checked_at)),
    };
}

/** A renewal comes a month or more after the first payment; a first list is in within a day of it. */
const FIRST_PERIOD_GRACE_MS = 2 * 86_400_000;

function periodStart(row: Record<string, unknown>): number | null {
    const start = typeof row.current_period_start === 'string' ? Date.parse(row.current_period_start) : NaN;
    const paid = typeof row.first_paid_at === 'string' ? Date.parse(row.first_paid_at) : NaN;
    // The first period starts at the first payment: a grant's period starts only once its first list is in, and that
    // list is the period's largest cost.
    if (Number.isFinite(paid) && (!Number.isFinite(start) || start - paid < FIRST_PERIOD_GRACE_MS)) return paid;
    return Number.isFinite(start) ? start : null;
}

/**
 * Each subscription's provider spend in its current billing period, one month or six as paid, from the run ledger's
 * per-row prices (see instagram.ts). The first period starts at the first payment, so its first list counts.
 */
export async function cherryPeriodCosts(subscriptions: readonly Record<string, unknown>[]): Promise<Map<string, number>> {
    const periods = new Map(subscriptions.flatMap(row => {
        const from = periodStart(row);
        return from === null ? [] : [[String(row.id), {
            from, to: typeof row.current_period_end === 'string' ? Date.parse(row.current_period_end) : Infinity,
        }] as const];
    }));
    const costs = new Map<string, number>([...periods.keys()].map(id => [id, 0]));
    const since = Math.min(...[...periods.values()].map(period => period.from));
    const ids = [...periods.keys()];
    for (let chunk = 0; chunk < ids.length; chunk += 50) {
        for (let from = 0; ; from += 1000) {
            const { data, error } = await supabaseAdmin.from('cherry_provider_runs').select('subscription_id, created_at, estimated_cost_usd')
                .in('subscription_id', ids.slice(chunk, chunk + 50)).gte('created_at', new Date(since).toISOString())
                .order('id').range(from, from + 999);
            assertNoDatabaseError('admin_period_costs', error);
            for (const run of data ?? []) {
                const period = periods.get(String(run.subscription_id));
                const at = Date.parse(String(run.created_at));
                if (!period || at < period.from || at >= period.to) continue;
                costs.set(String(run.subscription_id), (costs.get(String(run.subscription_id)) ?? 0) + Number(run.estimated_cost_usd ?? 0));
            }
            if ((data ?? []).length < 1000) break;
        }
    }
    return costs;
}

export async function loadCherryAdminOverview() {
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const [settings, offers, subscriptions, checks, notifications, refunds, reviews, events, blocks, waitlist, grobleCancelNeeded, withdrawnContacts] = await Promise.all([
        loadCherrySettings(),
        rows('cherry_offers', table => table.select('*').order('price_krw')),
        rows('cherry_subscriptions', table => table.select('id, status, status_reason, target_username, target_instagram_id, recipient_email, price_krw, payment_provider, groble_cycle_months, current_period_start, current_period_end, cancel_at_period_end, baseline_at, last_checked_at, next_check_at, failure_streak, followers_count, following_count, first_paid_at, created_at, users(name, nickname)')
            // Live ones only: ended subscriptions are read in the 구독 기록 view.
            .in('status', ['preparing', 'active', 'paused', 'past_due']).is('purged_at', null).order('created_at', { ascending: false }).limit(200)),
        rows('cherry_checks', table => table.select('id, subscription_id, kind, status, error_code, attempts, created_at, finished_at, result, cherry_subscriptions(target_username, status)').gte('created_at', dayAgo).order('created_at', { ascending: false }).limit(500)),
        rows('cherry_notifications', table => table.select('id, subscription_id, kind, status, channel, error_code, created_at, sent_at, delivery_checked_at, cherry_subscriptions(target_username, status)').gte('created_at', new Date(Date.now() - 7 * 86_400_000).toISOString()).order('created_at', { ascending: false }).limit(300)),
        rows('cherry_refunds', table => table.select('id, subscription_id, amount_krw, reason, status, failure_code, requested_at, updated_at, cherry_payments(provider, provider_payment_id, amount_krw), cherry_subscriptions(target_username, groble_cycle_months, users(name, nickname, gender, birthyear, cherry_withdrawn_contacts(name)))').order('requested_at', { ascending: false }).limit(50)),
        rows('cherry_payments', table => table.select('id, subscription_id, provider, status, review_reason, amount_krw, provider_payment_id, paid_at, updated_at').in('status', ['review', 'processing']).order('updated_at', { ascending: false }).limit(50)),
        rows('cherry_payment_events', table => table.select('event_id, provider, event_type, disposition, amount_krw, provider_payment_id, received_at').in('disposition', ['unmatched', 'review', 'cancel_requested', 'renewal_before_initial'])
            // Nothing closes an event, so the list holds only the last week's.
            .gte('received_at', new Date(Date.now() - 7 * 86_400_000).toISOString()).order('received_at', { ascending: false }).limit(30)),
        rows('cherry_target_blocks', table => table.select('id, username, note, created_at').order('created_at', { ascending: false }).limit(100)),
        rows('cherry_capacity_waitlist', table => table.select('user_id, users!inner(lifecycle)').is('notified_at', null).eq('users.lifecycle', 'active').limit(1000)),
        // Ended here, but Groble has not said it stopped billing: the operator cancels it in Groble. No age limit,
        // since a six-month plan is billed again months later; Groble's cancel or end takes a row off, oldest first.
        rows('cherry_subscriptions', table => table.select(`id, user_id, target_username, recipient_email, status_reason, groble_cycle_months, ended_at, users(${CHERRY_MEMBER_COLUMNS})`)
            .eq('status', 'ended').not('groble_cycle_months', 'is', null).is('groble_terminated_at', null).eq('cancel_at_period_end', false)
            .order('ended_at', { ascending: true }).limit(100)),
        rows('cherry_withdrawn_contacts', table => table.select('account_id, name, email, phone_number_normalized, created_at, users(nickname)')
            .order('created_at', { ascending: true }).limit(100)),
    ]);
    // A kept contact is listed once: with the Groble payment it was kept for, or on its own when there is none to cancel.
    const grobleAccounts = new Set(grobleCancelNeeded.map(row => row.user_id));
    // The column alone goes blank when its read fails; the rest of the page still loads.
    const periodCosts = await cherryPeriodCosts(subscriptions).catch(() => null);
    // A failed read leaves the list empty and its checks under 실패한 수집; the rest of the page still loads.
    const loginReads = await loadCherryLoginReads(subscriptions.map(row => ({
        id: String(row.id), status: String(row.status), target_username: String(row.target_username),
        target_instagram_id: String(row.target_instagram_id),
        member_name: cherryMemberName(row.users), failure_streak: Number(row.failure_streak ?? 0),
        followers_count: row.followers_count === null ? null : Number(row.followers_count),
        following_count: row.following_count === null ? null : Number(row.following_count),
        first_paid_at: typeof row.first_paid_at === 'string' ? row.first_paid_at : null,
    }))).catch(error => {
        console.warn('[cherry] login-read list not loaded', error instanceof Error ? error.message : error);
        return [];
    });
    // A cut list is listed once, under 로그인 수집 필요, not again as a failed check.
    const loginReadChecks = new Set(loginReads.map(read => read.checkId));
    return {
        settings: { ...settings, tester_count: settings.tester_user_ids.length, tester_user_ids: undefined } as Omit<CherrySettings, 'tester_user_ids'> & { tester_count: number },
        channels: { alimtalk: Boolean(readSolapiConfig()?.channelId && Object.keys(readSolapiConfig()?.templates ?? {}).length > 0), sms: Boolean(readSolapiConfig()), email: Boolean(readCherryEmailConfig()), toss: Boolean(readTossConfig()) },
        availableUsd: await cherryRpc<number | string>('cherry_available_budget_usd').then(Number),
        offers, refunds: refunds.map(cherryRefundWithMember), reviews, events, blocks, loginReads,
        grobleCancelNeeded: grobleCancelNeeded.map(({ users, ...row }): Record<string, unknown> & {
            member_name: string | null; member_email: string | null; member_phone: string | null; withdrawn: boolean;
        } => {
            const { email, phone, withdrawn } = cherryMemberContact(users);
            return { ...row, member_name: cherryMemberName(users), member_email: email, member_phone: phone, withdrawn };
        }),
        withdrawnContacts: withdrawnContacts.filter(row => !grobleAccounts.has(row.account_id)).map(({ users, ...contact }) => {
            const { name, nickname, email, phone } = cherryMemberContact({ ...contact, nickname: (users as { nickname?: unknown } | null)?.nickname });
            return { accountId: String(contact.account_id), name: name ?? nickname, email, phone, withdrawnAt: String(contact.created_at) };
        }),
        capacityWaiting: waitlist.length,
        subscriptions: subscriptions.map((row): Record<string, unknown> & {
            member_name: string | null; baseline_late: boolean; last_check: CherryLatestCheck | null; last_notice: CherryLatestNotice | null;
            period_cost_usd: number | null;
        } => {
            const { users, ...rest } = row;
            // The same hour the Discord alert uses: the operator fixes a late first list by hand.
            const paidAt = typeof row.first_paid_at === 'string' ? Date.parse(row.first_paid_at) : NaN;
            const baselineLate = row.status === 'preparing' && Date.now() - paidAt > CHERRY_BASELINE_DELAY_MS;
            return {
                ...rest, member_name: cherryMemberName(users), baseline_late: baselineLate,
                last_check: latestCheck(checks, String(row.id)), last_notice: latestNotice(notifications, String(row.id)),
                period_cost_usd: periodCosts?.get(String(row.id)) ?? null,
            };
        }),
        failedChecks: checks.filter(check => !loginReadChecks.has(String(check.id))
            && (check.status === 'failed' || (check.status === 'queued' && Number(check.attempts) >= 3))).slice(0, 50),
        notificationProblems: notifications.filter(item => item.status === 'failed' || item.status === 'unconfirmed'
            || (item.status === 'canceled' && item.error_code === 'operator_skipped')).slice(0, 50),
        // Only while nothing sends them on its own; once the switch is on, the worker takes these.
        manualNotices: await loadCherryManualNotices(cherryManualStatuses(settings.notifications_enabled)),
        // The time the lists were read: the page judges staleness and windows against it, not its own clock.
        loadedAt: new Date().toISOString(),
    };
}

async function findUserId(email: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin.from('users').select('id').eq('email', email.toLowerCase()).maybeSingle();
    assertNoDatabaseError('admin_user', error);
    return (data as { id: string } | null)?.id ?? null;
}

async function updateOne(table: string, id: string, statuses: string[], patch: Record<string, unknown>): Promise<string> {
    const { data, error } = await supabaseAdmin.from(table).update(patch).eq('id', id).in('status', statuses).select('id');
    assertNoDatabaseError(`admin_${table}`, error);
    return (data?.length ?? 0) > 0 ? 'done' : 'not_allowed';
}

async function apply(action: CherryAdminAction, operatorId: string): Promise<string> {
    const now = new Date().toISOString();
    switch (action.action) {
        case 'settings': {
            const { error } = await supabaseAdmin.from('cherry_settings').update({ ...action.patch, updated_at: now, updated_by: operatorId }).eq('id', true);
            assertNoDatabaseError('admin_settings', error);
            return 'done';
        }
        case 'offer': {
            // A locked price is a promise to the members who have it; a different price is a new offer.
            if (action.patch.price_krw !== undefined) {
                const { data: locked, error: lockError } = await supabaseAdmin.from('cherry_subscriptions').select('id')
                    .eq('offer_code', action.code).neq('status', 'ended').not('price_lock_until', 'is', null).limit(1);
                assertNoDatabaseError('admin_offer', lockError);
                if ((locked?.length ?? 0) > 0) return 'offer_in_use';
            }
            const { data, error } = await supabaseAdmin.from('cherry_offers').update({ ...action.patch, updated_at: now }).eq('code', action.code).select('code');
            assertNoDatabaseError('admin_offer', error);
            if ((data?.length ?? 0) > 0) return 'done';
            if (!action.patch.name || !action.patch.price_krw || !action.patch.audience) return 'not_allowed';
            const { error: insertError } = await supabaseAdmin.from('cherry_offers').insert({ active: false, ...action.patch, code: action.code });
            assertNoDatabaseError('admin_offer', insertError);
            return 'done';
        }
        case 'tester': {
            const userId = await findUserId(action.email);
            if (!userId) return 'user_not_found';
            const settings = await loadCherrySettings();
            const testers = new Set(settings.tester_user_ids);
            if (action.enabled) testers.add(userId); else testers.delete(userId);
            const { error } = await supabaseAdmin.from('cherry_settings').update({ tester_user_ids: [...testers], updated_at: now, updated_by: operatorId }).eq('id', true);
            assertNoDatabaseError('admin_tester', error);
            return 'done';
        }
        case 'grant': {
            const userId = await findUserId(action.email);
            const username = normalizeTargetUsername(action.username);
            if (!userId || !username) return userId ? 'username_invalid' : 'user_not_found';
            const request = await cherryRpc<{ outcome: string; id?: string; created?: boolean }>('cherry_request_target_check', {
                p_username: username, p_user: userId, p_ip_hash: `operator:${operatorId}`, p_ip_daily_limit: 100, p_total_daily_limit: 5000,
            });
            if (!request.id) return 'limited';
            if (request.created) await kickCherryWorker({ kind: 'target_check', id: request.id });
            const { data, error } = await supabaseAdmin.from('cherry_target_checks').select('status, result_code').eq('id', request.id).single();
            assertNoDatabaseError('admin_grant_check', error);
            if (data?.status !== 'done') return 'checking';
            if (data.result_code !== 'ok') return `target_${data.result_code}`;
            return (await cherryRpc<{ outcome: string }>('cherry_grant', {
                p_user: userId, p_target_check: request.id, p_terms_version: `${CHERRY_TERMS_VERSION}-operator`,
            })).outcome;
        }
        case 'recheck':
            return (await cherryRpc<{ outcome: string }>('cherry_operator_requeue', { p_subscription: action.subscriptionId })).outcome;
        case 'end': {
            const result = await cherryRpc<{ ended: boolean; refundKrw?: number }>('cherry_end_with_refund', { p_subscription: action.subscriptionId, p_reason: 'operator' });
            if (!result.ended) return 'not_allowed';
            await cherryRpc('cherry_queue_notification', {
                p_subscription: action.subscriptionId, p_kind: 'target_unavailable', p_dedupe: `unavailable:${action.subscriptionId}`,
                p_payload: { code: 'operator', refundKrw: result.refundKrw ?? 0 }, p_report: null,
            });
            return 'done';
        }
        case 'refund_approve': {
            // Groble has no seller refund API: those are refunded in its dashboard and marked done here.
            const { data: target, error: targetError } = await supabaseAdmin.from('cherry_refunds')
                .select('cherry_payments(provider)').eq('id', action.refundId).maybeSingle();
            assertNoDatabaseError('admin_refund', targetError);
            if ((target as { cherry_payments: { provider: string } | null } | null)?.cherry_payments?.provider !== 'toss') return 'groble_manual';
            const toss = readTossConfig();
            if (!toss) return 'payment_unavailable';
            // A request whose answer was lost is repeated with the same idempotency key.
            const stale = new Date(Date.now() - 15 * 60_000).toISOString();
            const { data, error } = await supabaseAdmin.from('cherry_refunds').update({ status: 'processing', updated_at: now })
                .eq('id', action.refundId).or(`status.eq.pending,and(status.eq.processing,updated_at.lt."${stale}")`).select('*');
            assertNoDatabaseError('admin_refund', error);
            if (!data?.[0]) return 'not_allowed';
            await refundWithToss(data[0], toss);
            return 'done';
        }
        case 'refund_done': {
            const outcome = await updateOne('cherry_refunds', action.refundId, ['manual_required'], { status: 'done', done_at: now, updated_at: now });
            if (outcome === 'done') {
                const { data, error } = await supabaseAdmin.from('cherry_refunds').select('subscription_id, amount_krw').eq('id', action.refundId).single();
                assertNoDatabaseError('admin_refund', error);
                await cherryRpc('cherry_queue_notification', {
                    p_subscription: data!.subscription_id, p_kind: 'refund_done', p_dedupe: `refund:${action.refundId}`,
                    p_payload: { refundKrw: data!.amount_krw }, p_report: null,
                });
            }
            return outcome;
        }
        case 'resend':
            return updateOne('cherry_notifications', action.notificationId, ['failed', 'unconfirmed', 'canceled'], { status: 'queued', send_after: now, error_code: null });
        // Only a notice still waiting, or one the worker left as a text: one it is sending is its to finish.
        // provider_message_id 'manual' marks the hand-sent text.
        case 'manual_sent': {
            // The text the operator copied from the list, kept as sent. Reading it must never stop the notice from
            // being marked sent, and a notice that can no longer be written keeps whatever text it already had.
            const text = await (async () => {
                const { data: notice } = await supabaseAdmin.from('cherry_notifications')
                    .select('subscription_id, kind, report_id, payload').eq('id', action.notificationId).maybeSingle();
                if (!notice) return null;
                const composed = await composeCherryNotice(notice as Parameters<typeof composeCherryNotice>[0], cherryNotificationStore);
                return composed.outcome === 'ready' ? cherryNoticeText(composed.message) : null;
            })().catch(() => null);
            return updateOne('cherry_notifications', action.notificationId, ['queued', 'manual'], {
                status: 'sent', channel: 'sms', provider_message_id: 'manual', sent_at: now, error_code: null,
                ...(text ? { sent_text: text } : {}),
            });
        }
        case 'manual_skip': {
            // A notice held by a report is left the way the worker leaves it, so releasing the report brings it back.
            const { data, error } = await supabaseAdmin.from('cherry_notifications').select('subscription_id, kind')
                .eq('id', action.notificationId).maybeSingle();
            assertNoDatabaseError('admin_manual_skip', error);
            if (!data) return 'not_allowed';
            const held = CHERRY_REPORT_BLOCKED_KINDS.includes(data.kind as CherryNotificationKind)
                && await isCherrySubscriptionSuspended(String(data.subscription_id));
            return updateOne('cherry_notifications', action.notificationId, ['queued', 'manual'],
                held ? { status: 'blocked', error_code: 'target_reported' } : { status: 'canceled', error_code: 'operator_skipped' });
        }
        case 'block': {
            const username = normalizeTargetUsername(action.username);
            if (!username) return 'username_invalid';
            const { data: known } = await supabaseAdmin.from('cherry_subscriptions').select('target_instagram_id').eq('target_username', username).limit(1);
            const { error } = await supabaseAdmin.from('cherry_target_blocks').upsert({
                username, note: action.note || null, created_by: operatorId,
                ...(known?.[0] ? { instagram_id: known[0].target_instagram_id } : {}),
            }, { onConflict: 'username' });
            assertNoDatabaseError('admin_block', error);
            return 'done';
        }
        case 'groble_cancel_done':
            // A member who left kept their contacts for this; they go with it (migration 20261219100000).
            return cherryRpc<string>('cherry_finish_groble_cancel', { p_subscription: action.subscriptionId });
        case 'withdrawn_contact_delete':
            return cherryRpc<string>('cherry_forget_withdrawn_contacts', { p_account: action.accountId });
        case 'reservation_release': {
            const phone = normalizeKoreanMobileNumber(action.phone);
            if (!phone) return 'phone_invalid';
            return (await cherryRpc<{ outcome: string }>('cherry_release_reservation_claim', { p_phone: phone })).outcome;
        }
        case 'unblock': {
            const { error } = await supabaseAdmin.from('cherry_target_blocks').delete().eq('id', action.blockId);
            assertNoDatabaseError('admin_unblock', error);
            return 'done';
        }
    }
}

/** Every change is written to the audit log with its result; contact details are not. */
export async function runCherryAdminAction(action: CherryAdminAction, operatorId: string): Promise<string> {
    const outcome = await apply(action, operatorId);
    const subject = 'subscriptionId' in action ? action.subscriptionId : 'refundId' in action ? action.refundId
        : 'notificationId' in action ? action.notificationId : 'code' in action ? action.code : 'blockId' in action ? action.blockId
        : 'accountId' in action ? action.accountId : null;
    await recordCherryAudit(operatorId, action.action, subject, {
        outcome, ...(action.action === 'settings' || action.action === 'offer' ? { patch: action.patch } : {}),
    });
    return outcome;
}

const PAGE_SIZE = 50;
const recordQuery = z.object({
    query: z.string().trim().max(100).default(''),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
});

function contactFilter(query: string): { column: 'email' | 'phone_number_normalized'; pattern: string } | null {
    if (!query) return null;
    const digits = /^[+\d\s()-]+$/.test(query) ? query.replace(/\D/g, '') : '';
    if (digits) return { column: 'phone_number_normalized', pattern: `%${digits.startsWith('010') ? `82${digits.slice(1)}` : digits}%` };
    return { column: 'email', pattern: `%${query.replace(/[\\%_]/g, '\\$&')}%` };
}

/**
 * The 유저 and 구독 기록 search: a phone number as above, else part of the email, the name (the Kakao account name, or the nickname
 * when none was shared) or the Kakao nickname, case ignored. The pattern is quoted for PostgREST's `or=(…)` list, where
 * `,.:()` would otherwise end it; inside the quotes a backslash escapes the next character, so the LIKE escapes double.
 */
export function cherryMemberSearch(query: string): { column: 'phone_number_normalized'; pattern: string } | { or: string } | null {
    const contact = contactFilter(query);
    if (!contact) return null;
    if (contact.column === 'phone_number_normalized') return { column: contact.column, pattern: contact.pattern };
    return { or: ilikeAny(['email', 'name', 'nickname'], contact.pattern) };
}

function ilikeAny(columns: readonly string[], pattern: string): string {
    const value = `"${pattern.replace(/[\\"]/g, '\\$&')}"`;
    return columns.map(column => `${column}.ilike.${value}`).join(',');
}

/** The same search, also finding members who left by the name, email or phone number still kept for them. */
async function loadMemberSearch(query: string): Promise<ReturnType<typeof cherryMemberSearch>> {
    const search = cherryMemberSearch(query);
    if (!search) return null;
    const contact = contactFilter(query)!;
    const kept = await rows('cherry_withdrawn_contacts', table => {
        const list = table.select('account_id').limit(100);
        return contact.column === 'email' ? list.or(ilikeAny(['email', 'name'], contact.pattern)) : list.ilike(contact.column, contact.pattern);
    });
    if (kept.length === 0) return search;
    const account = 'or' in search ? search.or : ilikeAny([search.column], search.pattern);
    return { or: `${account},id.in.(${kept.map(row => String(row.account_id)).join(',')})` };
}

/** Members who signed in through Cherry, with their latest subscription. */
export async function loadCherryMembers(input: unknown) {
    const { query, page } = recordQuery.parse(input ?? {});
    const from = (page - 1) * PAGE_SIZE;
    let list = supabaseAdmin.from('cherry_members')
        .select(`user_id, signed_up_via_cherry, variant, source, joined_at, last_seen_at, users!inner(${CHERRY_MEMBER_COLUMNS}, provider, gender, birthyear, created_at)`, { count: 'exact' });
    const search = await loadMemberSearch(query);
    // Filters on the inner-joined users narrow the members themselves, so the count and pages cover only the matches.
    if (search && 'or' in search) list = list.or(search.or, { referencedTable: 'users' });
    else if (search) list = list.ilike(`users.${search.column}`, search.pattern);
    const { data, error, count } = await list.order('joined_at', { ascending: false }).range(from, from + PAGE_SIZE - 1);
    assertNoDatabaseError('admin_members', error);
    const members = (data ?? []) as unknown as {
        user_id: string; signed_up_via_cherry: boolean; variant: string | null; source: string | null; joined_at: string; last_seen_at: string;
        users: { provider: string | null; gender: string | null; birthyear: string | null; created_at: string | null };
    }[];
    const contacts = new Map(members.map(member => [member.user_id, cherryMemberContact(member.users)]));
    const ids = members.map(member => member.user_id);
    const subscriptions = ids.length === 0 ? [] : await rows('cherry_subscriptions', table => table
        .select('user_id, status, target_username, price_krw, current_period_end, created_at').in('user_id', ids)
        .not('first_paid_at', 'is', null).order('created_at', { ascending: false }));
    const latest = new Map<string, Record<string, unknown>>();
    for (const row of subscriptions) if (!latest.has(String(row.user_id))) latest.set(String(row.user_id), row);
    // Ever paid for an analysis, refunds included: the same rule as the analyzer's member list. Unknown (null) when the
    // lookup fails, so the list still loads.
    const analyzerPaid = ids.length === 0 ? new Set<string>() : await rows('admin_user_paid_orders', table => table
        .select('user_id').in('user_id', ids)).then(paid => new Set(paid.map(row => String(row.user_id))), () => null);
    // Pre-reservers, matched by the Kakao account's phone number (both sides are stored as +8210…). Unknown (null) when
    // the lookup fails.
    const phones = [...new Set([...contacts.values()].map(contact => contact.phone).filter((value): value is string => !!value))];
    const reserved = phones.length === 0 ? new Set<string>() : await rows('namchin_launch_reservations', table => table
        .select('phone').in('phone', phones)).then(found => new Set(found.map(row => String(row.phone))), () => null);
    return {
        count: count ?? 0, hasNext: from + PAGE_SIZE < (count ?? 0),
        rows: members.map(member => ({ member, contact: contacts.get(member.user_id)! })).map(({ member, contact }) => ({
            userId: member.user_id, ...contact, provider: member.users.provider, gender: member.users.gender, birthyear: member.users.birthyear,
            signedUpViaCherry: member.signed_up_via_cherry, analyzerPaid: analyzerPaid ? analyzerPaid.has(member.user_id) : null,
            reserved: reserved ? !!contact.phone && reserved.has(contact.phone) : null, arm: member.variant ? `v=${member.variant}` : member.source ? `utm=${member.source}` : null,
            createdAt: member.users.created_at, joinedAt: member.joined_at, lastSeenAt: member.last_seen_at,
            subscription: latest.get(member.user_id) ?? null,
        })),
    };
}

interface CherrySubscriptionRecordRow {
    id: string; status: string; status_reason: string | null; target_username: string; price_krw: number; offer_code: string;
    payment_provider: string; variant: string | null; source: string | null; attribution: string | null;
    first_paid_at: string | null; current_period_end: string | null; cancel_at_period_end: boolean; ended_at: string | null; created_at: string;
    users: unknown;
    cherry_payments: { cycle: number; provider: string; status: string; amount_krw: number; refunded_krw: number; paid_at: string | null; granted: boolean }[];
}

/** The 상태 filter: each status, and 'canceling' for one its member canceled that still runs to the end of its period. */
export const CHERRY_SUBSCRIPTION_STATES = ['preparing', 'active', 'canceling', 'paused', 'past_due', 'ended'] as const;
export type CherrySubscriptionState = typeof CHERRY_SUBSCRIPTION_STATES[number];
/** A free pass: stored on the list-price offer, but the 요금제 filter keeps it apart from the people who paid that price. */
const GRANT_PLAN = 'grant';

const subscriptionQuery = recordQuery.extend({
    // An unknown filter shows everything rather than failing the page.
    status: z.enum(CHERRY_SUBSCRIPTION_STATES).or(z.literal('')).catch(''),
    plan: z.string().regex(/^[a-z0-9_]{1,40}$/).or(z.literal('')).catch(''),
});

export interface CherrySubscriptionFacetRow { status: string; cancel_at_period_end: boolean; offer_code: string; payment_provider: string }

/** How many subscriptions each option of the 상태 and 요금제 filters would show, each counted under the other filter. */
export function cherrySubscriptionFacets(
    rows: readonly CherrySubscriptionFacetRow[], offers: readonly { code: string; name: string; active: boolean }[],
    selected: { status: CherrySubscriptionState | ''; plan: string },
): {
    states: { total: number; counts: Record<CherrySubscriptionState, number> };
    plans: { total: number; options: { code: string; name: string; count: number }[] };
} {
    // Ended rows can carry the cancel mark too, and a free pass is created with it (it never renews), so it only means
    // 해지 예약 on a paid subscription that still lives.
    const inState = (row: CherrySubscriptionFacetRow, state: CherrySubscriptionState | '') => !state
        || (state === 'canceling' ? row.cancel_at_period_end && row.status !== 'ended' && row.payment_provider !== 'grant' : row.status === state);
    const planOf = (row: CherrySubscriptionFacetRow) => row.payment_provider === 'grant' ? GRANT_PLAN : row.offer_code;
    const ofPlan = rows.filter(row => !selected.plan || planOf(row) === selected.plan);
    const ofState = rows.filter(row => inState(row, selected.status));
    const planCount = (code: string) => ofState.filter(row => planOf(row) === code).length;
    return {
        states: {
            total: ofPlan.length,
            counts: Object.fromEntries(CHERRY_SUBSCRIPTION_STATES.map(state => [state, ofPlan.filter(row => inState(row, state)).length])) as Record<CherrySubscriptionState, number>,
        },
        plans: {
            total: ofState.length,
            options: [...offers.map(offer => ({ ...offer, count: planCount(offer.code) }))
                // An offer no longer sold is listed only while it has rows to show or is the one picked.
                .filter(offer => offer.active || offer.count > 0 || offer.code === selected.plan)
                .map(({ code, name, count }) => ({ code, name, count })),
            { code: GRANT_PLAN, name: '무료 이용권', count: planCount(GRANT_PLAN) }]
                .sort((left, right) => left.name.localeCompare(right.name, 'ko', { numeric: true })),
        },
    };
}

/** Every subscription with its payments, newest first. Checkouts that were never paid are left out. */
export async function loadCherrySubscriptionHistory(input: unknown) {
    const { query, page, status, plan } = subscriptionQuery.parse(input ?? {});
    const from = (page - 1) * PAGE_SIZE;
    const search = await loadMemberSearch(query);
    const searched = (select: string, options?: { count: 'exact' }) => {
        // A subscription starts with its first payment (a grant sets it too); a checkout left on the Groble page, which
        // ends as 'abandoned' a week later, never became one.
        const list = supabaseAdmin.from('cherry_subscriptions').select(select, options).not('first_paid_at', 'is', null);
        if (search && 'or' in search) return list.or(search.or, { referencedTable: 'users' });
        return search ? list.ilike(`users.${search.column}`, search.pattern) : list;
    };
    // The filters' counts need every match, read in pages past the API's 1,000-row cap.
    const facetRows = async () => {
        const all: CherrySubscriptionFacetRow[] = [];
        for (let start = 0; ; start += 1000) {
            const { data, error } = await searched('status, cancel_at_period_end, offer_code, payment_provider, users!inner(id)')
                .order('id').range(start, start + 999);
            assertNoDatabaseError('admin_subscription_filters', error);
            all.push(...((data ?? []) as unknown as CherrySubscriptionFacetRow[]));
            if ((data ?? []).length < 1000) return all;
        }
    };
    let list = searched(`id, status, status_reason, target_username, price_krw, offer_code, payment_provider, variant, source, attribution, first_paid_at, current_period_end, cancel_at_period_end, ended_at, created_at, users!inner(${CHERRY_MEMBER_COLUMNS}), cherry_payments(cycle, provider, status, amount_krw, refunded_krw, paid_at, granted)`, { count: 'exact' });
    // The same rules as cherrySubscriptionFacets, so a filter shows as many rows as its option says.
    if (status === 'canceling') list = list.eq('cancel_at_period_end', true).neq('status', 'ended').neq('payment_provider', 'grant');
    else if (status) list = list.eq('status', status);
    if (plan === GRANT_PLAN) list = list.eq('payment_provider', 'grant');
    else if (plan) list = list.eq('offer_code', plan).neq('payment_provider', 'grant');
    const [{ data, error, count }, paid, matches, offers] = await Promise.all([
        list.order('created_at', { ascending: false }).range(from, from + PAGE_SIZE - 1),
        // The summary card must not take the subscription list down with it.
        cherryRpc<Record<string, unknown>[]>('cherry_paid_by_arm').catch(() => null),
        // Nor may the filters' counts: without them the options still show, uncounted.
        facetRows().catch(() => null),
        rows('cherry_offers', table => table.select('code, name, active')),
    ]);
    assertNoDatabaseError('admin_subscriptions', error);
    const plans = offers as unknown as { code: string; name: string; active: boolean }[];
    return {
        count: count ?? 0, hasNext: from + PAGE_SIZE < (count ?? 0), byArm: paid ? paidByArm(paid) : null,
        counted: matches !== null, ...cherrySubscriptionFacets(matches ?? [], plans, { status, plan }),
        rows: ((data ?? []) as unknown as CherrySubscriptionRecordRow[]).map(row => {
            const { users, cherry_payments: payments, ...subscription } = row;
            return {
                ...subscription, ...cherryMemberContact(users),
                plan_name: row.payment_provider === 'grant' ? null : plans.find(offer => offer.code === row.offer_code)?.name ?? null,
                payments: payments.filter(payment => payment.granted).sort((left, right) => left.cycle - right.cycle),
            };
        }),
    };
}

export const CHERRY_LOOKUP_RESULTS = ['ok', 'private', 'not_found', 'too_large', 'too_small', 'verified', 'blocked', 'unavailable'] as const;
const lookupQuery = recordQuery.extend({
    // An unknown filter shows everything rather than failing the page.
    result: z.enum([...CHERRY_LOOKUP_RESULTS, 'pending']).or(z.literal('')).catch(''),
});

interface CherryLookupRecordRow {
    id: string; username: string; status: 'queued' | 'running' | 'done' | 'failed'; result_code: string | null;
    full_name: string | null; followers_count: number | null; following_count: number | null; posts_count: number | null;
    relationship_limit: number | null;
    attempts: number; created_at: string; completed_at: string | null; user_id: string | null; ip_hash: string | null;
    analysis: { headline?: unknown } | null; entry_source: string | null; entry_detail: string | null; entry_tags: unknown;
    male_probability: number | null; gender_answer: 'confirmed' | 'rejected' | null;
    users: unknown;
}

/**
 * The lookup's "남친이 맞나요?" for the console: whether the start page asked it (the AI rated the owner under 50% a man
 * on a registrable account), the visitor's answer ('none' when asked but never answered), and the rating itself.
 * Null for a lookup with no rating: no AI summary, or finished before the rating was recorded.
 */
export function lookupGenderCheck(row: Pick<CherryLookupRecordRow, 'status' | 'result_code' | 'male_probability' | 'gender_answer'>):
    { asked: boolean; answer: 'confirmed' | 'rejected' | 'none' | null; maleProbability: number } | null {
    if (typeof row.male_probability !== 'number') return null;
    const asked = row.status === 'done' && row.result_code === 'ok' && row.male_probability < CHERRY_GENDER_ASK_BELOW;
    return { asked, answer: asked ? row.gender_answer ?? 'none' : null, maleProbability: row.male_probability };
}

/**
 * Followers and following together against the registration limit the lookup was judged by; null without counts.
 * A lookup finished by a worker that did not record its limit yet falls back to the current setting.
 */
export function lookupRelationships(
    row: Pick<CherryLookupRecordRow, 'followers_count' | 'following_count' | 'relationship_limit'>, currentLimit: number,
): { total: number; limit: number } | null {
    if (row.followers_count === null || row.following_count === null) return null;
    return { total: row.followers_count + row.following_count, limit: row.relationship_limit ?? currentLimit };
}

/** What a person's lookups came to, from the outcomes that say something about registering (see lookupPeople). */
export const CHERRY_LOOKUP_PERSON_GROUPS = ['ok', 'private', 'too_large', 'mixed', 'other'] as const;
export type CherryLookupPersonGroup = typeof CHERRY_LOOKUP_PERSON_GROUPS[number];

export interface CherryLookupPersonRow {
    user_id: string | null; browser_id: string | null; ip_hash: string | null; status: string; result_code: string | null;
}

/**
 * ID lookups counted per person. A member is one person by account; a visitor is one person per browser, and a lookup
 * from before browsers were recorded is tied to the others from the same salted IP. A browser or IP that also made
 * a member's lookup belongs to that member (so two members' lookups from before browsers were recorded, on one IP,
 * would count once; none did when this was written). Console lookups (`operator:`) are no visitor and are left out.
 * Missing and verified accounts say nothing about registering, so they are not counted; a person who typed only those
 * is `excluded`. The rest: any registrable account → 'ok'; otherwise private, too large, or both ('mixed'); and a
 * person with none of the three (too small, blocked, failed or still running) → 'other'.
 */
export function lookupPeople(rows: readonly CherryLookupPersonRow[]): {
    /** byIp: counted people with a visitor lookup known only by its IP. */
    counts: Record<CherryLookupPersonGroup, number>; total: number; excluded: number; byIp: number;
} {
    const parent = new Map<string, string>();
    const find = (key: string): string => {
        let root = key;
        while (parent.get(root) !== root) root = parent.get(root) ?? root;
        parent.set(key, root);
        return root;
    };
    const join = (keys: string[]) => {
        for (const key of keys) if (!parent.has(key)) parent.set(key, key);
        for (const key of keys.slice(1)) parent.set(find(key), find(keys[0]));
    };
    const visitors = rows.filter(row => !row.ip_hash?.startsWith('operator:'));
    const keysOf = visitors.map((row, index) => {
        const keys = [
            ...(row.user_id ? [`u:${row.user_id}`] : []),
            ...(row.browser_id ? [`b:${row.browser_id}`] : row.ip_hash ? [`i:${row.ip_hash}`] : []),
        ];
        return keys.length > 0 ? keys : [`r:${index}`];
    });
    keysOf.forEach(join);
    const people = new Map<string, { outcomes: Set<string>; byIp: boolean }>();
    visitors.forEach((row, index) => {
        const root = find(keysOf[index][0]);
        const person = people.get(root) ?? { outcomes: new Set<string>(), byIp: false };
        person.outcomes.add(row.status === 'failed' ? 'unavailable' : row.status === 'queued' || row.status === 'running' ? 'pending' : row.result_code ?? 'pending');
        // A visitor lookup from before browsers were recorded is known only by its IP.
        if (!row.user_id && !row.browser_id && row.ip_hash) person.byIp = true;
        people.set(root, person);
    });
    const counts = Object.fromEntries(CHERRY_LOOKUP_PERSON_GROUPS.map(group => [group, 0])) as Record<CherryLookupPersonGroup, number>;
    let excluded = 0;
    let byIp = 0;
    for (const { outcomes, byIp: ip } of people.values()) {
        if (![...outcomes].some(outcome => outcome !== 'not_found' && outcome !== 'verified')) { excluded += 1; continue; }
        const group: CherryLookupPersonGroup = outcomes.has('ok') ? 'ok'
            : outcomes.has('private') && outcomes.has('too_large') ? 'mixed'
                : outcomes.has('private') ? 'private' : outcomes.has('too_large') ? 'too_large' : 'other';
        counts[group] += 1;
        if (ip) byIp += 1;
    }
    return { counts, total: CHERRY_LOOKUP_PERSON_GROUPS.reduce((sum, group) => sum + counts[group], 0), excluded, byIp };
}

/** Every lookup's person keys and outcome for the same search, read in pages past the API's 1,000-row cap. */
async function lookupPersonRows(handle: string): Promise<CherryLookupPersonRow[]> {
    const all: CherryLookupPersonRow[] = [];
    for (let from = 0; ; from += 1000) {
        let list = supabaseAdmin.from('cherry_target_checks').select('user_id, browser_id, ip_hash, status, result_code');
        if (handle) list = list.ilike('username', `%${handle}%`);
        const { data, error } = await list.order('created_at').order('id').range(from, from + 999);
        assertNoDatabaseError('admin_target_check_people', error);
        all.push(...((data ?? []) as CherryLookupPersonRow[]));
        if ((data ?? []).length < 1000) return all;
    }
}

/**
 * Every account ID typed into the landing or start page, newest first, with the public counts its lookup found.
 * A repeat of the same ID by the same visitor within 30 minutes reuses the earlier lookup, so it shows once.
 */
export async function loadCherryTargetChecks(input: unknown) {
    const { query, page, result } = lookupQuery.parse(input ?? {});
    const from = (page - 1) * PAGE_SIZE;
    const handle = query.replace(/^@+/, '').toLowerCase().replace(/[\\%_]/g, '\\$&');
    const filtered = (select: string, options: { count: 'exact'; head?: boolean }) => {
        let list = supabaseAdmin.from('cherry_target_checks').select(select, options);
        if (handle) list = list.ilike('username', `%${handle}%`);
        return list;
    };
    let list = filtered(`id, username, status, result_code, full_name, followers_count, following_count, posts_count, relationship_limit, attempts, created_at, completed_at, user_id, ip_hash, analysis, entry_source, entry_detail, entry_tags, male_probability, gender_answer, users(${CHERRY_MEMBER_COLUMNS})`, { count: 'exact' });
    if (result === 'pending') list = list.in('status', ['queued', 'running']);
    else if (result) list = list.eq('result_code', result);
    // Counts per outcome for the same search, so the filter shows where lookups end up.
    const countFor = async (outcome: typeof CHERRY_LOOKUP_RESULTS[number] | 'pending') => {
        const head = filtered('id', { count: 'exact', head: true });
        const { count, error } = await (outcome === 'pending' ? head.in('status', ['queued', 'running']) : head.eq('result_code', outcome));
        assertNoDatabaseError('admin_target_check_counts', error);
        return [outcome, count ?? 0] as const;
    };
    const [listed, counts, settings, personRows] = await Promise.all([
        list.order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + PAGE_SIZE - 1),
        Promise.all([...CHERRY_LOOKUP_RESULTS, 'pending' as const].map(countFor)),
        loadCherrySettings(),
        // The people count is extra: when it cannot be read, the list and its counts still show.
        lookupPersonRows(handle).catch(() => null),
    ]);
    assertNoDatabaseError('admin_target_checks', listed.error);
    const records = (listed.data ?? []) as unknown as CherryLookupRecordRow[];
    // A lookup "became" a subscription when the same member registered the same account.
    const members = [...new Set(records.flatMap(row => row.user_id ? [row.user_id] : []))];
    const subscriptions = members.length === 0 ? [] : await rows('cherry_subscriptions', table => table
        .select('user_id, target_username, status').in('user_id', members).not('first_paid_at', 'is', null)
        .order('created_at', { ascending: false }));
    const subscribed = new Map<string, string>();
    for (const row of subscriptions) {
        const key = `${row.user_id}|${row.target_username}`;
        if (!subscribed.has(key)) subscribed.set(key, String(row.status));
    }
    return {
        count: listed.count ?? 0, hasNext: from + PAGE_SIZE < (listed.count ?? 0),
        counts: Object.fromEntries(counts) as Record<typeof CHERRY_LOOKUP_RESULTS[number] | 'pending', number>,
        // The same search counted per person, for the shares' 유저 view.
        people: personRows ? lookupPeople(personRows) : null,
        rows: records.map(row => ({
            id: row.id, username: row.username, fullName: row.full_name,
            // A failed lookup ran out of attempts; the visitor saw "확인할 수 없어요".
            result: row.status === 'failed' ? 'unavailable' : row.status === 'queued' || row.status === 'running' ? 'pending' : row.result_code,
            followersCount: row.followers_count, followingCount: row.following_count, postsCount: row.posts_count,
            relationships: lookupRelationships(row, settings.max_relationships),
            attempts: row.attempts, createdAt: row.created_at, completedAt: row.completed_at,
            member: cherryMemberCell(row.users),
            // A free pass from the console looks the account up as `operator:<id>`, not as the member typing it.
            byOperator: row.ip_hash?.startsWith('operator:') === true,
            // Anonymous visitors are grouped by a short slice of the salted IP hash, never the address.
            visitor: row.user_id || !row.ip_hash || row.ip_hash.startsWith('operator:') ? null : row.ip_hash.slice(0, 6),
            aiHeadline: typeof row.analysis?.headline === 'string' ? row.analysis.headline : null,
            genderCheck: lookupGenderCheck(row),
            // Where the visitor came from; lookups from before it was recorded and console lookups have none ("기록 없음").
            // A detail without a source is an operator backfill that could not name the channel (20261209052000).
            entry: row.entry_source ? cherryEntryLabel(row.entry_source, row.entry_detail) : row.entry_detail || null,
            entryTags: cherryEntryTagsText(row.entry_tags),
            subscription: row.user_id ? subscribed.get(`${row.user_id}|${row.username}`) ?? null : null,
        })),
    };
}

/**
 * The screen one lookup ended on, for the list's "결과 화면" button; null for an unknown ID. Read from the stored row,
 * so it opens long after the visitor's 30 minutes and never runs the public lookup route or its analytics.
 */
export async function loadCherryLookupPreview(id: unknown): Promise<CherryLookupPreview | null> {
    const parsed = uuid.safeParse(id);
    if (!parsed.success) return null;
    const { data, error } = await supabaseAdmin.from('cherry_target_checks')
        .select('id, username, status, result_code, full_name, followers_count, following_count, posts_count, profile_pic_url, analysis, user_id, created_at, entry_source, entry_detail, entry_tags')
        .eq('id', parsed.data).maybeSingle();
    assertNoDatabaseError('admin_target_check_preview', error);
    return data ? targetLookupPreview(data as unknown as CherryLookupPreviewRow) : null;
}
