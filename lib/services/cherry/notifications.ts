import { Resend } from 'resend';
import { CANONICAL_APP_ORIGIN } from '@/lib/constants/app-url';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { assertNoDatabaseError, cherryRpc } from './rpc';
import { readSolapiConfig, sendSolapi, SolapiRejectedError, SolapiUnknownError, type SolapiConfig } from './solapi';
import { loadCherrySubscription, type CherrySubscription } from './store';
import { cherryDottedDate } from './kst-dates';
import { cherryArmLink, cherryNoticeArm, type CherryArm } from './link-preview';
import { isCherryTargetSuspended } from './target-reports';

export type CherryNotificationKind = 'new_mutual' | 'baseline_ready' | 'baseline_delayed' | 'target_unavailable'
    | 'renewal_due' | 'subscription_lapsed' | 'payment_failed' | 'price_change' | 'refund_done' | 'welcome';

/** Notices that carry what was observed. A reported account stops these; stop and refund notices still go out. */
export const CHERRY_REPORT_BLOCKED_KINDS: readonly CherryNotificationKind[] = ['new_mutual', 'baseline_ready'];

export interface CherryNotificationRow {
    id: string;
    subscription_id: string;
    kind: CherryNotificationKind;
    report_id: string | null;
    payload: Record<string, unknown>;
    lease_token: string;
    attempts: number;
}

/**
 * `text` is the notice without its link. Text messages and e-mail carry both in one message (see
 * cherryNoticeText); Alimtalk will put the link on a button.
 */
export interface CherryMessage { subject: string; text: string; link: string | null; variables: Record<string, string> }

/**
 * One message with the link on its own line. Carriers mark every API text "[Web발신]", so a separate link text
 * gets no preview and only repeats the mark.
 */
export function cherryNoticeText(message: Pick<CherryMessage, 'text' | 'link'>): string {
    return message.link ? `${message.text}\n\n${message.link}` : message.text;
}
export interface CherryEmailConfig { apiKey: string; from: string }

const won = new Intl.NumberFormat('ko-KR');
const koreanDate = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric' });

export function readCherryEmailConfig(env: Record<string, string | undefined> = process.env): CherryEmailConfig | null {
    const apiKey = env.RESEND_API_KEY?.trim();
    const from = env.CHERRY_EMAIL_FROM?.trim();
    return apiKey && apiKey !== 'xxx' && from ? { apiKey, from } : null;
}

const UNAVAILABLE_REASONS: Record<string, string> = {
    private: '비공개로 전환되어', not_found: '확인되지 않아', too_large: '확인할 수 있는 인원을 넘어',
    blocked: '확인 중단 대상이 되어', operator: '고객센터에서 처리되어',
};

function date(value: unknown): string {
    return typeof value === 'string' ? koreanDate.format(new Date(value)) : '';
}

