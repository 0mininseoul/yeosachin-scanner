import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    CHERRY_ALIMTALK_BUTTONS, cherryNoticeText, cherryNotificationStore, composeCherryNotice,
    type CherryNotificationKind,
} from './notifications';
import { assertNoDatabaseError } from './rpc';
import type { CherrySubscription } from './store';

/** How far back the console reads one subscription's collection, reports and notices. */
export const CHERRY_ACTIVITY_DAYS = 35;
const CHECK_LIMIT = 80;
const NOTICE_LIMIT = 80;
const REPORT_LIMIT = 40;
/** The accounts a report row lists; the report page has the rest. */
const REPORT_ACCOUNT_LIMIT = 12;

export interface CherryActivityCheck {
    id: string;
    kind: 'baseline' | 'daily';
    date: string;
    status: 'queued' | 'running' | 'succeeded' | 'failed';
    attempts: number;
    items: number;
    followers: number | null;
    following: number | null;
    /** Lists read this time; a daily check whose counts did not move reads none. */
    read: string[];
    /** Lists left for later by the monthly rows. */
    paced: string[];
    /** Counts that changed without a sign of a new mutual (one rose while the other stood still, or both fell), so no list was read. */
    moved: string[];
    newCount: number | null;
    supplement: number | null;
    errorCode: string | null;
    createdAt: string;
    finishedAt: string | null;
    runs: number;
    costUsd: number;
}

export interface CherryActivityAccount { username: string; fullName: string | null; isPrivate: boolean; supplement: boolean }

export interface CherryActivityReport {
    id: string;
    checkId: string;
    date: string;
    status: 'building' | 'ready';
    newCount: number;
    readyAt: string | null;
    createdAt: string;
    accounts: CherryActivityAccount[];
    /** Accounts past REPORT_ACCOUNT_LIMIT. */
    more: number;
    costUsd: number;
}

export interface CherryActivityNotice {
    id: string;
    kind: CherryNotificationKind;
    status: string;
    channel: 'alimtalk' | 'sms' | 'email' | null;
    createdAt: string;
    sendAfter: string;
    sentAt: string | null;
    deliveryCheckedAt: string | null;
    errorCode: string | null;
    reportId: string | null;
    /** The message body as the member reads it: Alimtalk text, or the hand-sent text with its link. */
    text: string | null;
    /** The Alimtalk button label and where it goes. */
    button: { label: string; link: string } | null;
    /**
     * 'sent': the words kept when it went out. 'rebuilt': written again now from the same template and stored data, since the sent text is not kept. The
     * words and IDs match what went out; a first report's public/private split is counted from today's list.
     */
    textSource: 'sent' | 'rebuilt' | null;
    /** For a first report: the mutual count stored when it was queued, to read against a rebuilt split. */
    queuedMutuals: number | null;
}

export interface CherrySubscriptionActivity {
    subscriptionId: string;
    target: string;
    since: string;
    checks: CherryActivityCheck[];
    reports: CherryActivityReport[];
    notices: CherryActivityNotice[];
    loadedAt: string;
}

const subscriptionIdSchema = z.string().uuid();

interface CheckRow {
    id: string; kind: 'baseline' | 'daily'; check_date: string; status: CherryActivityCheck['status']; attempts: number;
    items_collected: number; result: Record<string, unknown> | null; error_code: string | null; created_at: string; finished_at: string | null;
}
interface ReportRow { id: string; check_id: string; report_date: string; status: 'building' | 'ready'; new_count: number; ready_at: string | null; created_at: string }
interface EventRow { report_id: string; username: string; full_name: string | null; is_private: boolean; kind: 'new' | 'supplement'; position: number }
interface NoticeRow {
    id: string; subscription_id: string; kind: CherryNotificationKind; status: string; channel: CherryActivityNotice['channel'];
    report_id: string | null; payload: Record<string, unknown>; created_at: string; send_after: string; sent_at: string | null;
    delivery_checked_at: string | null; error_code: string | null; sent_text: string | null;
}
interface RunRow { owner_key: string; estimated_cost_usd: number | string | null }

