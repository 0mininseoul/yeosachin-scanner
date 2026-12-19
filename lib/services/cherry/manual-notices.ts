import { NAMCHIN_ADMIN_CONSOLE_PATH } from '@/lib/contracts/admin-console';
import { CANONICAL_APP_ORIGIN } from '@/lib/constants/app-url';
import { postCherryDiscordMessage } from '@/lib/services/earlybird/payment-discord';
import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    cherryNoticeText, cherryNotificationStore, composeCherryNotice,
    type CherryNotificationKind, type CherryNotificationStore,
} from './notifications';
import { assertNoDatabaseError } from './rpc';
import { localKoreanNumber } from './solapi';
import { loadCherrySettings, recordCherryAudit } from './store';

/**
 * Texts the operator sends by hand from the notice phone (CHERRY_NOTICE_NUMBER) and marks sent in the console:
 * every queued notice while "알림 발송" is off, and at any time the 'manual' ones, which the worker could not send
 * as Alimtalk (owner, 2026-12-10: the worker never sends a text).
 */
export interface CherryManualNotice {
    id: string;
    kind: CherryNotificationKind;
    createdAt: string;
    /** Set while the notice should still wait (the night rule), so the operator does not text at night. */
    notBefore: string | null;
    target: string | null;
    /** Local digits for the sms: link, e.g. 01012345678. */
    phone: string | null;
    text: string | null;
    /** Why the worker left it to the operator: 'text_only', 'alimtalk_unset' or 'kakao_<Solapi code>'. */
    reason: string | null;
    /**
     * Why it must not go out as it is: the account was reported, the member left, the data could not be read, or it
     * waited past the 36 hours after which the worker would have let it expire.
     */
    hold: 'target_reported' | 'recipient_removed' | 'no_phone' | 'unreadable' | 'expired' | null;
}

const MANUAL_LIST_LIMIT = 30;
/** The same limit cherry_claim_notifications applies to queued notices. */
const EXPIRE_MS = 36 * 3_600_000;

interface QueuedRow {
    id: string; subscription_id: string; kind: CherryNotificationKind; report_id: string | null;
    payload: Record<string, unknown>; created_at: string; send_after: string; status: string; error_code: string | null;
}

/** The statuses the operator sends by hand: queued ones only while the worker is not sending. */
export function cherryManualStatuses(notificationsEnabled: boolean): readonly string[] {
    return notificationsEnabled ? ['manual'] : ['queued', 'manual'];
}

export async function loadCherryManualNotices(
    statuses: readonly string[], store: CherryNotificationStore = cherryNotificationStore, nowMs = Date.now(),
): Promise<CherryManualNotice[]> {
    const { data, error } = await supabaseAdmin.from('cherry_notifications')
        .select('id, subscription_id, kind, report_id, payload, created_at, send_after, status, error_code')
        .in('status', [...statuses]).order('created_at').limit(MANUAL_LIST_LIMIT);
    assertNoDatabaseError('manual_notices', error);
    return Promise.all(((data ?? []) as QueuedRow[]).map(async row => {
        const base = {
            id: row.id, kind: row.kind, createdAt: row.created_at, notBefore: Date.parse(row.send_after) > nowMs ? row.send_after : null,
            target: null, phone: null, text: null, reason: row.status === 'manual' ? row.error_code : null,
        };
        if (Date.parse(row.send_after) < nowMs - EXPIRE_MS) return { ...base, hold: 'expired' } as const;
        try {
            const composed = await composeCherryNotice(row, store);
            if (composed.outcome !== 'ready') return { ...base, hold: composed.outcome === 'blocked' ? 'target_reported' : 'recipient_removed' } as const;
            const phone = composed.subscription.recipient_phone ? localKoreanNumber(composed.subscription.recipient_phone) : null;
            return {
                ...base, target: composed.subscription.target_username, phone,
                text: cherryNoticeText(composed.message), hold: phone ? null : 'no_phone',
            } as const;
        } catch {
            return { ...base, hold: 'unreadable' } as const;
        }
    }));
}

