'use client';

import Link from 'next/link';
import { Fragment, useState, type ReactNode } from 'react';
import { NAMCHIN_ADMIN_CONSOLE_PATH } from '@/lib/contracts/admin-console';
import type { CherryAdminAction, CherryLatestCheck, CherryLatestNotice, loadCherryAdminOverview } from '@/lib/services/cherry/admin';
import { CHERRY_NOTICE_NUMBER } from '@/lib/services/cherry/notice-number';
import { CherryListCard, cherryListMatches } from './cherry-list-card';
import { CherryLoginReadRows } from './cherry-login-reads';
import { CHERRY_NOTICE_KINDS, CherryManualNoticeRows } from './cherry-manual-notices';
import { CherrySubscriptionActivityPanel, cherryNoticeDelivery } from './cherry-subscription-activity';
import { CherryReportHistory, CherryReportRows, useCherryTargetReports } from './cherry-target-report-panel';
import { CherryWaitlistCards } from './cherry-waitlists';
import type { ChipTone } from './console-data';
import { Chip, EmptyRow, ErrorNotice } from './console-ui';

export type CherryOverview = Awaited<ReturnType<typeof loadCherryAdminOverview>>;
type Act = (action: CherryAdminAction, confirmText?: string) => Promise<void>;
type Row = Record<string, unknown>;
type Settings = CherryOverview['settings'];

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const DAY = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' });
const WON = new Intl.NumberFormat('ko-KR');
const REFUND_REASONS: Record<string, string> = {
    target_private: '등록 계정 비공개 전환', target_not_found: '등록 계정 확인 불가', target_too_large: '확인 인원 초과',
    target_blocked: '등록 계정 확인 중단', target_reported: '신고 영구 차단', baseline_failed: '첫 목록 24시간 미저장', operator: '고객센터 요청',
};
const REFUND_STATUS: Record<string, string> = {
    pending: '대기', processing: '처리 중', manual_required: '직접 환불 필요', done: '완료', failed: '실패',
};
const END_REASONS: Record<string, string> = {
    operator: '운영자 종료', target_private: '비공개 전환', target_not_found: '확인 불가', target_too_large: '인원 초과',
    target_blocked: '등록 차단', target_reported: '신고 영구 차단', baseline_failed: '첫 목록 실패', payment_lapsed: '갱신 확인 없음',
    account_deleted: '회원 탈퇴',
};
const SUBSCRIPTION_STATUS: Record<string, { label: string; tone: ChipTone }> = {
    preparing: { label: '첫 목록 대기', tone: 'warn' }, active: { label: '이용 중', tone: 'ok' },
    paused: { label: '멈춤', tone: 'warn' }, past_due: { label: '결제 대기', tone: 'warn' },
};
const NOTIFICATION_STATUS: Record<string, string> = { failed: '실패', unconfirmed: '결과 모름', canceled: '보내지 않음' };
const REVIEW_REASONS: Record<string, string> = {
    amount_or_product_mismatch: '결제 금액이나 상품이 주문과 달라요', amount_mismatch: '갱신 금액이 구독 금액과 달라요',
    order_closed: '이미 닫힌 주문에 결제가 왔어요', subscription_ended: '끝난 구독에 결제가 왔어요', already_subscribed: '이미 이용 중인 회원이 또 결제했어요',
};
const PAYMENT_EVENTS: Record<string, string> = {
    cancel_requested: '구매자 취소 요청', unmatched: '주문을 찾지 못한 결제', renewal_before_initial: '첫 결제보다 먼저 온 갱신 결제',
};

function text(value: unknown): string {
    return value === null || value === undefined || value === '' ? '-' : String(value);
}
function ContactPhone({ value }: { value: string | null }) {
    return <span className="ac-tabular" style={{ whiteSpace: 'nowrap' }}>{value ? value.replace(/^\+8210(\d{4})(\d{4})$/, '010-$1-$2') : '-'}</span>;
}
function when(value: unknown): string {
    return typeof value === 'string' ? DATE_TIME.format(new Date(value)) : '-';
}
function gender(value: unknown): string {
    return value === 'female' ? '여성' : value === 'male' ? '남성' : text(value);
}
function day(value: unknown): string {
    return typeof value === 'string' ? DAY.format(new Date(value)) : '-';
}
function count(value: unknown): string {
    return value === null || value === undefined ? '-' : WON.format(Number(value));
}
function usd(value: number): string {
    return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}
function hourLabel(hour: number): string {
    return hour < 12 ? `오전 ${hour === 0 ? 12 : hour}시` : `오후 ${hour === 12 ? 12 : hour - 12}시`;
}

// ---------- 지금 상태 ----------

const SWITCHES = [
    { key: 'sales_enabled', label: '판매', object: '판매를' },
    { key: 'monitoring_enabled', label: '감시', object: '감시를' },
    { key: 'notifications_enabled', label: '알림 발송', object: '알림 발송을' },
] as const;

function switchCopy(key: typeof SWITCHES[number]['key'], settings: Settings, channels: CherryOverview['channels']): { role: ReactNode; other: ReactNode } {
    const lines = `알림톡 ${channels.alimtalk ? '가능' : '없음'} · 문자는 직접 · 이메일 ${channels.email ? '가능' : '없음'}`;
    if (key === 'sales_enabled') {
        return {
            role: '새 결제와 랜딩 아이디 조회를 받아요.',
            other: settings.sales_enabled
                ? <>끄면 시작 화면이 &quot;지금은 신규 등록을 받지 않고 있어요&quot;로 바뀌고 조회도 막혀요. 테스트 결제 허용 <b>{settings.tester_count}명</b>은 예외예요.</>
                : <>지금은 시작 화면이 &quot;지금은 신규 등록을 받지 않고 있어요&quot;예요. 테스트 결제 허용 <b>{settings.tester_count}명</b>만 결제할 수 있어요.</>,
        };
    }
    if (key === 'monitoring_enabled') {
        return {
            role: <>결제한 계정의 첫 목록 저장과 매일 <b>{hourLabel(settings.check_hour_kst)}</b> 맞팔 확인을 돌려요.</>,
            other: settings.monitoring_enabled ? '끄면 이미 결제한 회원의 첫 목록과 매일 확인도 멈춰요. 판매와 같이 켜 두세요.'
                : '지금은 수집이 모두 멈춰 있어요. 판매를 켤 때 같이 켜 주세요.',
        };
    }
    return {
        role: '새 맞팔, 구독 시작, 첫 리포트, 환불·만료 안내까지 회원 알림을 워커가 카카오 알림톡으로 보내요. 문자는 보내지 않아요.',
        other: settings.notifications_enabled ? <>워커가 알림톡으로 보내고 있어요. 알림톡으로 못 보낸 알림만 아래 <b>보낼 문자</b>에 떠요. {lines}</>
            : <>지금은 아래 <b>보낼 문자</b>를 체리 번호({CHERRY_NOTICE_NUMBER}) 폰에서 직접 보내요. {lines}</>,
    };
}

