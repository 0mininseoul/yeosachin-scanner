import { Resend } from 'resend';
import { CANONICAL_APP_ORIGIN } from '@/lib/constants/app-url';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { assertNoDatabaseError, cherryRpc } from './rpc';
import {
    fetchSolapiDelivery, readSolapiConfig, sendSolapi, SolapiRejectedError, SolapiUnknownError, type SolapiConfig,
} from './solapi';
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
 * The Alimtalk templates as registered in Solapi, character for character: Kakao delivers a notice only when its text
 * is its template with the variables filled in, so every notice is written from here. Each template has one web-link
 * button (CHERRY_ALIMTALK_BUTTONS) to CHERRY_ALIMTALK_BUTTON_URL. docs/operations/cherry-alimtalk-templates.ko.md lists
 * the same texts for registration, and a test keeps the two equal.
 */
export const CHERRY_ALIMTALK_TEMPLATE_TEXT = {
    welcome: '[체리] 체리 구독이 시작됐어요. #{target}의 새 맞팔이 생기면 바로 알려드려요.',
    baseline_ready: '[체리] 신청하신 #{target}님의 맞팔 계정 리포트 (#{date})\n\n현재 맞팔 #{count}명을 저장했어요.\n공개 #{public}명 · 비공개 #{private}명\n내일부터 매일 새 맞팔을 확인해요.\n\n※ 이 메시지는 고객님이 신청하신 맞팔 계정 알림으로, 맞팔 계정 확인 결과가 있을 때 발송돼요.',
    new_mutual: '[체리] 신청하신 맞팔 알림이에요.\n등록하신 #{target} 계정에서 새 맞팔 #{count}명을 확인했어요.\n\n새 맞팔 계정 아이디:\n#{accounts}\n\n※ 이 메시지는 고객님이 신청하신 맞팔 알림으로, 등록하신 계정에 새 맞팔이 확인될 때마다 발송돼요.',
    baseline_delayed: '[체리] 결제하신 체리 구독에서 등록하신 #{target} 계정의 첫 목록을 아직 저장하지 못했어요. 기다리게 해서 죄송해요. 계속 준비하거나 전액 환불을 받을 수 있어요.',
    target_unavailable: '[체리] #{target} 계정이 #{reason} 이용을 중지했어요. 다음 결제는 청구되지 않아요.\n남은 기간 요금 #{refund}원을 환불해 드려요.',
    target_unavailable_norefund: '[체리] #{target} 계정이 #{reason} 이용을 중지했어요. 다음 결제는 청구되지 않아요.',
    refund_done: '[체리] #{refund}원 환불을 마쳤어요. 카드사에 따라 3~4영업일이 걸릴 수 있어요.',
    renewal_due: '[체리] 이용 중인 체리 이용권이 #{date}에 끝나요.',
    subscription_lapsed: '[체리] 이용권이 끝나 #{target} 계정 확인을 멈췄어요.',
    payment_failed: '[체리] 정기 결제가 승인되지 않았어요. 결제 수단을 확인해 주세요.',
    price_change: '[체리] 혜택 기간이 끝나 #{date} 이후 결제부터 월 #{price}원이 적용돼요. 원하지 않으면 그 전에 해지할 수 있어요.',
    // Registered ahead of their sender: for members waiting on a private account or a higher limit.
    private_ready: '[체리] 알림 신청하신 #{target} 계정 소식이에요. 이제 비공개 계정도 새 맞팔 알림을 받을 수 있어요.',
    limit_raised: '[체리] 알림 신청하신 #{target} 계정 소식이에요. 이제 팔로워·팔로잉 합계 #{limit}명까지 등록할 수 있어요.',
} as const;

/**
 * The large title and the small line above it on the 강조표기형 templates (owner, 2026-12-20), as registered. Their bodies
 * are the texts above, unchanged. Only Alimtalk shows these: a text by hand and an e-mail carry the body alone. A
 * title may use variables, the small line may not.
 */