const KIND_LABELS: Record<CherryNotificationKind, string> = {
    new_mutual: '새 맞팔', baseline_ready: '첫 리포트', baseline_delayed: '준비 지연', target_unavailable: '이용 중지',
    renewal_due: '만료 예정', subscription_lapsed: '만료', payment_failed: '결제 실패', price_change: '요금 안내',
    refund_done: '환불 완료', welcome: '구독 시작',
};

/** Kinds and counts only: the Discord line never carries a phone number, a handle or the text itself. */
export function cherryManualAlertText(fresh: readonly { kind: CherryNotificationKind }[], waiting: number): string {
    const counts = new Map<CherryNotificationKind, number>();
    for (const notice of fresh) counts.set(notice.kind, (counts.get(notice.kind) ?? 0) + 1);
    const kinds = [...counts].map(([kind, count]) => `${KIND_LABELS[kind] ?? kind} ${count}`).join(' · ');
    return [
        `📨 체리 폰으로 보낼 문자가 ${fresh.length}건 생겼어요 (${kinds})`,
        `지금 보낼 문자는 모두 ${waiting}건이에요. 운영 콘솔 > 서비스 운영 > 보낼 문자에서 보내 주세요.`,
        `${CANONICAL_APP_ORIGIN}${NAMCHIN_ADMIN_CONSOLE_PATH}&view=service`,
    ].join('\n');
}

export interface CherryManualAlertStore {
    notificationsEnabled(): Promise<boolean>;
    /** Ids the last alert covered; empty before the first alert. */
    lastAlerted(): Promise<string[]>;
    /** Notices in these statuses that may go out now: past their night wait and not yet past the 36-hour expiry. */
    due(nowMs: number, statuses: readonly string[]): Promise<{ id: string; kind: CherryNotificationKind }[]>;
    recordAlert(ids: string[], fresh: number): Promise<void>;
}

const ALERT_ACTION = 'manual_notice_alert';

export const cherryManualAlertStore: CherryManualAlertStore = {
    notificationsEnabled: async () => (await loadCherrySettings()).notifications_enabled,
    lastAlerted: async () => {
        const { data, error } = await supabaseAdmin.from('cherry_audit_log').select('detail').eq('action', ALERT_ACTION)
            .order('id', { ascending: false }).limit(1);
        assertNoDatabaseError('manual_alert_last', error);
        const ids = (data?.[0]?.detail as { ids?: unknown } | undefined)?.ids;
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    },
    due: async (nowMs, statuses) => {
        const { data, error } = await supabaseAdmin.from('cherry_notifications').select('id, kind').in('status', [...statuses])
            .lte('send_after', new Date(nowMs).toISOString()).gte('send_after', new Date(nowMs - EXPIRE_MS).toISOString())
            .order('send_after').order('id').limit(200);
        assertNoDatabaseError('manual_alert_due', error);
        return (data ?? []) as { id: string; kind: CherryNotificationKind }[];
    },
    // The audit row is the alert's own record; its ids are what the next minute leaves out.
    recordAlert: (ids, fresh) => recordCherryAudit(null, ALERT_ACTION, null, { ids, count: fresh }),
};

/**
 * A paid subscription still saving its first list this long after payment goes to the operator, who fixes it by hand
 * (owner, 2026-12-10). The member is not told: no '첫 목록 지연' Alimtalk and no refund button.
 */
export const CHERRY_BASELINE_DELAY_MS = 3_600_000;
const DELAY_ALERT_ACTION = 'baseline_delay_alert';

export interface CherryDelayAlertStore {
    /** Subscriptions still preparing their first list past the delay. */
    late(nowMs: number): Promise<string[]>;
    /** Which of these the operator was already told about. */
    alerted(ids: readonly string[]): Promise<string[]>;
    record(ids: readonly string[]): Promise<void>;
}