function switchQuestion(key: typeof SWITCHES[number]['key'], object: string, overview: CherryOverview): string {
    const { settings } = overview;
    const on = settings[key];
    const live = overview.subscriptions.filter(row => row.status === 'preparing' || row.status === 'active').length;
    if (key === 'sales_enabled' && !on && !settings.monitoring_enabled) {
        return '감시가 꺼져 있어요. 판매만 켜면 결제한 회원의 첫 목록이 저장되지 않아요. 그래도 판매를 켤까요?';
    }
    if (key === 'monitoring_enabled' && on && (live > 0 || settings.sales_enabled)) {
        return `${live > 0 ? `이용 중인 구독 ${live}건의` : '결제한 회원의'} 첫 목록과 매일 확인이 멈춰요.${settings.sales_enabled ? ' 판매는 켜져 있어요.' : ''} 그래도 감시를 끌까요?`;
    }
    if (key === 'notifications_enabled' && !on && overview.manualNotices.some(notice => notice.reason === null)) {
        // Only queued notices go to the worker; the ones it already left as texts (with a reason) stay here.
        const queued = overview.manualNotices.filter(notice => notice.reason === null).length;
        return `켜면 보낼 문자 중 ${queued}건을 워커가 알림톡으로 보내요(알림톡으로 못 보내는 건 여기 남아요). 손으로 이미 보낸 문자는 먼저 '보냄'을 눌러야 두 번 가지 않아요. 알림 발송을 켤까요?`;
    }
    return `${object} ${on ? '끌까요' : '켤까요'}?`;
}

function Toggle({ on, label, busy, onToggle }: { on: boolean; label: string; busy: boolean; onToggle: () => void }) {
    return <button type="button" role="switch" className="ac-ops-toggle" aria-checked={on} aria-label={label}
        disabled={busy} onClick={onToggle}><span /></button>;
}

function StateStrip({ overview, busy, act }: { overview: CherryOverview; busy: boolean; act: Act }) {
    const { settings, channels } = overview;
    const limit = Number(settings.apify_limit_usd ?? 0);
    const used = Number(settings.apify_usage_usd ?? 0);
    const keep = Number(settings.analyzer_reserve_usd ?? 0);
    const free = Math.max(0, overview.availableUsd);
    const share = (value: number) => `${limit > 0 ? Math.max(0, Math.min(100, value / limit * 100)) : 0}%`;
    const usedShare = Math.min(used, limit);
    // The budget function counts nothing while the last Apify reading is over an hour old.
    const now = Date.parse(overview.loadedAt);
    const stale = !settings.apify_observed_at || now - Date.parse(settings.apify_observed_at) > 60 * 60_000;
    return <>
        <section className="ac-ops-state" aria-label="지금 상태">
            {SWITCHES.map(({ key, label, object }) => {
                const copy = switchCopy(key, settings, channels);
                return <article key={key} className={`ac-ops-switch${settings[key] ? ' is-on' : ''}`}>
                    <header>
                        <h2>{label}<span>{settings[key] ? '켜짐' : '꺼짐'}</span></h2>
                        <Toggle on={settings[key]} label={label} busy={busy}
                            onToggle={() => void act({ action: 'settings', patch: { [key]: !settings[key] } }, switchQuestion(key, object, overview))} />
                    </header>
                    <p className="ac-ops-role">{copy.role}</p>
                    <p className="ac-ops-other">{copy.other}</p>
                </article>;
            })}
            <article className="ac-ops-budget">
                <header><h2>Apify 이번 달</h2><span>{settings.apify_cycle_end_at ? `${day(settings.apify_cycle_end_at)} 초기화` : '초기화일 모름'}</span></header>
                <p className="ac-ops-budget-big"><b>{usd(free)}</b>체리가 더 쓸 수 있어요</p>
                {stale ? <p className="ac-ops-warn">Apify 잔액을 60분 넘게 확인하지 못해 여유를 $0으로 보고 있어요. 새 수집은 다음 확인까지 기다려요.</p> : null}
                <div className="ac-ops-bar" role="img" aria-label={`한도 ${usd(limit)} 중 ${usd(used)} 사용, 판독기 몫 ${usd(keep)}, 체리 여유 ${usd(free)}`}>
                    <i className="ac-ops-bar-used" style={{ width: share(usedShare) }} />
                    <i className="ac-ops-bar-keep" style={{ width: share(Math.min(keep, Math.max(0, limit - usedShare))) }} />
                    <i className="ac-ops-bar-free" style={{ width: share(free) }} />
                </div>
                <ul className="ac-ops-legend">
                    <li><i className="ac-ops-bar-used" />사용 {usd(used)}</li>
                    <li><i className="ac-ops-bar-keep" />판독기 몫 {usd(keep)}</li>
                    <li><i className="ac-ops-bar-free" />체리 여유</li>
                    <li className="ac-ops-legend-end">한도 {usd(limit)} · 예산 대기 {overview.capacityWaiting}명 · 확인 {when(settings.apify_observed_at)}</li>
                </ul>
            </article>
        </section>
        {settings.sales_enabled && !settings.monitoring_enabled
            ? <p className="ac-alert ac-ops-alert" role="alert">판매는 켜져 있는데 감시가 꺼져 있어요. 결제한 회원의 첫 목록이 저장되지 않아요.</p> : null}
        <details className="ac-ops-more">
            <summary><span>고급 설정</span><span className="ac-ops-more-sum">
                AI 요약 {settings.ai_enabled ? '켜짐' : '꺼짐'} · 토스 자동 환불 {settings.auto_refund_enabled ? '켜짐' : '꺼짐'} · 결제 수단 {settings.payment_provider === 'toss' ? '토스 자동결제' : '그로블 정기결제'}
            </span></summary>
            <div className="ac-ops-more-body">
                {([['ai_enabled', 'AI 요약', 'AI 요약을'], ['auto_refund_enabled', '토스 자동 환불', '토스 자동 환불을']] as const).map(([key, label, object]) =>
                    <div key={key} className="ac-ops-more-row">
                        <Toggle on={settings[key]} label={label} busy={busy}
                            onToggle={() => void act({ action: 'settings', patch: { [key]: !settings[key] } }, `${object} ${settings[key] ? '끌까요' : '켤까요'}?`)} />
                        <span>{label}</span>
                    </div>)}
                <button type="button" className="ac-btn ac-btn--sm" disabled={busy || (settings.payment_provider !== 'toss' && !channels.toss)}
                    onClick={() => void act({ action: 'settings', patch: { payment_provider: settings.payment_provider === 'toss' ? 'groble' : 'toss' } }, '결제 수단을 바꿀까요? 새 결제부터 적용됩니다.')}>
                    {settings.payment_provider === 'toss' ? '그로블로 바꾸기' : '토스로 바꾸기'}
                </button>
                {channels.toss ? null : <span className="ac-ops-dim">토스 결제 설정이 없어 토스로 바꿀 수 없어요.</span>}
            </div>
        </details>
    </>;
}