export const CHERRY_ALIMTALK_EMPHASIS: Readonly<Partial<Record<CherryAlimtalkTemplate, { title: string; subtitle: string }>>> = {
    welcome: { title: '구독이 시작됐어요', subtitle: '체리 구독 시작' },
    baseline_ready: { title: '#{name}님의 맞팔 리포트', subtitle: '신청하신 리포트' },
    new_mutual: { title: '새 맞팔 #{count}명', subtitle: '신청하신 맞팔 알림' },
    target_unavailable: { title: '이용을 중지했어요', subtitle: '남은 기간 요금 환불' },
    target_unavailable_norefund: { title: '이용을 중지했어요', subtitle: '체리 이용 안내' },
    refund_done: { title: '환불 완료', subtitle: '체리 환불 안내' },
    payment_failed: { title: '결제가 승인되지 않았어요', subtitle: '체리 정기 결제' },
    price_change: { title: '요금이 곧 변경돼요', subtitle: '요금 변경 안내' },
    private_ready: { title: '비공개 계정 지원 안내 🎉', subtitle: '알림 신청하신 소식' },
    limit_raised: { title: '등록 한도 상향 안내 🎉', subtitle: '알림 신청하신 소식' },
};

/** The keys of CHERRY_ALIMTALK_TEMPLATES (`{"key":"templateId"}`). */
export type CherryAlimtalkTemplate = keyof typeof CHERRY_ALIMTALK_TEMPLATE_TEXT;

type TemplateVariable<Text extends string> = Text extends `${string}#{${infer Name}}${infer Rest}` ? Name | TemplateVariable<Rest> : never;
type CherryAlimtalkValues<Key extends CherryAlimtalkTemplate> = Record<TemplateVariable<(typeof CHERRY_ALIMTALK_TEMPLATE_TEXT)[Key]>, string>;

export const CHERRY_ALIMTALK_BUTTONS: Readonly<Record<CherryAlimtalkTemplate, string>> = {
    welcome: '내 서비스 보기', baseline_ready: '리포트 보기', new_mutual: '새 맞팔 보기', baseline_delayed: '계속·환불 선택하기',
    target_unavailable: '내 서비스 보기', target_unavailable_norefund: '내 서비스 보기', refund_done: '내 서비스 보기',
    renewal_due: '내 서비스 보기', subscription_lapsed: '내 서비스 보기', payment_failed: '내 서비스 보기',
    price_change: '내 서비스 보기', private_ready: '등록하러 가기', limit_raised: '등록하러 가기',
};

/** Every button's mobile and PC address. Kakao refuses a variable that is the whole address, so only the path varies. */
export const CHERRY_ALIMTALK_BUTTON_URL = `${CANONICAL_APP_ORIGIN}/#{path}`;