export const cherryDelayAlertStore: CherryDelayAlertStore = {
    late: async nowMs => {
        const { data, error } = await supabaseAdmin.from('cherry_subscriptions').select('id').eq('status', 'preparing')
            .lte('first_paid_at', new Date(nowMs - CHERRY_BASELINE_DELAY_MS).toISOString()).order('first_paid_at').limit(100);
        assertNoDatabaseError('delay_alert_late', error);
        return (data ?? []).map(row => String(row.id));
    },
    alerted: async ids => {
        if (ids.length === 0) return [];
        const { data, error } = await supabaseAdmin.from('cherry_audit_log').select('subject')
            .eq('action', DELAY_ALERT_ACTION).in('subject', [...ids]);
        assertNoDatabaseError('delay_alert_told', error);
        return (data ?? []).map(row => String(row.subject));
    },
    // One audit row per subscription: it is announced once, however long it stays late.
    record: async ids => {
        for (const id of ids) await recordCherryAudit(null, DELAY_ALERT_ACTION, id, {});
    },
};

/** Counts only: the Discord line never carries a handle, a name or a phone number. */
export function cherryDelayAlertText(fresh: number, late: number): string {
    return [
        `⏳ 체리 첫 목록 수집이 결제 후 1시간 넘게 끝나지 않은 구독이 ${fresh}건 생겼어요 (지금 늦어지는 구독 모두 ${late}건)`,
        '회원에게는 알림이 가지 않아요. 운영 콘솔 > 서비스 운영 > 이용 중인 구독에서 \'첫 목록 지연\'을 확인하고 직접 처리해 주세요.',
        `${CANONICAL_APP_ORIGIN}${NAMCHIN_ADMIN_CONSOLE_PATH}&view=service`,
    ].join('\n');
}

/** Tells the operator once for each late subscription. Nothing happens when Discord is not set up. */
export async function alertCherryBaselineDelays(
    store: CherryDelayAlertStore = cherryDelayAlertStore, post: typeof postCherryDiscordMessage = postCherryDiscordMessage,
    nowMs = Date.now(),
): Promise<number> {
    const late = await store.late(nowMs);
    if (late.length === 0) return 0;
    const told = new Set(await store.alerted(late));
    const fresh = late.filter(id => !told.has(id));
    if (fresh.length === 0) return 0;
    const posted = await post(cherryDelayAlertText(fresh.length, late.length));
    if (posted === null) return 0;
    if (!posted) throw new Error('CHERRY_DELAY_ALERT_FAILED');
    await store.record(fresh);
    return fresh.length;
}

/**
 * Tells the operator on Discord when texts can be sent by hand, once for each notice, at the time it may go out (a
 * notice queued at night is announced in the morning, except a new member's first two notices). A notice that comes back to the queue, such as one released
 * after a report, is announced again. While the worker sends, only the notices it left as texts count. Nothing
 * happens when Discord is not set up.
 */
export async function alertCherryManualNotices(
    store: CherryManualAlertStore = cherryManualAlertStore, post: typeof postCherryDiscordMessage = postCherryDiscordMessage,
    nowMs = Date.now(),
): Promise<number> {
    const due = await store.due(nowMs, cherryManualStatuses(await store.notificationsEnabled()));
    const alerted = await store.lastAlerted();
    const fresh = due.filter(notice => !alerted.includes(notice.id));
    if (fresh.length === 0) {
        // A sent, skipped or held notice leaves the list, so it is announced again if it ever comes back.
        const dueIds = new Set(due.map(notice => notice.id));
        if (alerted.some(id => !dueIds.has(id))) await store.recordAlert([...dueIds], 0);
        return 0;
    }
    const posted = await post(cherryManualAlertText(fresh, due.length));
    if (posted === null) return 0;
    if (!posted) throw new Error('CHERRY_MANUAL_ALERT_FAILED');
    // Everything due now counts as told; a notice that leaves the queue drops out of the next list.
    await store.recordAlert(due.map(notice => notice.id), fresh.length);
    return fresh.length;
}