// ---------- 처리할 일 ----------

type Category = 'msg' | 'report' | 'money' | 'collect' | 'member';
const CATEGORIES: readonly { key: Category; label: string }[] = [
    { key: 'msg', label: '문자' }, { key: 'report', label: '신고' }, { key: 'money', label: '돈' }, { key: 'collect', label: '수집' },
    { key: 'member', label: '회원' },
];
interface Group { key: string; category: Category; title: string; help: ReactNode; count: number; rows: ReactNode; known?: boolean }

/** The subscription a check or notice belongs to, from the joined row. */
function account(row: Row): string {
    const name = (row.cherry_subscriptions as { target_username?: string } | null)?.target_username;
    return name ? `@${name}` : '구독 정보 없음';
}
function isLive(row: Row): boolean {
    const status = (row.cherry_subscriptions as { status?: string } | null)?.status;
    return status === 'preparing' || status === 'active';
}

function isOpenRefund(refund: Row): boolean {
    const provider = (refund.cherry_payments as { provider?: string } | null)?.provider;
    return refund.status === 'manual_required' || ((refund.status === 'pending' || refund.status === 'processing') && provider === 'toss');
}

function Inbox({ overview, reports, busy, act, reload }: {
    overview: CherryOverview; reports: ReturnType<typeof useCherryTargetReports>; busy: boolean; act: Act; reload: () => void;
}) {
    const [filter, setFilter] = useState<Category | 'all'>('all');
    const now = Date.parse(overview.loadedAt);
    const refunds = overview.refunds.filter(isOpenRefund);
    // Notices the operator chose not to send are kept under 도구 for a resend, not counted as work.
    const problems = overview.notificationProblems.filter(item => item.status !== 'canceled');
    const reportsKnown = reports.reports !== null;
    const groups: Group[] = [
        {
            key: 'notices', category: 'msg', title: '보낼 문자', count: overview.manualNotices.length,
            help: <>체리 번호({CHERRY_NOTICE_NUMBER}) 폰에서 보내고 &apos;보냄&apos;을 눌러요. 보내는 회선이 업무용인지 확인하세요.</>,
            rows: <CherryManualNoticeRows notices={overview.manualNotices} busy={busy} act={act} />,
        },
        {
            key: 'notification-problems', category: 'msg', title: '보내지 못한 알림', count: problems.length,
            help: '최근 7일. 결과를 모르는 알림은 이미 도착했을 수 있어 자동으로 다시 보내지 않아요.',
            rows: problems.map(item => <li key={String(item.id)} className="ac-ops-row">
                <div className="ac-ops-meta"><b>{account(item)}</b><span>{CHERRY_NOTICE_KINDS[String(item.kind)] ?? text(item.kind)} · {when(item.created_at)}</span></div>
                <p className="ac-ops-line">{NOTIFICATION_STATUS[String(item.status)] ?? text(item.status)} <span className="ac-ops-dim">{text(item.channel)} · {text(item.error_code)}</span></p>
                <div className="ac-ops-acts"><button type="button" className="ac-btn" disabled={busy}
                    onClick={() => void act({ action: 'resend', notificationId: String(item.id) }, '다시 보낼까요?')}>다시 보내기</button></div>
            </li>),
        },
        {
            key: 'reports', category: 'report', title: '대상자 신고', count: reports.open.length, known: reportsKnown,
            help: '접수 즉시 그 계정의 수집·알림·리포트는 멈춰 있어요.',
            rows: <CherryReportRows state={reports} />,
        },
        {
            key: 'refunds', category: 'money', title: '환불', count: refunds.length,
            help: '그로블은 판매자 환불 API가 없어 그로블 대시보드에서 환불하고 정기결제도 해지해요. 토스가 거절한 환불은 토스 대시보드에서 직접 환불해요. 마치면 완료로 표시해요.',
            rows: refunds.map(refund => {
                const payment = refund.cherry_payments as { provider?: string; amount_krw?: number } | null;
                const subscription = refund.cherry_subscriptions as { target_username?: string; groble_cycle_months?: number | null } | null;
                const amount = `${WON.format(Number(refund.amount_krw))}원`;
                const groble = payment?.provider === 'groble';
                // A Toss request is repeated only after 15 minutes without an answer.
                const waiting = refund.status === 'processing' && typeof refund.updated_at === 'string'
                    && now - Date.parse(refund.updated_at) < 15 * 60_000;
                return <li key={String(refund.id)} className="ac-ops-row">
                    <div className="ac-ops-meta"><b>@{text(subscription?.target_username)}</b>
                        <span className="ac-ops-member">{refund.member_name ?? '이름 없음'}</span>
                        <span>{groble ? `그로블${subscription?.groble_cycle_months ? ` ${subscription.groble_cycle_months}개월 정기` : ''}` : text(payment?.provider)} · {REFUND_REASONS[String(refund.reason)] ?? text(refund.reason)} · {when(refund.requested_at)}</span></div>
                    <p className="ac-ops-line"><b className="ac-tabular">{amount}</b> 환불{payment?.amount_krw && Number(payment.amount_krw) !== Number(refund.amount_krw)
                        ? <span className="ac-ops-dim"> (결제 {WON.format(Number(payment.amount_krw))}원 중 남은 기간)</span> : null}
                        <span className="ac-ops-dim"> · {REFUND_STATUS[String(refund.status)] ?? text(refund.status)}{refund.failure_code ? ` (${String(refund.failure_code)})` : ''}</span></p>
                    <div className="ac-ops-acts">{refund.status === 'manual_required'
                        ? <button type="button" className="ac-btn" disabled={busy} onClick={() => void act({ action: 'refund_done', refundId: String(refund.id) },
                            groble ? `그로블에서 ${amount}을 환불하고 정기결제도 해지했나요?` : '결제사에서 환불을 마쳤나요?')}>환불 완료</button>
                        : waiting ? <span className="ac-ops-dim">토스 응답 기다리는 중</span>
                        : <button type="button" className="ac-btn" disabled={busy}
                            onClick={() => void act({ action: 'refund_approve', refundId: String(refund.id) }, `토스에서 ${amount}을 환불할까요? 되돌릴 수 없습니다.`)}>
                            {refund.status === 'processing' ? '토스에 다시 요청' : '토스로 환불'}</button>}</div>
                </li>;
            }),
        },
        {
            key: 'groble-cancel', category: 'money', title: '그로블 정기결제 해지', count: overview.grobleCancelNeeded.length,
            help: '체리에서는 끝났지만 그로블의 해지·종료 알림을 받지 못했어요. 그로블에서 해지하면 알림이 와서 빠져요.',
            rows: overview.grobleCancelNeeded.map(row => <li key={String(row.id)} className="ac-ops-row">
                <div className="ac-ops-meta"><b>@{text(row.target_username)}</b><span className="ac-ops-member">{row.member_name ?? '이름 없음'}</span>{row.withdrawn ? <Chip tone="none">탈퇴</Chip> : null}
                    <span>그로블 {text(row.groble_cycle_months)}개월 정기 · {text(row.member_email ?? row.recipient_email)}{row.withdrawn ? <> · <ContactPhone value={row.member_phone} /></> : null}</span></div>
                <p className="ac-ops-line">정기결제 해지 필요 <span className="ac-ops-dim">(체리에서는 {when(row.ended_at)} 종료 · {END_REASONS[String(row.status_reason)] ?? text(row.status_reason)})</span></p>
                <div className="ac-ops-acts"><button type="button" className="ac-btn" disabled={busy}
                    onClick={() => void act({ action: 'groble_cancel_done', subscriptionId: String(row.id) },
                        row.withdrawn ? '그로블에서 이 정기결제를 해지했나요? 탈퇴한 회원이라, 남은 환불이 없으면 이름·이메일·전화번호도 함께 삭제해요.' : '그로블에서 이 정기결제를 해지했나요?')}>해지 완료</button></div>
            </li>),
        },
        {
            key: 'payment-reviews', category: 'money', title: '확인이 필요한 결제', count: overview.reviews.length + overview.events.length,
            help: '확인 대기 결제와 최근 7일의 결제 이벤트예요. 결제사 대시보드에서 금액과 주문을 확인해요. 여기서 누를 버튼은 없어요.',
            rows: [...overview.reviews.map(payment => <li key={String(payment.id)} className="ac-ops-row">
                <div className="ac-ops-meta"><b>{text(payment.provider)} {WON.format(Number(payment.amount_krw))}원</b><span>{when(payment.updated_at)} · {text(payment.provider_payment_id)}</span></div>
                <p className="ac-ops-line">{payment.status === 'processing' ? '승인 확인 중' : REVIEW_REASONS[String(payment.review_reason)] ?? text(payment.review_reason)}
                    <span className="ac-ops-dim"> · 주문 금액이에요. 실제 결제 금액은 아래 결제 이벤트에서 봐요.</span></p>
            </li>), ...overview.events.map(event => <li key={String(event.event_id)} className="ac-ops-row">
                <div className="ac-ops-meta"><b>{text(event.provider)} {event.amount_krw === null || event.amount_krw === undefined ? '' : Number(event.amount_krw) === 0 ? '0원(쿠폰 등)' : `${WON.format(Number(event.amount_krw))}원`}</b><span>{when(event.received_at)} · {text(event.provider_payment_id)}</span></div>
                <p className="ac-ops-line">{PAYMENT_EVENTS[String(event.disposition)] ?? '결제 내용 불일치'}</p>
            </li>)],
        },
        {
            key: 'login-reads', category: 'collect', title: '로그인 수집 필요', count: overview.loginReads.length,
            help: '로그인하지 않은 수집기 모두에서 목록이 잘려 온 구독이에요. \'로그인 읽기 저장\'으로 인스타그램에 로그인한 브라우저에서 읽어 저장해요. 다음 확인이 성공하면 빠져요.',
            rows: <CherryLoginReadRows reads={overview.loginReads} busy={busy} act={act} reload={reload} />,
        },
        {
            key: 'failed-checks', category: 'collect', title: '실패한 수집', count: overview.failedChecks.length,
            help: '최근 24시간 안에 실패했거나 3번 이상 시도하고도 다시 기다리는 수집이에요.',
            rows: overview.failedChecks.map(check => <li key={String(check.id)} className="ac-ops-row">
                <div className="ac-ops-meta"><b>{account(check)}</b><span>{check.kind === 'baseline' ? '첫 목록' : '매일 확인'} · {when(check.created_at)} · {text(check.attempts)}번 시도</span></div>
                <p className="ac-ops-line"><code>{text(check.error_code)}</code> <span className="ac-ops-dim">{check.status === 'failed' ? '실패' : '다시 시도 중'}</span></p>
                <div className="ac-ops-acts">{isLive(check) ? <button type="button" className="ac-btn" disabled={busy}
                    onClick={() => void act({ action: 'recheck', subscriptionId: String(check.subscription_id) }, '지금 다시 확인할까요? 수집 비용이 듭니다.')}>다시 확인</button>
                    : <span className="ac-ops-dim">구독이 끝나 다시 확인할 수 없어요</span>}</div>
            </li>),
        },
        {
            key: 'withdrawn-contacts', category: 'member', title: '탈퇴한 회원 연락처', count: overview.withdrawnContacts.length,
            help: '이용 중이거나 환불이 남은 채 탈퇴해서 지우지 않은 이름·이메일·전화번호예요. 그로블에서 해지할 정기결제는 없어요. 남은 일이 없으면 삭제해요.',
            rows: overview.withdrawnContacts.map(row => <li key={row.accountId} className="ac-ops-row">
                <div className="ac-ops-meta"><b>{row.name ?? '이름 없음'}</b><span>{text(row.email)} · <ContactPhone value={row.phone} /></span></div>
                <p className="ac-ops-line">연락처 보관 중 <span className="ac-ops-dim">({when(row.withdrawnAt)} 탈퇴)</span></p>
                <div className="ac-ops-acts"><button type="button" className="ac-btn" disabled={busy}
                    onClick={() => void act({ action: 'withdrawn_contact_delete', accountId: row.accountId }, '이 회원의 이름·이메일·전화번호를 삭제할까요? 되돌릴 수 없습니다.')}>연락처 삭제</button></div>
            </li>),
        },
    ];
    const counts = Object.fromEntries(CATEGORIES.map(({ key }) => [key, groups.filter(group => group.category === key).reduce((sum, group) => sum + group.count, 0)])) as Record<Category, number>;
    const total = groups.reduce((sum, group) => sum + group.count, 0);
    const active = filter !== 'all' && counts[filter] > 0 ? filter : 'all';
    const shown = groups.filter(group => group.count > 0 && (active === 'all' || group.category === active));
    // A list still loading or failed is neither work nor "none".
    const quiet = groups.filter(group => group.count === 0 && group.known !== false).map(group => group.title);
    const unknown = groups.filter(group => group.known === false).map(group => group.title);
    return <section className="ac-card ac-ops-inbox" aria-labelledby="ac-ops-inbox-title">
        <div className="ac-card-h">
            <div><h2 id="ac-ops-inbox-title">처리할 일<span className={`ac-ops-count${total === 0 ? ' is-zero' : ''}`}>{total}</span></h2><p>생기면 여기에 쌓이고, 처리하면 사라져요.</p></div>
            {total > 0 ? <div className="ac-ops-filter" role="group" aria-label="처리할 일 종류">
                <button type="button" aria-pressed={active === 'all'} onClick={() => setFilter('all')}>전체 {total}</button>
                {CATEGORIES.filter(({ key }) => counts[key] > 0).map(({ key, label }) =>
                    <button key={key} type="button" aria-pressed={active === key} onClick={() => setFilter(key)}>{label} {counts[key]}</button>)}
            </div> : null}
        </div>
        {reports.message ? <p className="ac-alert" role="status">{reports.message}</p> : null}
        <ErrorNotice message={reports.failed ? '신고 목록을 불러오지 못했습니다.' : null} onRetry={() => void reports.load()} />
        {shown.map(group => <div key={group.key} className={`ac-ops-group ac-ops-g-${group.category}`}>
            <h3>{group.title}<span>{group.count}</span><small>{group.help}</small></h3>
            <ul>{group.rows}</ul>
        </div>)}
        {unknown.length > 0 && !reports.failed ? <p className="ac-ops-clear ac-ops-pending">{unknown.join(', ')} 확인 중…</p> : null}
        {quiet.length > 0 ? <p className={`ac-ops-clear${total === 0 && unknown.length === 0 ? ' is-all' : ''}`}>
            {total === 0 && unknown.length === 0 ? '처리할 일이 없어요.' : `지금 없는 일: ${quiet.join(', ')}`}</p> : null}
    </section>;
}