/** A template's variable names in order, each once: the body's, then any only its title uses. */
export function cherryAlimtalkVariableNames(template: CherryAlimtalkTemplate): string[] {
    const texts = `${CHERRY_ALIMTALK_TEMPLATE_TEXT[template]}${CHERRY_ALIMTALK_EMPHASIS[template]?.title ?? ''}`;
    return [...new Set(Array.from(texts.matchAll(/#\{(\w+)\}/g), match => match[1]))];
}

/** The template with its variables filled in, the way Kakao fills them. */
export function fillCherryAlimtalk(template: string, values: Readonly<Record<string, string>>): string {
    return template.replace(/#\{(\w+)\}/g, (_, name: string) => values[name] ?? '');
}

/** The link after `https://yeosachin.com/`, for the button. Null for any other link: that notice goes only as a text. */
export function cherryAlimtalkPath(link: string | null): string | null {
    const prefix = `${CANONICAL_APP_ORIGIN}/`;
    if (!link?.startsWith(prefix)) return null;
    const path = link.slice(prefix.length);
    return path && !/^[/\\]|\s/.test(path) ? path : null;
}

/**
 * `text` is the notice without its link. Text messages and e-mail carry both in one message (see cherryNoticeText).
 * `alimtalk` is set only when `text` is exactly its template filled with `variables`: the template's own variables
 * plus `path`, the link after the origin for the button. Without it the notice is left to the operator as a text.
 */
export interface CherryMessage {
    subject: string; text: string; link: string | null;
    alimtalk: { template: CherryAlimtalkTemplate; variables: Record<string, string> } | null;
}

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

/**
 * A notice written from its template. It may go as Alimtalk only when every value is filled in, the link is on our
 * site, and the caller has not ruled the shape out.
 */
function templated<Key extends CherryAlimtalkTemplate>(
    subject: string, template: Key, values: CherryAlimtalkValues<Key> & { name?: string }, link: string, shapeMatches = true,
): CherryMessage {
    const filled: Readonly<Record<string, string>> = values;
    const names = cherryAlimtalkVariableNames(template);
    const path = cherryAlimtalkPath(link);
    const eligible = shapeMatches && path !== null && names.every(name => filled[name]?.trim());
    return {
        subject, text: fillCherryAlimtalk(CHERRY_ALIMTALK_TEMPLATE_TEXT[template], filled), link,
        alimtalk: eligible ? { template, variables: { ...Object.fromEntries(names.map(name => [name, filled[name]])), path } } : null,
    };
}

/** The display name in '…님의 맞팔 리포트'. The ID stands in for an empty name or one too long for Kakao's 50-character title. */
function cherryTitleName(fullName: string | null | undefined, id: string): string {
    const name = fullName?.replace(/\s+/g, ' ').trim() ?? '';
    return name && name.length <= 40 ? name : id;
}

/** Writes each notice from CHERRY_ALIMTALK_TEMPLATE_TEXT; numbers and dates read the same in the text and the variables. */
export function buildCherryMessage(
    kind: CherryNotificationKind, target: string, payload: Record<string, unknown>,
    context: {
        reportId: string | null; accounts: string[];
        /** For the mutual report: one page per subscription, its current counts, and the last check. */
        subscriptionId?: string; counts?: { public: number; private: number }; checkedAt?: string | null;
        /** The landing the member came through, so the link's preview talks about the same person. */
        arm?: CherryArm;
        /** The target's Instagram display name, for the report's title. */
        targetName?: string | null;
    },
): CherryMessage {
    const arm = context.arm ?? 'bf';
    const home = cherryArmLink(`${CANONICAL_APP_ORIGIN}/cherry/home`, arm);
    const id = `@${target}`;
    switch (kind) {
        case 'new_mutual': {
            // One fixed shape for every report, so a single Alimtalk template matches it. Accounts judged 'possible'
            // are listed like the rest: no member screen or notice says an account may have been a mutual before
            // (owner, 2026-12-10). With no account to list the text has no list, so it is left to the operator as a text.
            const count = Number(payload.count ?? context.accounts.length);
            const listed = context.accounts.slice(0, 3).map(account => `@${account}`);
            const rest = Math.max(0, count - listed.length);
            const list = rest > 0 ? [...listed, `외 ${won.format(rest)}명`].join('\n') : listed.join('\n');
            const link = cherryArmLink(`${CANONICAL_APP_ORIGIN}/cherry/reports/${context.reportId}`, arm);
            const message = templated('체리 새 맞팔 알림', 'new_mutual', { target: id, count: won.format(count), accounts: list }, link, listed.length > 0);
            // Without an ID to list, the "새 맞팔 계정 아이디:" heading and its "외 N명" line say nothing the count does not.
            if (listed.length === 0) message.text = message.text.replace(`\n\n새 맞팔 계정 아이디:\n${list}`, '');
            return message;
        }
        case 'baseline_ready': {
            const counts = context.counts;
            const total = counts ? counts.public + counts.private : Number(payload.mutuals ?? 0);
            const day = context.checkedAt ? cherryDottedDate(context.checkedAt) : '';
            const link = context.subscriptionId ? cherryArmLink(`${CANONICAL_APP_ORIGIN}/cherry/reports/${context.subscriptionId}`, arm) : home;
            if (counts && day) {
                return templated('체리 맞팔 계정 리포트', 'baseline_ready', {
                    name: cherryTitleName(context.targetName, id), target: id, date: day, count: won.format(total), public: won.format(counts.public), private: won.format(counts.private),
                }, link);
            }
            // Without the date or the public and private split the text is not the template's shape: a text message.
            const split = counts ? `\n공개 ${won.format(counts.public)}명 · 비공개 ${won.format(counts.private)}명` : '';
            return { subject: '체리 맞팔 계정 리포트', link, alimtalk: null,
                text: `[체리] 신청하신 ${id}님의 맞팔 계정 리포트${day ? ` (${day})` : ''}\n\n현재 맞팔 ${won.format(total)}명을 저장했어요.${split}\n내일부터 매일 새 맞팔을 확인해요.\n\n※ 이 메시지는 고객님이 신청하신 맞팔 계정 알림으로, 맞팔 계정 확인 결과가 있을 때 발송돼요.` };
        }
        case 'baseline_delayed':
            return templated('체리 준비 지연 안내', 'baseline_delayed', { target: id }, home);
        case 'welcome':
            return templated('체리 구독 시작', 'welcome', { target: id }, home);
        case 'target_unavailable': {
            const refund = Number(payload.refundKrw ?? 0);
            const reason = UNAVAILABLE_REASONS[String(payload.code)] ?? UNAVAILABLE_REASONS.not_found;
            return refund > 0
                ? templated('체리 이용 중지 안내', 'target_unavailable', { target: id, reason, refund: won.format(refund) }, home)
                : templated('체리 이용 중지 안내', 'target_unavailable_norefund', { target: id, reason }, home);
        }
        case 'renewal_due':
            return templated('체리 이용권 만료 예정', 'renewal_due', { date: date(payload.periodEnd) }, home);
        case 'subscription_lapsed':
            return templated('체리 이용권 만료', 'subscription_lapsed', { target: id }, home);
        case 'payment_failed':
            return templated('체리 결제 실패', 'payment_failed', {}, home);
        case 'price_change':
            return templated('체리 요금 안내', 'price_change', {
                date: date(payload.periodEnd), price: won.format(Number(payload.priceKrw ?? 0)),
            }, home);
        case 'refund_done':
            return templated('체리 환불 완료', 'refund_done', { refund: won.format(Number(payload.refundKrw ?? 0)) }, home);
    }
}

export interface CherryDeliveryDeps {
    solapi: SolapiConfig | null;
    email: CherryEmailConfig | null;
    sendSolapi: typeof sendSolapi;
    fetchDelivery?: typeof fetchSolapiDelivery;
    sendEmail(config: CherryEmailConfig, input: { to: string; subject: string; text: string; key: string }): Promise<string>;
}

export type CherryDelivery =
    | { status: 'sent'; channel: 'alimtalk' | 'sms' | 'email'; messageId: string }
    | { status: 'failed'; code: string }
    | { status: 'unconfirmed'; channel: 'alimtalk' | 'sms'; code: string }
    /** For the operator to text by hand from the console. */
    | { status: 'manual'; code: string };

/**
 * A member with a phone gets Alimtalk and nothing else from the worker (owner, 2026-12-10): no text, no 대체발송.
 * A notice with no Alimtalk form (a new-mutual notice without an account to list), or one Kakao refused, goes to the
 * operator's console to be texted by hand. An unknown outcome stops for an operator. Email is only for a member
 * without a phone.
 */
export async function deliverCherryMessage(
    input: { id: string; phone: string | null; email: string | null; message: CherryMessage },
    deps: CherryDeliveryDeps,
): Promise<CherryDelivery> {
    let code = 'no_channel';
    if (input.phone) {
        const { alimtalk } = input.message;
        const templateId = alimtalk && deps.solapi?.channelId ? deps.solapi.templates[alimtalk.template] : undefined;
        if (!deps.solapi || !alimtalk || !templateId) return { status: 'manual', code: alimtalk ? 'alimtalk_unset' : 'text_only' };
        try {
            // An Alimtalk text must match its template; the link goes on the template's button.
            const result = await deps.sendSolapi(deps.solapi, {
                to: input.phone, subject: input.message.subject, text: input.message.text,
                kakao: { templateId, variables: alimtalk.variables },
            });
            return { status: 'sent', channel: 'alimtalk', messageId: result.groupId };
        } catch (error) {
            if (error instanceof SolapiUnknownError) return { status: 'unconfirmed', channel: 'alimtalk', code: 'provider_unknown' };
            return { status: 'manual', code: `kakao_${error instanceof SolapiRejectedError ? error.code : 'error'}`.slice(0, 60) };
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
        solapi: readSolapiConfig(env), email: readCherryEmailConfig(env), sendSolapi, fetchDelivery: fetchSolapiDelivery,
        sendEmail: sendEmailWithResend,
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

export type CherryNotificationOutcome = 'sent' | 'blocked' | 'canceled' | 'retry' | 'failed' | 'unconfirmed' | 'manual';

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
            checkedAt: subscription.last_checked_at ?? subscription.baseline_at, targetName: subscription.target_full_name,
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
        id: row.id, phone: subscription.recipient_phone, email: subscription.recipient_email, message,
    }, deps);
    await store.settle(row, result.status === 'sent'
        // A notice sent again (after a release or a resend) is asked about again.
        // sent_text keeps the words as they went out, for the console; an e-mail carries its link in the body.
        ? { status: 'sent', channel: result.channel, provider_message_id: result.messageId, sent_at: new Date().toISOString(), error_code: null, delivery_checked_at: null,
            sent_text: result.channel === 'email' ? cherryNoticeText(message) : message.text }
        : result.status === 'unconfirmed'
            ? { status: 'unconfirmed', channel: result.channel, error_code: result.code }
            : result.status === 'manual'
                ? { status: 'manual', error_code: result.code }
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

/** Asked about from a minute after the send. Still not settled two hours later, it goes to an operator. */
const RECEIPT_MIN_AGE_MS = 60_000;
const RECEIPT_GIVE_UP_MS = 2 * 3_600_000;
/** One lookup can take two requests of SOLAPI_LOOKUP_TIMEOUT_MS; none starts without room for both. */
const RECEIPT_WORST_CASE_MS = 12_000;

export interface CherryReceiptRow { id: string; provider_message_id: string; sent_at: string }

export interface CherryReceiptStore {
    /** Alimtalk sent at least a minute ago whose outcome is not known yet, oldest first. */
    unchecked(nowMs: number, limit: number): Promise<CherryReceiptRow[]>;
    delivered(row: CherryReceiptRow, at: string): Promise<void>;
    /** Back to the operator as a text: Kakao did not deliver it. */
    undelivered(row: CherryReceiptRow, code: string, at: string): Promise<void>;
    /** To '보내지 못한 알림': still pending or unreadable after two hours, so it may or may not have arrived. */
    unsettled(row: CherryReceiptRow, code: string, at: string): Promise<void>;
}

/**
 * Each write is only for the very send the check read (same Solapi group), so a row the operator handled, or one
 * sent again meanwhile, is left alone.
 */
async function updateUnchecked(row: CherryReceiptRow, patch: Record<string, unknown>, label: string): Promise<void> {
    const { error } = await supabaseAdmin.from('cherry_notifications').update(patch)
        .eq('id', row.id).eq('status', 'sent').eq('channel', 'alimtalk').is('delivery_checked_at', null)
        .eq('provider_message_id', row.provider_message_id);
    assertNoDatabaseError(label, error);
}

export const cherryReceiptStore: CherryReceiptStore = {
    unchecked: async (nowMs, limit) => {
        const { data, error } = await supabaseAdmin.from('cherry_notifications').select('id, provider_message_id, sent_at')
            .eq('status', 'sent').eq('channel', 'alimtalk').is('delivery_checked_at', null)
            .not('provider_message_id', 'is', null)
            .lte('sent_at', new Date(nowMs - RECEIPT_MIN_AGE_MS).toISOString())
            .order('sent_at').limit(limit);
        assertNoDatabaseError('alimtalk_receipts', error);
        return (data ?? []) as CherryReceiptRow[];
    },
    delivered: (row, at) => updateUnchecked(row, { delivery_checked_at: at }, 'alimtalk_delivered'),
    undelivered: (row, code, at) => updateUnchecked(row,
        { status: 'manual', error_code: `kakao_${code}`.slice(0, 60), delivery_checked_at: at }, 'alimtalk_undelivered'),
    unsettled: (row, code, at) => updateUnchecked(row,
        { status: 'unconfirmed', error_code: code.slice(0, 60), delivery_checked_at: at }, 'alimtalk_unsettled'),
};

/**
 * With 대체발송 off, a Kakao failure after Solapi accepted the Alimtalk (not a KakaoTalk user, blocked it) would
 * otherwise vanish: each one found here goes back to the operator's console as a text to send by hand. One still on
 * the way two hours later (2000 is also Solapi holding it for balance), or one Solapi cannot tell about, goes to
 * '보내지 못한 알림' for the operator to check, never silently dropped. A refused lookup (credentials) throws, so the
 * tick shows the step failing.
 */
export async function checkCherryAlimtalkReceipts(
    limit: number, deadlineAtMs = Number.POSITIVE_INFINITY, deps = cherryDeliveryDeps(),
    store: CherryReceiptStore = cherryReceiptStore, nowMs = Date.now(),
): Promise<{ delivered: number; undelivered: number; unsettled: number }> {
    const counts = { delivered: 0, undelivered: 0, unsettled: 0 };
    if (!deps.solapi || !deps.fetchDelivery) return counts;
    for (const row of await store.unchecked(nowMs, limit)) {
        if (Date.now() + RECEIPT_WORST_CASE_MS > deadlineAtMs) break;
        const result = await deps.fetchDelivery(deps.solapi, row.provider_message_id);
        const at = new Date().toISOString();
        if (result?.state === 'delivered') {
            await store.delivered(row, at);
            counts.delivered += 1;
        } else if (result?.state === 'failed') {
            await store.undelivered(row, result.code, at);
            counts.undelivered += 1;
        } else if (nowMs - Date.parse(row.sent_at) > RECEIPT_GIVE_UP_MS) {
            await store.unsettled(row, result ? `kakao_pending_${result.code}` : 'kakao_unknown', at);
            counts.unsettled += 1;
        }
    }
    return counts;
}
