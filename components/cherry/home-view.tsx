import Link from 'next/link';
import { cherryDottedDate } from '@/lib/services/cherry/kst-dates';
import type { MemberOverview } from '@/lib/services/cherry/member';
import type { CherrySubscription } from '@/lib/services/cherry/store';
import { CherryAfterPay, CherryProgressSteps, cherryCompletedView, cherryCycleMonths, type CherryProgressInput } from './after-pay';
import { CherryChannelCard } from './channel-card';
import { CherryCompletedViewed } from './completed-viewed';
import { koreanDayTime, koreanTime } from './format';
import { NicepayConfirmation, CherryActionButton, CherryPaymentWatch, CherryRenewButton } from './home-actions';
import { CherryMascot } from './shell';

const won = new Intl.NumberFormat('ko-KR');
const day = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric' });
const fullDay = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric' });
const reportDay = new Intl.DateTimeFormat('ko-KR', { timeZone: 'UTC', month: 'long', day: 'numeric', weekday: 'short' });

const ENDED: Record<string, string> = {
    target_private: '등록한 계정이 비공개로 바뀌어 이용을 멈췄어요.',
    target_not_found: '등록한 계정을 더는 확인할 수 없어 이용을 멈췄어요.',
    target_blocked: '등록한 계정의 확인을 중단했어요.',
    target_reported: '등록한 계정의 확인을 중단했어요.',
    target_too_large: '등록한 계정이 확인할 수 있는 인원을 넘어 이용을 멈췄어요.',
    baseline_failed: '첫 목록을 저장하지 못해 이용을 취소했어요.',
    canceled: '해지한 이용 기간이 끝났어요.',
    price_unconfirmed: '정가 전환에 동의하지 않아 추가 결제 없이 이용이 끝났어요.',
    payment_lapsed: '이용권이 끝났어요.',
    refunded: '환불이 끝나 이용을 멈췄어요.',
    operator: '고객센터 요청으로 이용을 멈췄어요.',
};

export interface CherryHomeRefund { amountKrw: number; status: string }
/** What the member sees while a report about the account is open. Nothing about the report itself. */
const SUSPENDED = '이 계정은 확인이 필요해 알림을 멈췄어요';
/** The terms and the refund page promise that this screen says how to cancel; Groble stops its own charges. */
const GROBLE_CANCEL = '정기결제는 결제하신 그로블에서 해지할 수 있어요. contact@ascentum.co.kr로 요청하시면 대신 해지해 드려요.';

function PaymentNotice({ pay }: { pay: string | null }) {
    if (pay === 'checking') return <p className="ch-notice" role="status"><strong>결제가 확인되면 바로 시작해요</strong>승인되면 자동으로 시작돼요. 다시 결제하지 마세요.</p>;
    if (pay === 'failed') return <p className="ch-error" role="alert" style={{ marginTop: 20 }}>결제가 완료되지 않았어요. 카드를 확인하고 다시 시도해 주세요.</p>;
    return null;
}

/** A late first list is the operator's to fix by hand (owner, 2026-12-10): no refund button here, they are told on Discord. */
function LatePreparing() {
    return <div className="ch-notice">
        <strong>첫 목록 저장이 늦어지고 있어요</strong>기다리게 해서 죄송해요.
    </div>;
}