/** Variable names are what the Alimtalk templates must use. */
export function buildCherryMessage(
    kind: CherryNotificationKind, target: string, payload: Record<string, unknown>,
    context: {
        reportId: string | null; accounts: string[];
        /** For the mutual report: one page per subscription, its current counts, and the last check. */
        subscriptionId?: string; counts?: { public: number; private: number }; checkedAt?: string | null;
        /** The landing the member came through, so the link's preview talks about the same person. */
        arm?: CherryArm;
    },
): CherryMessage {
    const arm = context.arm ?? 'bf';
    const home = cherryArmLink(`${CANONICAL_APP_ORIGIN}/cherry/home`, arm);
    const id = `@${target}`;
    switch (kind) {
        case 'new_mutual': {
            // One fixed shape for every report, so a single Alimtalk template matches it. Uncertain accounts are
            // marked on the report page instead.
            const count = Number(payload.count ?? context.accounts.length);
            const listed = context.accounts.slice(0, 3).map(account => `@${account}`);
            const rest = Math.max(0, count - listed.length);
            const list = rest > 0 ? [...listed, `외 ${rest}명`].join('\n') : listed.join('\n');
            const link = cherryArmLink(`${CANONICAL_APP_ORIGIN}/cherry/reports/${context.reportId}`, arm);
            return {
                subject: '체리 새 맞팔 알림',
                text: `[체리] 등록하신 ${id} 계정에서 새 맞팔 ${count}명을 확인했어요.\n\n${list}`,
                link, variables: { target: id, count: String(count), accounts: list, link },
            };
        }
        case 'baseline_ready': {
            const counts = context.counts;
            const total = counts ? counts.public + counts.private : Number(payload.mutuals ?? 0);
            const day = context.checkedAt ? cherryDottedDate(context.checkedAt) : '';
            const link = context.subscriptionId ? cherryArmLink(`${CANONICAL_APP_ORIGIN}/cherry/reports/${context.subscriptionId}`, arm) : home;
            const split = counts ? `\n공개 ${won.format(counts.public)}명 · 비공개 ${won.format(counts.private)}명` : '';
            return { subject: '체리 맞팔 계정 리포트',
                text: `[체리] ${id}님의 맞팔 계정 리포트${day ? ` (${day})` : ''}\n\n현재 맞팔 ${won.format(total)}명을 저장했어요.${split}\n내일부터 매일 새 맞팔을 확인해요.`,
                link, variables: { target: id, date: day, count: String(total), public: String(counts?.public ?? ''),
                    private: String(counts?.private ?? ''), link } };
        }
        case 'baseline_delayed':
            return { subject: '체리 준비 지연 안내',
                text: `[체리] 기다리게 해서 죄송해요. ${id} 계정의 첫 목록을 아직 저장하지 못했어요. 계속 준비하거나 전액 환불을 받을 수 있어요.`,
                link: home, variables: { target: id, link: home } };
        case 'welcome':
            return { subject: '체리 구독 시작',
                text: `[체리] 체리 구독이 시작됐어요. ${id}의 새 맞팔이 생기면 이 번호로 알려드려요.`,
                link: home, variables: { target: id, link: home } };
        case 'target_unavailable': {
            const refund = Number(payload.refundKrw ?? 0);
            const reason = UNAVAILABLE_REASONS[String(payload.code)] ?? UNAVAILABLE_REASONS.not_found;
            return { subject: '체리 이용 중지 안내',
                text: `[체리] ${id} 계정이 ${reason} 이용을 중지했어요. 다음 결제는 청구되지 않아요.${refund > 0 ? `\n남은 기간 요금 ${won.format(refund)}원을 환불해 드려요.` : ''}`,
                link: home, variables: { target: id, reason, refund: won.format(refund), link: home } };
        }
        case 'renewal_due':
            return { subject: '체리 이용권 만료 예정',
                text: `[체리] 이용권이 ${date(payload.periodEnd)}에 끝나요. 이어서 이용하려면 연장해 주세요.`,
                link: home, variables: { date: date(payload.periodEnd), link: home } };
        case 'subscription_lapsed':
            return { subject: '체리 이용권 만료',
                text: `[체리] 이용권이 끝나 ${id} 계정 확인을 멈췄어요. 4일 안에 연장하면 기존 목록에서 이어서 확인해요.`,
                link: home, variables: { target: id, link: home } };
        case 'payment_failed':
            return { subject: '체리 결제 실패',
                text: '[체리] 정기 결제가 승인되지 않았어요. 결제 수단을 확인해 주세요.', link: home, variables: { link: home } };
        case 'price_change':
            return { subject: '체리 요금 안내',
                text: `[체리] 혜택 기간이 끝나 ${date(payload.periodEnd)} 이후 결제부터 월 ${won.format(Number(payload.priceKrw ?? 0))}원이 적용돼요. 원하지 않으면 그 전에 해지할 수 있어요.`,
                link: home, variables: { date: date(payload.periodEnd), price: won.format(Number(payload.priceKrw ?? 0)), link: home } };
        case 'refund_done':
            return { subject: '체리 환불 완료',
                text: `[체리] ${won.format(Number(payload.refundKrw ?? 0))}원 환불을 마쳤어요. 카드사에 따라 3~4영업일이 걸릴 수 있어요.`,
                link: home, variables: { refund: won.format(Number(payload.refundKrw ?? 0)), link: home } };
    }
}

export interface CherryDeliveryDeps {
    solapi: SolapiConfig | null;
    email: CherryEmailConfig | null;
    sendSolapi: typeof sendSolapi;
    sendEmail(config: CherryEmailConfig, input: { to: string; subject: string; text: string; key: string }): Promise<string>;
}

export type CherryDelivery =
    | { status: 'sent'; channel: 'alimtalk' | 'sms' | 'email'; messageId: string }
    | { status: 'failed'; code: string }
    | { status: 'unconfirmed'; channel: 'alimtalk' | 'sms'; code: string };