function list(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Paid provider runs by the check or report they belong to (`check:<id>`, `report:<id>`). */
function costs(runs: readonly RunRow[]): Map<string, { runs: number; usd: number }> {
    const byOwner = new Map<string, { runs: number; usd: number }>();
    for (const run of runs) {
        const entry = byOwner.get(run.owner_key) ?? { runs: 0, usd: 0 };
        entry.runs += 1;
        entry.usd += Number(run.estimated_cost_usd ?? 0);
        byOwner.set(run.owner_key, entry);
    }
    return byOwner;
}

type MutualCounts = { public: number; private: number };

/**
 * Writes a past notice again with composeCherryNotice: the subscription as it stood when the notice went out (its
 * last finished check before then dates a first report), no report hold (the console shows what was sent, held or
 * not), and the mutual counts read once for every first report.
 */
async function rebuildNotice(
    row: NoticeRow, subscription: CherrySubscription, lastCheckBefore: (at: string) => string | null,
    counts: { current: Promise<MutualCounts> | null },
): Promise<Pick<CherryActivityNotice, 'text' | 'button' | 'textSource'>> {
    const none = { text: null, button: null, textSource: null };
    const at = row.sent_at ?? row.created_at;
    try {
        const composed = await composeCherryNotice(row, {
            loadSubscription: async () => ({ ...subscription, last_checked_at: lastCheckBefore(at) }),
            loadAccounts: cherryNotificationStore.loadAccounts,
            loadMutualCounts: id => (counts.current ??= cherryNotificationStore.loadMutualCounts(id)),
            isSuspended: async () => false,
        });
        if (composed.outcome !== 'ready') return none;
        const { message } = composed;
        // A hand-sent text carries its link in the body; an Alimtalk puts it on the button.
        if (row.channel === 'sms' || row.channel === 'email' || !message.alimtalk) {
            return { text: cherryNoticeText(message), button: null, textSource: 'rebuilt' };
        }
        return {
            text: message.text, textSource: 'rebuilt',
            button: message.link ? { label: CHERRY_ALIMTALK_BUTTONS[message.alimtalk.template], link: message.link } : null,
        };
    } catch {
        return none;
    }
}

/** The kept words of a notice sent since they are stored; older ones are written again. The button is always rebuilt. */
async function noticeText(
    row: NoticeRow, subscription: CherrySubscription, lastCheckBefore: (at: string) => string | null,
    counts: { current: Promise<MutualCounts> | null },
): Promise<Pick<CherryActivityNotice, 'text' | 'button' | 'textSource'>> {
    const rebuilt = await rebuildNotice(row, subscription, lastCheckBefore, counts);
    // Kept words describe a send that happened; a notice queued again or waiting to be sent by hand shows what would go out now.
    return row.sent_text && row.status === 'sent' ? { text: row.sent_text, button: rebuilt.button, textSource: 'sent' } : rebuilt;
}

/**
 * One subscription's automatic work for the console: each collection (what it read, what it cost), each new-mutual
 * report with its accounts, and each notice with the words the member got. Operators only; the route checks that.
 */
export async function loadCherrySubscriptionActivity(input: unknown, nowMs = Date.now()): Promise<CherrySubscriptionActivity | null> {
    const parsed = subscriptionIdSchema.safeParse(input);
    if (!parsed.success) return null;
    const id = parsed.data;
    const since = new Date(nowMs - CHERRY_ACTIVITY_DAYS * 86_400_000).toISOString();
    const { data: subscriptionData, error: subscriptionError } = await supabaseAdmin.from('cherry_subscriptions').select('*').eq('id', id).maybeSingle();
    assertNoDatabaseError('activity_subscription', subscriptionError);
    const subscription = subscriptionData as CherrySubscription | null;
    if (!subscription) return null;

    const [checks, reports, notices, runs] = await Promise.all([
        supabaseAdmin.from('cherry_checks')
            .select('id, kind, check_date, status, attempts, items_collected, result, error_code, created_at, finished_at')
            .eq('subscription_id', id).gte('created_at', since).order('created_at', { ascending: false }).limit(CHECK_LIMIT),
        supabaseAdmin.from('cherry_reports').select('id, check_id, report_date, status, new_count, ready_at, created_at')
            .eq('subscription_id', id).gte('created_at', since).order('created_at', { ascending: false }).limit(REPORT_LIMIT),
        supabaseAdmin.from('cherry_notifications')
            .select('id, subscription_id, kind, status, channel, report_id, payload, created_at, send_after, sent_at, delivery_checked_at, error_code, sent_text')
            .eq('subscription_id', id).gte('created_at', since).order('created_at', { ascending: false }).limit(NOTICE_LIMIT),
        supabaseAdmin.from('cherry_provider_runs').select('owner_key, estimated_cost_usd')
            .eq('subscription_id', id).gte('created_at', since).limit(1000),
    ]);
    assertNoDatabaseError('activity_checks', checks.error);
    assertNoDatabaseError('activity_reports', reports.error);
    assertNoDatabaseError('activity_notices', notices.error);
    assertNoDatabaseError('activity_runs', runs.error);
    const checkRows = (checks.data ?? []) as CheckRow[];
    const reportRows = (reports.data ?? []) as ReportRow[];
    const noticeRows = (notices.data ?? []) as NoticeRow[];
    const spend = costs((runs.data ?? []) as RunRow[]);

    const events = new Map<string, EventRow[]>();
    if (reportRows.length > 0) {
        const { data, error } = await supabaseAdmin.from('cherry_mutual_events')
            .select('report_id, username, full_name, is_private, kind, position')
            .in('report_id', reportRows.map(report => report.id)).order('position').limit(2000);
        assertNoDatabaseError('activity_events', error);
        for (const event of (data ?? []) as EventRow[]) {
            events.set(event.report_id, [...(events.get(event.report_id) ?? []), event]);
        }
    }

    // A first report is dated by the subscription's last finished check before it went out.
    const finished = checkRows.filter(check => check.status === 'succeeded' && check.finished_at)
        .map(check => check.finished_at as string).sort();
    const lastCheckBefore = (at: string): string | null => {
        const before = finished.filter(value => value <= at);
        return before.at(-1) ?? subscription.baseline_at ?? null;
    };
    const counts: { current: Promise<MutualCounts> | null } = { current: null };

    return {
        subscriptionId: id,
        target: subscription.target_username,
        since,
        checks: checkRows.map(check => {
            const result = check.result ?? {};
            const cost = spend.get(`check:${check.id}`);
            return {
                id: check.id, kind: check.kind, date: check.check_date, status: check.status, attempts: Number(check.attempts),
                items: Number(check.items_collected), followers: numberOrNull(result.followers), following: numberOrNull(result.following),
                read: list(result.read), paced: list(result.paced), moved: list(result.moved), newCount: numberOrNull(result.new), supplement: numberOrNull(result.supplement),
                errorCode: check.error_code, createdAt: check.created_at, finishedAt: check.finished_at,
                runs: cost?.runs ?? 0, costUsd: cost?.usd ?? 0,
            };
        }),
        reports: reportRows.map(report => {
            const accounts = events.get(report.id) ?? [];
            return {
                id: report.id, checkId: report.check_id, date: report.report_date, status: report.status, newCount: Number(report.new_count),
                readyAt: report.ready_at, createdAt: report.created_at,
                accounts: accounts.slice(0, REPORT_ACCOUNT_LIMIT).map(event => ({
                    username: event.username, fullName: event.full_name, isPrivate: event.is_private, supplement: event.kind === 'supplement',
                })),
                more: Math.max(0, accounts.length - REPORT_ACCOUNT_LIMIT),
                costUsd: spend.get(`report:${report.id}`)?.usd ?? 0,
            };
        }),
        notices: await Promise.all(noticeRows.map(async row => ({
            id: row.id, kind: row.kind, status: row.status, channel: row.channel, createdAt: row.created_at, sendAfter: row.send_after,
            sentAt: row.sent_at, deliveryCheckedAt: row.delivery_checked_at, errorCode: row.error_code, reportId: row.report_id,
            queuedMutuals: row.kind === 'baseline_ready' ? numberOrNull(row.payload?.mutuals) : null,
            ...await noticeText(row, subscription, lastCheckBefore, counts),
        }))),
        loadedAt: new Date(nowMs).toISOString(),
    };
}