export function CherryHomeView({ subscription, overview, refund, pay, nowMs, renewalPriceKrw, suspended, progress, schedule }: {
    schedule?: { base_krw: number; unit_krw: number; included: number; cap_krw: number; confirmed_for: string | null } | null;
    subscription: CherrySubscription | null; overview: MemberOverview | null; refund: CherryHomeRefund | null; pay: string | null; nowMs: number;
    renewalPriceKrw: number; suspended: boolean; progress: Omit<CherryProgressInput, 'subscription' | 'mutuals'> | null;
}) {
    // Groble returns here right after paying; the webhook usually lands within seconds.
    if (pay === 'checking' && (!subscription || subscription.status === 'ended')) {
        return <>
            <h1 className="ch-title">결제가 확인되면 바로 시작해요</h1>
            <p className="ch-lead">승인되면 자동으로 시작돼요. 다시 결제하지 마세요.</p>
            <CherryPaymentWatch />
        </>;
    }
    if (!subscription || !overview) {
        return <>
            <h1 className="ch-title">아직 등록한 계정이 없어요</h1>
            <PaymentNotice pay={pay} />
            <p className="ch-lead">방금 결제했다면 확인까지 1~2분 걸릴 수 있어요.</p>
            <div className="ch-form"><Link href="/cherry/start" className="ch-button">계정 등록하기</Link></div>
        </>;
    }
    const target = `@${subscription.target_username}`;
    const ended = subscription.status === 'ended';
    const periodEnd = subscription.current_period_end;
    // A Groble recurring plan renews and is cancelled on Groble; only the old one-month pass renews here.
    const recurring = subscription.payment_provider === 'groble'
        && (subscription as unknown as Record<string, unknown>).groble_cycle_months != null;
    const renewable = subscription.payment_provider === 'groble' && !recurring && periodEnd !== null && !subscription.cancel_at_period_end
        && ['active', 'past_due'].includes(subscription.status) && Date.parse(periodEnd) - nowMs < 7 * 86_400_000;
    const nicepay = subscription.payment_provider === 'nicepay';
    const confirmPrice = schedule && subscription.price_krw < schedule.base_krw && periodEnd
        && (!schedule.confirmed_for || Date.parse(schedule.confirmed_for) !== Date.parse(periodEnd));
    const automatic = (nicepay || subscription.payment_provider === 'toss') && !subscription.cancel_at_period_end;
    const declined = automatic && !nicepay && subscription.status === 'past_due';
    const cycleMonths = cherryCycleMonths(subscription);
    const latePreparing = subscription.status === 'preparing' && subscription.first_paid_at !== null
        && nowMs - Date.parse(subscription.first_paid_at) > 86_400_000;
    const steps = progress && !suspended && ['preparing', 'active'].includes(subscription.status)
        ? { ...progress, subscription, mutuals: overview.mutuals } : null;
    // Groble returns with ?pay=checking to the subscription-started screen; Toss returns with ?pay=done to this home.
    const completed = steps && (pay === 'checking' || pay === 'done') ? cherryCompletedView(steps, nowMs) : null;
    const viewed = completed ? <CherryCompletedViewed view={completed} /> : null;
    if (pay === 'checking' && steps) {
        return <>
            {viewed}
            <CherryAfterPay progress={steps} late={latePreparing ? <LatePreparing /> : null} />
        </>;
    }
    // Until the first new-mutual report the member keeps seeing where things stand.
    const onboarding = steps && (subscription.status === 'preparing' || overview.reports.length === 0) ? steps : null;

    return <>
        {viewed}
        <PaymentNotice pay={pay} />
        {ended ? null : <div style={{ marginTop: 20 }}>
            <CherryMascot />
        </div>}
        <h1 className="ch-title" style={{ marginTop: 18 }}>{target}</h1>
        <p className="ch-state ch-lead">
            {subscription.status === 'preparing' ? '지금의 맞팔 목록을 저장하고 있어요. 보통 10분 안에 끝나요.' : null}
            {subscription.status === 'active' ? `맞팔 ${won.format(overview.mutuals)}명을 기준으로 매일 확인하고 있어요.` : null}
            {subscription.status === 'paused' ? (suspended ? SUSPENDED : '확인을 잠시 멈췄어요.') : null}
            {subscription.status === 'past_due' ? recurring || nicepay ? '정기 결제가 승인되지 않아 확인을 멈췄어요. 결제 수단을 확인해 주세요.' : declined
                ? '결제가 승인되지 않아 확인을 멈췄어요. 4일 안에 카드를 바꾸면 이어서 확인해요.'
                : '이용권이 끝나 확인을 멈췄어요. 4일 안에 연장하면 기존 목록에서 이어서 확인해요.' : null}
            {ended ? ENDED[subscription.status_reason ?? ''] ?? '이용이 끝났어요.' : null}
        </p>
        {schedule && automatic && periodEnd ? <section className="ch-section">
            <h2 className="ch-heading">{confirmPrice ? '첫 달 할인 종료 안내' : '카카오페이 정기결제'}</h2>
            <p className="ch-lead">{fullDay.format(new Date(periodEnd))} {koreanTime(periodEnd)}(한국 시간)부터 매월 기본료 {won.format(schedule.base_krw)}원
                {schedule.unit_krw ? `에 지난 이용 기간의 일일 확인에서 수집한 항목 ${won.format(schedule.included)}건 초과분을 건당 ${won.format(schedule.unit_krw)}원씩 더해 최대 ${won.format(schedule.cap_krw)}원까지` : '을'} 카카오페이로 자동 결제해요.</p>
            <p className="ch-note">아래 이용 정보에서 해지하면 남은 기간까지 이용하고 다음 결제는 없어요.</p>
            {confirmPrice ? <>
                <p className="ch-note">현재 첫 달 요금은 {won.format(subscription.price_krw)}원이에요. 정가 전환에 동의하지 않으면 이용 기간이 끝날 때 자동 종료돼요.</p>
                <CherryActionButton action="cancel" label="정가 전환 없이 이번 달까지만 이용" />
                {Date.parse(periodEnd) - nowMs > 30 * 86_400_000 ? <p className="ch-note">종료 30일 전부터 여기서 동의할 수 있어요.</p>
                    : <NicepayConfirmation end={periodEnd} base={schedule.base_krw} cap={schedule.cap_krw} />}
            </> : null}
        </section> : null}
        {refund ? <p className="ch-notice"><strong>{refund.status === 'done' ? '환불을 마쳤어요' : '환불을 진행하고 있어요'}</strong>{won.format(refund.amountKrw)}원을 결제한 수단으로 돌려드려요.</p> : null}
        {latePreparing ? <LatePreparing /> : null}
        {renewable ? <div className="ch-actions"><CherryRenewButton label={`월 ${won.format(renewalPriceKrw)}원으로 연장하기`} amountKrw={renewalPriceKrw} /></div> : null}
        {declined ? <div className="ch-actions"><CherryRenewButton label={`카드 바꾸고 ${won.format(renewalPriceKrw)}원 결제하기`} amountKrw={renewalPriceKrw} /></div> : null}
        {ended ? <div className="ch-form"><Link href="/cherry/start" className="ch-button">계정 다시 등록하기</Link></div> : null}

        {onboarding ? <CherryProgressSteps {...onboarding} /> : null}
        {onboarding ? <CherryChannelCard placement="home" /> : null}

        {subscription.baseline_at && !suspended ? <section className="ch-section">
            <h2 className="ch-heading">맞팔 계정 리포트</h2>
            <Link href={`/cherry/reports/${subscription.id}`} className="ch-mutual-link" prefetch={false}>
                <strong>{target}님의 맞팔 계정 리포트</strong>
                <span className="ch-note">가장 최근에 확인한 맞팔 목록이에요 ({cherryDottedDate(subscription.last_checked_at ?? subscription.baseline_at)})</span>
            </Link>
        </section> : null}

        {suspended ? null : <section className="ch-section">
            <h2 className="ch-heading">새 맞팔 리포트</h2>
            {overview.reports.length > 0 ? <div className="ch-lines">
                {overview.reports.map(report => <Link key={report.id} href={`/cherry/reports/${report.id}`} className="ch-report-link" prefetch={false}>
                    <span className="ch-report-count">{report.newCount}</span>
                    <span>
                        <span className="ch-report-names">{report.accounts.map(account => `@${account}`).join(', ')}{report.newCount > report.accounts.length ? ` 외 ${report.newCount - report.accounts.length}명` : ''}</span>
                        <br /><span className="ch-note">{reportDay.format(new Date(`${report.date}T00:00:00Z`))}</span>
                    </span>
                </Link>)}
            </div> : <p className="ch-empty">{subscription.status === 'preparing' ? '목록을 저장하면 그때부터 새로 생긴 맞팔을 확인해요.' : '아직 새로 확인한 맞팔이 없어요. 생기면 바로 알려드릴게요.'}</p>}
        </section>}

        {overview.supplements.length > 0 && !suspended ? <section className="ch-section">
            <h2 className="ch-heading">나중에 보인 맞팔</h2>
            <dl className="ch-lines">{overview.supplements.map(item => <div key={`${item.username}-${item.detectedAt}`}>
                <dt>@{item.username}</dt><dd>{day.format(new Date(item.detectedAt))}</dd>
            </div>)}</dl>
        </section> : null}

        <section className="ch-section">
            <h2 className="ch-heading">이용 정보</h2>
            <dl className="ch-lines">
                {subscription.last_checked_at ? <div><dt>마지막 확인</dt><dd>{koreanDayTime(subscription.last_checked_at)}</dd></div> : null}
                {subscription.status === 'active' && subscription.next_check_at ? <div><dt>다음 확인</dt><dd>{koreanDayTime(subscription.next_check_at)} 무렵</dd></div> : null}
                <div><dt>{nicepay ? '최근 결제' : '요금'}</dt><dd>{subscription.payment_provider === 'grant' ? '무료 제공'
                    : nicepay ? `카카오페이 ${won.format(subscription.price_krw)}원` : `${cycleMonths > 1 ? `${cycleMonths}개월` : '월'} ${won.format(subscription.price_krw)}원`}</dd></div>
                {subscription.price_lock_until && Date.parse(subscription.price_lock_until) > nowMs ? <div><dt>혜택 요금 적용</dt><dd>{fullDay.format(new Date(subscription.price_lock_until))}까지 결제분</dd></div> : null}
                {periodEnd && !ended ? <div><dt>{!confirmPrice && (automatic || recurring) && !subscription.cancel_at_period_end ? '다음 결제' : '이용 종료'}</dt><dd>{day.format(new Date(periodEnd))}</dd></div> : null}
                {recurring && subscription.cancel_at_period_end && !ended ? <div><dt>다음 결제</dt><dd>없음</dd></div> : null}
                {overview.cardLabel && subscription.payment_provider === 'toss' ? <div><dt>결제 카드</dt><dd>{overview.cardLabel}</dd></div> : null}
                {subscription.recipient_phone ? <div><dt>알림 받는 번호</dt><dd>{subscription.recipient_phone.replace(/^\+82(\d{2})(\d{4})(\d{4})$/, '0$1-****-$3')}</dd></div> : null}
            </dl>
            <div className="ch-actions">
                {automatic && !nicepay && subscription.status === 'active' ? <CherryRenewButton label="결제 카드 바꾸기" amountKrw={renewalPriceKrw} quiet /> : null}
                {['active', 'past_due'].includes(subscription.status) && !subscription.cancel_at_period_end
                    ? recurring ? <p className="ch-note">{GROBLE_CANCEL}</p> : <CherryActionButton action="cancel" label="해지하기" /> : null}
                {subscription.status === 'active' && subscription.cancel_at_period_end && subscription.payment_provider !== 'grant' && !recurring
                    ? <CherryActionButton action="resume" label="해지 취소하기" /> : null}
                <a className="ch-text-button" href="mailto:contact@ascentum.co.kr">문의하기</a>
            </div>
        </section>
    </>;
}
