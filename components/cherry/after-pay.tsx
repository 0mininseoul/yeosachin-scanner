import Link from 'next/link';
import { cherryCheckTime } from '@/lib/services/cherry/kst-dates';
import type { CherrySubscription } from '@/lib/services/cherry/store';
import { koreanDayTime } from './format';
import { CherrySaveSender } from './save-sender';

const won = new Intl.NumberFormat('ko-KR');
/** Cherry's KakaoTalk channel @cherry (public id _aBIeX, capital I). */
export const CHERRY_KAKAO_CHANNEL_URL = 'https://pf.kakao.com/_aBIeX/friend';

/**
 * Months one charge pays for. Groble subscriptions carry their cycle once the billing track adds
 * `groble_cycle_months`; until then the six-month plans are known by their offer code.
 */
export function cherryCycleMonths(subscription: Pick<CherrySubscription, 'offer_code'>): number {
    const cycle = Number((subscription as unknown as Record<string, unknown>).groble_cycle_months);
    if (Number.isInteger(cycle) && cycle > 0) return cycle;
    return /_6m$/.test(subscription.offer_code) ? 6 : 1;
}

export interface CherryProgressInput {
    subscription: CherrySubscription;
    /** Mutuals stored by the first list. */
    mutuals: number;
    /** What was charged for this period, and for how many months. */
    paid: { amountKrw: number; months: number } | null;
    /** The next daily check, or its estimate while the first list is being stored. */
    firstCheckAt: string | null;
}

type StepState = 'done' | 'run' | 'wait';

function Step({ state, number, title, children }: { state: StepState; number: number; title: string; children: React.ReactNode }) {
    return <li className={`is-${state}`}>
        <span className="ch-mark" aria-hidden="true">{state === 'done' ? '✓' : state === 'run' ? '' : number}</span>
        <div><b>{title}</b>{children}</div>
    </li>;
}

/** Payment → first list → daily checks → first alert, shown until the first new-mutual report exists. */
export function CherryProgressSteps({ subscription, mutuals, paid, firstCheckAt }: CherryProgressInput) {
    const stored = subscription.baseline_at !== null;
    const checked = stored && subscription.last_checked_at !== null
        && Date.parse(subscription.last_checked_at) > Date.parse(subscription.baseline_at!);
    const charge = subscription.payment_provider === 'grant' ? '무료 제공'
        : `${paid?.months ?? 1}개월 구독 · ${won.format(paid?.amountKrw ?? subscription.price_krw)}원`;
    return <section className="ch-steps">
        <h2>지금 이렇게 준비하고 있어요</h2>
        <ol>
            <Step state="done" number={1} title="① 결제 확인"><small>{charge}</small></Step>
            {stored
                ? <Step state="done" number={2} title="② 현재 맞팔 목록 저장"><small>현재 맞팔 {won.format(mutuals)}명을 저장했어요.</small></Step>
                : <Step state="run" number={2} title="② 현재 맞팔 목록 저장 중"><small>지금 맞팔인 계정을 기준으로 저장해요. 몇 분 걸릴 수 있어요.</small></Step>}
            <Step state={checked ? 'done' : stored ? 'run' : 'wait'} number={3} title="③ 매일 확인 시작">
                {checked && subscription.last_checked_at
                    ? <small>마지막 확인 {koreanDayTime(subscription.last_checked_at)}</small>
                    : <><small>첫 확인 예정</small>{firstCheckAt ? <span className="ch-tag">{cherryCheckTime(firstCheckAt)}</span> : null}</>}
            </Step>
            <Step state={checked ? 'run' : 'wait'} number={4} title="④ 새 맞팔이 생기면 카톡 알림">
                <small>새로 맞팔한 계정과 리포트 링크를 보내드려요.</small>
            </Step>
        </ol>
    </section>;
}

function KakaoSymbol() {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src="/cherry/assets/kakao-symbol.svg" width={22} height={22} alt="" />;
}

/** The example the mockup shows. Fixed sample accounts, so it can never be read as a real result. */
function CherryAlertPreview() {
    return <section className="ch-preview">
        <h2>이런 알림이 와요</h2>
        <div className="ch-preview-frame"><div className="k-body">
            <p className="k-date">예시</p>
            <div className="k-row">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="k-avatar" src="/cherry/logo.png" alt="" />
                <div>
                    <p className="k-name">체리</p>
                    <div className="k-card">
                        <p className="k-card-top"><KakaoSymbol />알림톡 도착</p>
                        <div className="k-card-body">
                            <p className="k-kicker">@maru.onair_의 맞팔 변화</p>
                            <h3>새 맞팔 2명을<br />확인했어요.</h3>
                            <ul className="k-accounts">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <li><img src="/cherry/assets/hero/seoa-profile.jpg" alt="" /><span><b>@seoa.ondo_</b><small>박서아</small></span></li>
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <li><img src="/cherry/assets/hero/rina-profile.jpg" alt="" /><span><b>@rina.wknd_</b><small>리나</small></span></li>
                            </ul>
                            <span className="k-button">리포트 보기</span>
                        </div>
                    </div>
                    <p className="k-time">오전 9:07</p>
                </div>
            </div>
        </div></div>
    </section>;
}

const CONFETTI = [
    { left: '9%', top: '16%', background: '#c01836', transform: 'rotate(-24deg)' },
    { left: '6%', top: '72%', background: '#ffbfc3', transform: 'rotate(30deg)' },
    { left: '84%', top: '14%', background: '#fee500', transform: 'rotate(18deg)' },
    { left: '90%', top: '52%', background: '#c01836', transform: 'rotate(-40deg)' },
    { left: '72%', top: '30%', background: '#7a9a4b', transform: 'rotate(60deg)', width: 6, height: 10 },
    { left: '14%', top: '36%', background: '#fee500', transform: 'rotate(70deg)', width: 6, height: 10 },
];

/** Mockup 06: the screen Groble returns to once the payment is confirmed. */
export function CherryAfterPay({ progress, late }: { progress: CherryProgressInput; late: React.ReactNode }) {
    return <>
        <section className="ch-celebrate">
            <div className="ch-confetti" aria-hidden="true">{CONFETTI.map((style, index) => <i key={index} style={style} />)}</div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/cherry/logo.png" alt="" />
            <h1 className="ch-title">구독이 시작됐어요</h1>
            <p className="ch-lead">@{progress.subscription.target_username}의 새 맞팔을<br />매일 확인해서 알려드릴게요.</p>
        </section>
        {late}
        <CherryProgressSteps {...progress} />
        <CherrySaveSender />
        <CherryChannelButton />
        <CherryAlertPreview />
        <Link className="ch-button ch-button--quiet ch-home-link" href="/cherry/home" prefetch={false}>내 서비스로 가기</Link>
    </>;
}

export function CherryChannelButton() {
    return <div className="ch-channel">
        <a className="ch-button ch-button--kakao" href={CHERRY_KAKAO_CHANNEL_URL} target="_blank" rel="noopener noreferrer"><KakaoSymbol />카카오톡 채널 @cherry 추가</a>
        <p className="ch-note">채널을 추가해 두면 알림을 바로 찾을 수 있어요</p>
    </div>;
}