/** Moves to the next channel only after a clear refusal; an unknown outcome stops for an operator. */
export async function deliverCherryMessage(
    input: { id: string; kind: CherryNotificationKind; phone: string | null; email: string | null; message: CherryMessage },
    deps: CherryDeliveryDeps,
): Promise<CherryDelivery> {
    let code = 'no_channel';
    if (deps.solapi && input.phone) {
        const templateId = deps.solapi.channelId ? deps.solapi.templates[input.kind] : undefined;
        for (const channel of templateId ? ['alimtalk', 'sms'] as const : ['sms'] as const) {
            try {
                const result = await deps.sendSolapi(deps.solapi, {
                    to: input.phone, subject: input.message.subject,
                    // An Alimtalk text must match its template; the link goes on the template's button.
                    text: channel === 'alimtalk' ? input.message.text : cherryNoticeText(input.message),
                    ...(channel === 'alimtalk' && templateId ? { kakao: { templateId, variables: input.message.variables } } : {}),
                });
                return { status: 'sent', channel, messageId: result.groupId };
            } catch (error) {
                if (error instanceof SolapiUnknownError) return { status: 'unconfirmed', channel, code: 'provider_unknown' };
                code = error instanceof SolapiRejectedError ? error.code : 'provider_error';
            }
        }
    }
    if (deps.email && input.email) {
        try {
            const messageId = await deps.sendEmail(deps.email, {
                to: input.email, subject: input.message.subject, key: `cherry-${input.id}`,
                text: cherryNoticeText(input.message),
            });
            return { status: 'sent', channel: 'email', messageId };
        } catch {
            code = 'email_failed';
        }
    }
    return { status: 'failed', code };
}

async function sendEmailWithResend(
    config: CherryEmailConfig, input: { to: string; subject: string; text: string; key: string },
): Promise<string> {
    // The key makes a retried request return the first message instead of sending another.
    const { data, error } = await new Resend(config.apiKey).emails.send(
        { from: config.from, to: input.to, subject: `[체리] ${input.subject.replace(/^체리 /, '')}`, text: input.text },
        { idempotencyKey: input.key },
    );
    if (error || !data) throw new Error('CHERRY_EMAIL_FAILED');
    return data.id;
}

export function cherryDeliveryDeps(env: Record<string, string | undefined> = process.env): CherryDeliveryDeps {
    return {
        solapi: readSolapiConfig(env), email: readCherryEmailConfig(env), sendSolapi, sendEmail: sendEmailWithResend,
    };
}

async function accountsForReport(reportId: string | null): Promise<string[]> {
    if (!reportId) return [];
    const { data, error } = await supabaseAdmin.from('cherry_mutual_events').select('username').eq('report_id', reportId)
        .order('position').limit(3);
    assertNoDatabaseError('notification_accounts', error);
    return (data ?? []).map(row => row.username as string);
}

/** The landing the member last came through, recorded on the start screen; null before it was recorded. */
async function memberPage(userId: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin.from('cherry_members').select('page_variant').eq('user_id', userId).maybeSingle();
    assertNoDatabaseError('notification_member_page', error);
    return (data as { page_variant?: string | null } | null)?.page_variant ?? null;
}

async function mutualCounts(subscriptionId: string): Promise<{ public: number; private: number }> {
    const mutual = () => supabaseAdmin.from('cherry_relations').select('instagram_id', { count: 'exact', head: true })
        .eq('subscription_id', subscriptionId).eq('is_follower', true).eq('is_following', true);
    const [all, hidden] = await Promise.all([mutual(), mutual().eq('is_private', true)]);
    assertNoDatabaseError('notification_counts', all.error ?? hidden.error);
    return { public: (all.count ?? 0) - (hidden.count ?? 0), private: hidden.count ?? 0 };
}

/** Everything a claimed notice needs. Injected so the send path can run against a test database. */
export interface CherryNotificationStore {
    claim(): Promise<CherryNotificationRow | null>;
    loadSubscription(id: string): Promise<CherrySubscription | null>;
    loadAccounts(reportId: string | null): Promise<string[]>;
    loadMutualCounts(subscriptionId: string): Promise<{ public: number; private: number }>;
    /** Only words the link; a store without it, or a failed read, falls back to the subscription's ad arm. */
    loadMemberPage?(userId: string): Promise<string | null>;
    isSuspended(target: { instagramId: string | null; username: string }): Promise<boolean>;
    settle(row: CherryNotificationRow, patch: Record<string, unknown>): Promise<void>;
}

export const cherryNotificationStore: CherryNotificationStore = {
    claim: async () => (await cherryRpc<CherryNotificationRow[]>('cherry_claim_notifications', { p_limit: 1, p_lease_seconds: 120 }))[0] ?? null,
    loadSubscription: loadCherrySubscription,
    loadAccounts: accountsForReport,
    loadMutualCounts: mutualCounts,
    loadMemberPage: memberPage,
    isSuspended: isCherryTargetSuspended,
    settle: async (row, patch) => {
        const { error } = await supabaseAdmin.from('cherry_notifications')
            .update({ ...patch, lease_token: null, lease_expires_at: null })
            .eq('id', row.id).eq('status', 'sending').eq('lease_token', row.lease_token);
        assertNoDatabaseError('notification_settle', error);
    },
};