// ---------- 이용 중인 구독 ----------

/** The newest collection of the last day in a few words; older than that, only the last check time is known. */
function LatestCheck({ check, lastCheckedAt }: { check: CherryLatestCheck | null; lastCheckedAt: unknown }) {
    if (!check) return <span className="ac-ops-dim">{typeof lastCheckedAt === 'string' ? `${when(lastCheckedAt)} 확인` : '아직 없음'}</span>;
    const tone: ChipTone = check.status === 'succeeded' ? 'ok' : check.status === 'failed' ? 'block' : check.status === 'running' ? 'info' : 'warn';
    const label = check.status === 'succeeded' ? '성공' : check.status === 'failed' ? '실패' : check.status === 'running' ? '수집 중' : '대기';
    return <><Chip tone={tone}>{label}</Chip><span className="ac-sub">{when(check.at)} · {check.kind === 'baseline' ? '첫 목록'
        : check.status !== 'succeeded' ? text(check.errorCode ?? '매일 확인') : check.read.length > 0 ? `목록 읽음 · 새 맞팔 ${check.newCount ?? 0}명`
            : check.paced.length > 0 ? '수 변화 · 월 한도로 목록 미룸' : check.moved.length > 0 ? '수 변화 · 맞팔 신호 없어 목록 안 읽음' : '수 그대로'}</span></>;
}

function LatestNotice({ notice }: { notice: CherryLatestNotice | null }) {
    if (!notice) return <span className="ac-ops-dim">최근 7일 없음</span>;
    const delivery = cherryNoticeDelivery({ status: notice.status, channel: notice.channel as 'alimtalk' | 'sms' | 'email' | null,
        deliveryCheckedAt: notice.delivered ? notice.at : null, errorCode: null });
    return <><Chip tone={delivery.tone}>{delivery.label}</Chip><span className="ac-sub">{when(notice.at)} · {CHERRY_NOTICE_KINDS[notice.kind] ?? notice.kind}</span></>;
}

function LiveSubscriptions({ overview, busy, act }: { overview: CherryOverview; busy: boolean; act: Act }) {
    const [open, setOpen] = useState<string | null>(null);
    const [query, setQuery] = useState('');
    // A late first list is on the operator (the Discord alert points here), so it comes first.
    const all = [...overview.subscriptions].sort((a, b) => Number(b.baseline_late) - Number(a.baseline_late));
    const rows = all.filter(row => cherryListMatches(query, [row.member_name, row.recipient_email, row.target_username]));
    return <CherryListCard id="ac-ops-subs-title" title="이용 중인 구독" count={String(all.length)} shown={rows.length} query={query} onQuery={setQuery}
        description={<>&apos;기록&apos;을 누르면 그 계정의 자동 수집, 새 맞팔 리포트, 보낸 알림톡 문구를 날짜순으로 봐요. 끝난 구독과 회차별 결제는 <Link className="ac-link" href={`${NAMCHIN_ADMIN_CONSOLE_PATH}&view=subscriptions`}>구독 기록</Link>에서 봐요.</>}>
        <div className="ac-table-box"><table className="ac-table ac-ops-subs" aria-label="이용 중인 구독">
            <thead><tr>{['회원', '계정', '상태', '최근 수집', '최근 알림', '요금', '이용 종료', '이번 주기 원가', '처리'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
            <tbody>{all.length === 0 ? <EmptyRow colSpan={9}>이용 중인 구독이 없어요.</EmptyRow>
                : rows.length === 0 ? <EmptyRow colSpan={9}>&apos;{query.trim()}&apos;에 맞는 구독이 없어요.</EmptyRow> : rows.map(row => {
                const id = String(row.id);
                const expanded = open === id;
                const panelId = `cherry-activity-${id}`;
                const status = row.baseline_late ? { label: '첫 목록 지연', tone: 'block' as const }
                    : SUBSCRIPTION_STATUS[String(row.status)] ?? { label: text(row.status), tone: 'none' as const };
                return <Fragment key={id}><tr className={expanded ? 'is-open' : undefined}>
                    <td><b>{row.member_name ?? '-'}</b></td>
                    <td><b>@{text(row.target_username)}</b><span className="ac-sub">{count(row.followers_count)} / {count(row.following_count)} · {text(row.recipient_email)}</span></td>
                    <td><Chip tone={status.tone}>{status.label}</Chip>
                        {row.cancel_at_period_end && row.payment_provider !== 'grant' ? <span className="ac-ops-dim"> 해지 예약</span> : null}
                        {Number(row.failure_streak) > 0 ? <span className="ac-ops-dim"> 실패 {String(row.failure_streak)}</span> : null}
                        {row.status_reason ? <span className="ac-sub">{text(row.status_reason)}</span> : null}</td>
                    <td><LatestCheck check={row.last_check} lastCheckedAt={row.last_checked_at} />
                        {typeof row.next_check_at === 'string' && row.status === 'active' ? <span className="ac-sub">다음 {when(row.next_check_at)}</span> : null}</td>
                    <td><LatestNotice notice={row.last_notice} /></td>
                    <td className="ac-tabular">{row.payment_provider === 'grant' ? '무료' : `${WON.format(Number(row.price_krw))}원`}</td>
                    <td className="ac-tabular">{day(row.current_period_end)}</td>
                    <td className="ac-tabular ac-ops-num">{typeof row.period_cost_usd === 'number' ? `$${row.period_cost_usd.toFixed(2)}` : '-'}
                        {Number(row.groble_cycle_months) > 0 ? <span className="ac-sub">{String(row.groble_cycle_months)}개월 주기</span> : null}</td>
                    <td className="ac-ops-row-acts">
                        <button type="button" className="ac-btn ac-btn--sm" aria-expanded={expanded} aria-controls={expanded ? panelId : undefined}
                            onClick={() => setOpen(expanded ? null : id)}>{expanded ? '기록 접기' : '기록'}</button>
                        {row.status === 'preparing' || row.status === 'active' ? <>
                            <button type="button" className="ac-link" disabled={busy} onClick={() => void act({ action: 'recheck', subscriptionId: id }, '지금 다시 확인할까요? 수집 비용이 듭니다.')}>다시 확인</button>
                            <button type="button" className="ac-link ac-ops-quiet" disabled={busy} onClick={() => void act({ action: 'end', subscriptionId: id }, '이용을 끝내고 남은 기간 환불을 만들까요?')}>종료</button>
                        </> : null}</td>
                </tr>
                {expanded ? <tr id={panelId} className="ac-cact-tr"><td colSpan={9}>
                    <CherrySubscriptionActivityPanel subscriptionId={id} reloadKey={overview.loadedAt} />
                </td></tr> : null}</Fragment>;
            })}</tbody>
        </table></div>
    </CherryListCard>;
}

// ---------- 도구 ----------

function Tool({ title, hint, summary, children }: { title: string; hint: string; summary?: string; children: ReactNode }) {
    return <details className="ac-ops-tool">
        <summary><span><b>{title}</b><small>{hint}</small></span><em>{summary}</em></summary>
        <div className="ac-ops-tool-body">{children}</div>
    </details>;
}

type OfferWindow = 'live' | 'soon' | 'ended' | 'off';
const OFFER_WINDOWS: readonly (readonly [OfferWindow, string])[] = [['live', '판매 중'], ['soon', '예정'], ['ended', '기간 끝'], ['off', '꺼짐']];

/** What a member sees now: the on/off switch first, then the sale window. */
function offerWindow(offer: Row, now: number): OfferWindow {
    if (!offer.active) return 'off';
    if (typeof offer.ends_at === 'string' && Date.parse(offer.ends_at) <= now) return 'ended';
    return typeof offer.starts_at === 'string' && Date.parse(offer.starts_at) > now ? 'soon' : 'live';
}

function Tools({ overview, reports, busy, act }: {
    overview: CherryOverview; reports: ReturnType<typeof useCherryTargetReports>; busy: boolean; act: Act;
}) {
    const [email, setEmail] = useState('');
    const [username, setUsername] = useState('');
    const [block, setBlock] = useState('');
    const [reservationPhone, setReservationPhone] = useState('');
    const now = Date.parse(overview.loadedAt);
    const windows = overview.offers.map(offer => offerWindow(offer, now));
    const skipped = overview.notificationProblems.filter(item => item.status === 'canceled');
    const offerSummary = OFFER_WINDOWS
        .map(([key, label]) => [label, windows.filter(value => value === key).length] as const)
        .filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`).join(' · ');
    return <section className="ac-ops-tools" aria-labelledby="ac-ops-tools-title">
        <h2 id="ac-ops-tools-title">도구</h2>
        <Tool title="무료 이용권 · 테스트 결제" hint="결제 없이 1개월 시작, 판매가 꺼진 동안 결제 시험" summary={`허용 ${overview.settings.tester_count}명`}>
            <form className="ac-tools-bar" onSubmit={event => { event.preventDefault(); void act({ action: 'grant', email, username }); }}>
                <input type="email" required value={email} placeholder="회원 이메일" aria-label="회원 이메일" onChange={event => setEmail(event.target.value)} autoComplete="off" />
                <input value={username} placeholder="인스타그램 아이디" aria-label="인스타그램 아이디" onChange={event => setUsername(event.target.value)} autoComplete="off" />
                <button type="submit" className="ac-btn" disabled={busy || !username}>무료로 시작</button>
                <button type="button" className="ac-btn" disabled={busy || !email} onClick={() => void act({ action: 'tester', email, enabled: true })}>테스트 결제 허용</button>
                <button type="button" className="ac-link" disabled={busy || !email} onClick={() => void act({ action: 'tester', email, enabled: false })}>허용 해제</button>
            </form>
        </Tool>
        <Tool title="등록 막기" hint="삭제·중단 요청을 받은 계정. 이용 중이면 다음 확인 때 종료하고 환불을 만들어요" summary={`막은 계정 ${overview.blocks.length}`}>
            <form className="ac-tools-bar" onSubmit={event => { event.preventDefault(); void act({ action: 'block', username: block, note: '' }, `@${block} 등록을 막을까요?`); setBlock(''); }}>
                <input required value={block} placeholder="인스타그램 아이디" aria-label="막을 인스타그램 아이디" onChange={event => setBlock(event.target.value)} autoComplete="off" />
                <button type="submit" className="ac-btn" disabled={busy}>등록 막기</button>
            </form>
            <div className="ac-table-box"><table className="ac-table" aria-label="등록을 막은 계정">
                <thead><tr>{['아이디', '추가', '처리'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
                <tbody>{overview.blocks.length === 0 ? <EmptyRow colSpan={3}>막은 계정이 없습니다.</EmptyRow> : overview.blocks.map(item => <tr key={String(item.id)}>
                    <td>@{text(item.username)}</td><td>{when(item.created_at)}</td>
                    <td><button type="button" className="ac-link" disabled={busy} onClick={() => void act({ action: 'unblock', blockId: String(item.id) }, '차단을 풀까요?')}>풀기</button></td>
                </tr>)}</tbody>
            </table></div>
        </Tool>
        <Tool title="사전예약 연결 풀기" hint="다른 회원이 예약 번호를 먼저 연결했다는 문의가 올 때, 본인 확인 뒤 사용">
            <form className="ac-tools-bar" onSubmit={event => { event.preventDefault(); void act({ action: 'reservation_release', phone: reservationPhone }, '이 번호의 사전예약 연결을 풀까요?'); setReservationPhone(''); }}>
                <input type="tel" required value={reservationPhone} placeholder="예약한 휴대폰 번호" aria-label="예약한 휴대폰 번호" onChange={event => setReservationPhone(event.target.value)} autoComplete="off" />
                <button type="submit" className="ac-btn" disabled={busy}>연결 풀기</button>
            </form>
            <p className="ac-ops-tool-note">이미 결제에 쓰인 예약은 풀리지 않아요.</p>
        </Tool>
        <Tool title="요금과 혜택" hint="금액·판매 기간·그로블 결제 주소. 정가는 할인 기준이에요" summary={offerSummary}>
            <div className="ac-table-box"><table className="ac-table" aria-label="요금과 혜택">
                <thead><tr>{['코드', '이름', '금액', '주기', '대상', '판매 기간', '가격 유지', '결제창', '그로블 상품', '상태'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
                <tbody>{overview.offers.length === 0 ? <EmptyRow colSpan={10}>요금이 없습니다.</EmptyRow> : overview.offers.map((offer, index) => <tr key={String(offer.code)}>
                    <td><b>{text(offer.code)}</b></td><td>{text(offer.name)}</td><td className="ac-tabular">{WON.format(Number(offer.price_krw))}원</td>
                    <td>{text(offer.billing_months)}개월</td><td>{offer.audience === 'reservation' ? '사전 예약자' : '모두'}</td>
                    <td className="ac-tabular">{offer.starts_at ? when(offer.starts_at) : '처음부터'} ~ {offer.ends_at ? when(offer.ends_at) : '계속'}</td>
                    <td>{offer.lock_months ? `${String(offer.lock_months)}개월` : '-'}</td><td>{text(offer.groble_payment_address)}</td>
                    <td><button type="button" className="ac-link" disabled={busy} onClick={() => {
                        const product = window.prompt('그로블 상품 ID', text(offer.groble_product_id).replace('-', ''));
                        const address = product ? window.prompt('그로블 결제 주소(groble.im/payment/ 뒤)', text(offer.groble_payment_address).replace(/^-$/, '')) : null;
                        if (product && address) void act({ action: 'offer', code: String(offer.code), patch: { groble_product_id: product.trim(), groble_payment_address: address.trim() } });
                    }}>{offer.groble_product_id ? text(offer.groble_product_id) : '등록하기'}</button></td>
                    <td>{OFFER_WINDOWS.find(([key]) => key === windows[index])?.[1]}{' '}
                        <button type="button" className="ac-link" disabled={busy} onClick={() => void act({ action: 'offer', code: String(offer.code), patch: { active: !offer.active } },
                            offer.active ? `${text(offer.name)} 요금을 끌까요? 판매 기간과 상관없이 회원에게 보이지 않아요.`
                                : `${text(offer.name)} 요금을 켤까요? 판매 기간 안이면 바로 회원에게 보여요.`)}>
                            {offer.active ? '끄기' : '켜기'}</button></td>
                </tr>)}</tbody>
            </table></div>
            <div className="ac-tools-bar"><button type="button" className="ac-btn" disabled={busy} onClick={() => {
                const code = window.prompt('새 혜택 코드(영문 소문자, 숫자, _)');
                const name = code ? window.prompt('화면에 보일 이름') : null;
                const price = name ? Number(window.prompt('월 금액(원)')) : 0;
                const months = price ? Number(window.prompt('가격 유지 개월 수(없으면 0)')) : 0;
                if (code && name && price) void act({ action: 'offer', code, patch: { name, price_krw: price, audience: 'everyone', lock_months: months > 0 ? months : null } });
            }}>혜택 추가</button></div>
            <p className="ac-ops-tool-note">그로블 상품 ID는 그 요금의 첫 결제 웹훅에서 채워져요. 같은 결제 주소를 쓰는 요금은 판매 기간이 겹치지 않아야 해요.</p>
        </Tool>
        <Tool title="신고 기록" hint="처리한 신고까지 모두" summary={reports.reports ? `${reports.reports.length}건` : ''}>
            {reports.reports ? <CherryReportHistory reports={reports.reports} />
                : <p className="ac-ops-tool-note">{reports.failed ? '신고 목록을 불러오지 못했습니다. 위의 다시 시도를 눌러 주세요.' : '불러오는 중…'}</p>}
        </Tool>
        <Tool title="건너뛴 문자" hint="'보내지 않음'으로 넘긴 최근 7일 알림. 필요하면 다시 보내요" summary={`${skipped.length}건`}>
            <div className="ac-table-box"><table className="ac-table" aria-label="건너뛴 문자">
                <thead><tr>{['대상', '종류', '만든 때', '처리'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
                <tbody>{skipped.length === 0 ? <EmptyRow colSpan={4}>건너뛴 문자가 없습니다.</EmptyRow> : skipped.map(item => <tr key={String(item.id)}>
                    <td>{account(item)}</td><td>{CHERRY_NOTICE_KINDS[String(item.kind)] ?? text(item.kind)}</td><td>{when(item.created_at)}</td>
                    <td><button type="button" className="ac-link" disabled={busy}
                        onClick={() => void act({ action: 'resend', notificationId: String(item.id) }, '다시 보낼까요?')}>다시 보내기</button></td>
                </tr>)}</tbody>
            </table></div>
        </Tool>
        <Tool title="환불 기록" hint="최근 50건, 처리한 환불까지" summary={`${overview.refunds.length}건`}>
            <div className="ac-table-box"><table className="ac-table" aria-label="환불 기록">
                <thead><tr>{['요청', '대상', '이름', '출생연도', '성별', '결제사', '금액', '사유', '상태'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
                <tbody>{overview.refunds.length === 0 ? <EmptyRow colSpan={9}>환불 요청이 없습니다.</EmptyRow> : overview.refunds.map(refund => {
                    const payment = refund.cherry_payments as { provider?: string } | null;
                    const subscription = refund.cherry_subscriptions as { target_username?: string } | null;
                    return <tr key={String(refund.id)}>
                        <td>{when(refund.requested_at)}</td><td>@{text(subscription?.target_username)}</td>
                        <td>{text(refund.member_name)}</td><td className="ac-tabular">{text(refund.member_birthyear)}</td><td>{gender(refund.member_gender)}</td>
                        <td>{text(payment?.provider)}</td>
                        <td className="ac-tabular">{WON.format(Number(refund.amount_krw))}원</td><td>{REFUND_REASONS[String(refund.reason)] ?? text(refund.reason)}</td>
                        <td>{REFUND_STATUS[String(refund.status)] ?? text(refund.status)}{refund.failure_code ? ` (${String(refund.failure_code)})` : ''}</td>
                    </tr>;
                })}</tbody>
            </table></div>
        </Tool>
    </section>;
}

/** The 서비스 운영 view: switches and budget, the work waiting, live subscriptions, tools kept folded, and the waitlists. */
export function CherryServiceOps({ overview, busy, act, reload }: {
    overview: CherryOverview; busy: boolean; act: Act; reload: () => void;
}) {
    // Every reload of the overview (refresh button, after an action) reads the reports again too, and a resolved
    // report reloads the overview, since a block ends subscriptions and opens refunds.
    const reports = useCherryTargetReports(overview, reload);
    return <>
        <StateStrip overview={overview} busy={busy} act={act} />
        <Inbox overview={overview} reports={reports} busy={busy || reports.busy} act={act} reload={reload} />
        <LiveSubscriptions overview={overview} busy={busy} act={act} />
        <Tools overview={overview} reports={reports} busy={busy} act={act} />
        <CherryWaitlistCards reloadKey={overview} />
    </>;
}