export type CherryNotificationOutcome = 'sent' | 'blocked' | 'canceled' | 'retry' | 'failed' | 'unconfirmed';

export type CherryComposedNotice =
    | { outcome: 'ready'; subscription: CherrySubscription; message: CherryMessage }
    | { outcome: 'blocked' } | { outcome: 'canceled' };

/**
 * What a notice says right now, read the same way for the provider and for the operator's phone list. A reported
 * account stops it; a subscription without any contact cancels it. Throws when the data cannot be read.
 */
export async function composeCherryNotice(
    row: Pick<CherryNotificationRow, 'subscription_id' | 'kind' | 'report_id' | 'payload'>,
    store: Pick<CherryNotificationStore, 'loadSubscription' | 'loadAccounts' | 'loadMutualCounts' | 'loadMemberPage' | 'isSuspended'>,
): Promise<CherryComposedNotice> {
    const subscription = await store.loadSubscription(row.subscription_id);
    if (subscription && CHERRY_REPORT_BLOCKED_KINDS.includes(row.kind) && await store.isSuspended({
        instagramId: subscription.target_instagram_id, username: subscription.target_username,
    })) return { outcome: 'blocked' };
    const accounts = await store.loadAccounts(row.report_id);
    const counts = subscription && row.kind === 'baseline_ready' ? await store.loadMutualCounts(subscription.id) : undefined;
    if (!subscription || (!subscription.recipient_phone && !subscription.recipient_email)) return { outcome: 'canceled' };
    // The wording of a link must never hold a notice back, so a failed read just keeps the ad arm.
    const page = store.loadMemberPage ? await store.loadMemberPage(subscription.user_id).catch(() => null) : null;
    return {
        outcome: 'ready', subscription,
        message: buildCherryMessage(row.kind, subscription.target_username, row.payload, {
            reportId: row.report_id, accounts, subscriptionId: subscription.id, counts,
            checkedAt: subscription.last_checked_at ?? subscription.baseline_at,
            arm: cherryNoticeArm({ page, variant: subscription.variant }),
        }),
    };
}

/**
 * Sends one notice the worker already claimed. A report can arrive after the claim, so the account is
 * checked again right before the provider call.
 */
export async function deliverClaimedCherryNotification(
    row: CherryNotificationRow, store: CherryNotificationStore, deps: CherryDeliveryDeps,
): Promise<CherryNotificationOutcome> {
    let composed: CherryComposedNotice;
    try {
        composed = await composeCherryNotice(row, store);
        if (composed.outcome === 'blocked') {
            await store.settle(row, { status: 'blocked', error_code: 'target_reported' });
            return 'blocked';
        }
    } catch {
        // Nothing was sent yet, so it is safe to try again.
        await store.settle(row, { status: 'queued', send_after: new Date(Date.now() + 5 * 60_000).toISOString() });
        return 'retry';
    }
    if (composed.outcome === 'canceled') {
        await store.settle(row, { status: 'canceled', error_code: 'recipient_removed' });
        return 'canceled';
    }
    const { subscription, message } = composed;
    const result = await deliverCherryMessage({
        id: row.id, kind: row.kind, phone: subscription.recipient_phone, email: subscription.recipient_email, message,
    }, deps);
    await store.settle(row, result.status === 'sent'
        ? { status: 'sent', channel: result.channel, provider_message_id: result.messageId, sent_at: new Date().toISOString(), error_code: null }
        : result.status === 'unconfirmed'
            ? { status: 'unconfirmed', channel: result.channel, error_code: result.code }
            : { status: 'failed', error_code: result.code });
    return result.status;
}

/** The longest one notice can take: a send bounded by its timeout, with room to record the outcome. */
const NOTICE_WORST_CASE_MS = 20_000;

export async function processCherryNotifications(
    limit: number, deadlineAtMs = Number.POSITIVE_INFINITY, deps = cherryDeliveryDeps(),
    store: CherryNotificationStore = cherryNotificationStore,
): Promise<number> {
    if (!deps.solapi && !deps.email) return 0;
    // One at a time: a claimed row that was never sent must not look like an unknown delivery.
    for (let sent = 0; sent < limit; sent += 1) {
        // A notice cut off by the tick's end is left unconfirmed, so none starts without room to finish.
        if (Date.now() + NOTICE_WORST_CASE_MS > deadlineAtMs) return sent;
        const row = await store.claim();
        if (!row) return sent;
        await deliverClaimedCherryNotification(row, store, deps);
    }
    return limit;
}
