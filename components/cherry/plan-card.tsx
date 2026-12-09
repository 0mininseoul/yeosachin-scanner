'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AuthButtons } from '@/components/auth-buttons';
import { CHERRY_EVENTS, flushAnalytics, trackEvent } from '@/lib/services/analytics';
import type { CherryConcept } from '@/lib/services/cherry-funnel-analytics';
import {
    CHERRY_CONSENTS, CHERRY_LIST_PRICE_KRW, CHERRY_TERMS_VERSION, type CherryConsentId,
} from '@/lib/services/cherry/contracts';
import { CHERRY_EARLYBIRD_ENDS_AT } from '@/lib/services/cherry/landing-earlybird';
import type { CherryPlanOffers, CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';
import { CherryFace } from './shell';
import { cherryStartPath } from './start-flow-state';
import { openTossBilling } from './toss-billing';
import './plan-card.css';

const won = new Intl.NumberFormat('ko-KR');
const INCLUDED = ['등록 계정 1개 매일 확인', '새 맞팔이 생기면 바로 알림', '새 맞팔 계정 상세 리포트'];

const OUTCOME_MESSAGES: Record<string, string> = {
    sales_closed: '지금은 신규 등록을 받지 않고 있어요.',
    account_unavailable: '이용할 수 없는 계정이에요. contact@ascentum.co.kr로 문의해 주세요.',
    phone_required: '알림을 받을 휴대폰 번호가 필요해요. 카카오로 다시 로그인하고 전화번호 제공에 동의해 주세요.',
    already_subscribed: '이미 이용 중인 계정이 있어요. 내 서비스에서 확인해 주세요.',
    target_check_required: '계정 확인 시간이 지났어요. 아이디를 다시 확인해 주세요.',
    target_blocked: '등록할 수 없는 계정이에요.',
    capacity_wait: '지금 등록할 수 있는 자리가 모두 찼어요. 청구된 금액은 없어요. 나중에 다시 시도해 주세요.',
    price_changed: '요금이 바뀌었어요. 화면을 새로고침해 금액을 다시 확인해 주세요.',
    offer_unavailable: '이 요금제는 지금 시작할 수 없어요. 화면을 새로고침해 주세요.',
    reservation_in_use: '이 사전 예약 혜택은 다른 계정에서 사용 중이에요. 예약한 카카오 계정으로 로그인해 주세요.',
    payment_unavailable: '지금은 결제를 시작할 수 없어요. 잠시 뒤 다시 시도해 주세요.',
    payment_in_progress: '앞서 시작한 결제를 확인하고 있어요. 잠시 뒤 내 서비스에서 확인해 주세요.',
};
const CLAIM_MESSAGES: Record<string, string> = {
    in_use: '이미 사용된 번호예요',
    not_found: '예약한 번호를 찾지 못했어요. 번호를 다시 확인해 주세요.',
    limited: '오늘 확인할 수 있는 횟수를 모두 썼어요. 내일 다시 시도해 주세요.',
};

async function postJson(url: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    const response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
    });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, unknown> };
}

const two = (value: number) => String(value).padStart(2, '0');
const PRICE_SWITCH_GRACE_MS = 5_000;

/** "1일 02:13:45", or "02:13:45" on the last day. */
function countdownText(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    const days = Math.floor(seconds / 86_400);
    const clock = `${two(Math.floor(seconds / 3600) % 24)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
    return days > 0 ? `${days}일 ${clock}` : clock;
}

/**
 * The bar over the early-bird card: counts down to the end of the early-bird prices (CHERRY_EARLYBIRD_ENDS_AT,
 * 12/11 14:00 KST, the same instant as cherry_offers earlybird_* ends_at), then asks the server for the new prices.
 * The clock starts after mount, so the server's markup and the first render agree.
 */
function EarlybirdCountdown({ onEnded }: { onEnded: () => void }) {
    const [now, setNow] = useState<number | null>(null);
    const ended = useRef(onEnded);
    useEffect(() => { ended.current = onEnded; }, [onEnded]);
    useEffect(() => {
        let done = false;
        const tick = () => {
            const current = Date.now();
            setNow(current);
            // A few seconds late, so a phone clock running ahead of the server's still gets the new prices.
            if (!done && current >= CHERRY_EARLYBIRD_ENDS_AT + PRICE_SWITCH_GRACE_MS) {
                done = true;
                ended.current();
            }
        };
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, []);
    if (now !== null && now >= CHERRY_EARLYBIRD_ENDS_AT) return null;
    return <div className="chp-timer" role="timer" aria-live="off" aria-label="얼리버드 할인 종료까지 남은 시간">
        <span className="chp-timer-label"><span><i className="chp-timer-dot" aria-hidden="true" />얼리버드 할인 종료까지</span><small>12월 11일(금) 오후 2시 종료</small></span>
        <b className="chp-timer-clock">{now === null ? '--:--:--' : countdownText(CHERRY_EARLYBIRD_ENDS_AT - now)}</b>
    </div>;
}

/** "Did you pre-reserve?" under the early-bird card: links the reservation by its number, no SMS code. */
function ReservationByNumber({ onClaimed }: { onClaimed: () => void }) {
    const [open, setOpen] = useState(false);
    const [phone, setPhone] = useState('');
    const [message, setMessage] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    async function claim() {
        if (busy || phone.trim().length < 9) return;
        setBusy(true);
        setMessage(null);
        try {
            const { status, data } = await postJson('/api/cherry/reservation-claims', { phone: phone.trim() });
            if (status === 401) return window.location.reload();
            if (data.outcome === 'claimed') return onClaimed();
            setMessage(CLAIM_MESSAGES[String(data.outcome)]
                ?? (status === 400 ? CLAIM_MESSAGES.not_found : '지금은 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.'));
        } catch {
            setMessage('인터넷 연결을 확인하고 다시 시도해 주세요.');
        } finally {
            setBusy(false);
        }
    }

    if (!open) {
        return <p className="chp-resv">사전예약하셨나요?{' '}
            <button type="button" className="chp-resv-link" onClick={() => setOpen(true)}>예약한 번호로 혜택가 받기</button>
        </p>;
    }
    return <form className="chp-resv-form" onSubmit={event => { event.preventDefault(); void claim(); }}>
        <label htmlFor="chp-resv-phone">예약한 휴대폰 번호</label>
        <div className="chp-resv-row">
            <input id="chp-resv-phone" type="tel" inputMode="tel" autoComplete="tel" maxLength={20} placeholder="010-0000-0000"
                value={phone} onChange={event => setPhone(event.target.value)} data-amp-mask />
            <button type="button" className="chp-resv-submit" disabled={busy || phone.trim().length < 9} onClick={() => void claim()}>
                혜택가 받기
            </button>
        </div>
        {message ? <p className="ch-error" role="alert">{message}</p> : null}
    </form>;
}

/**
 * The subscription card (mockups 04 and 05): one plan per term, the three required consents, and the
 * button to Groble's payment window. The member's plans come from resolveCherryPlanOffers on the server.
 */
export function CherryPlanCard({ offers, initialTerm, target, email, onOffersChanged, concept }: {
    offers: CherryPlanOffers; initialTerm: CherryPlanTerm;
    /** The page the member came through, for analytics only. */
    concept?: CherryConcept;
    target: { id: string; username: string; imagePath: string | null };
    email: string | null;
    /** 번호로 사전예약을 연결한 뒤 서버에서 카드를 다시 받기 위해 부른다. */
    onOffersChanged: () => void;
}) {
    const [term, setTerm] = useState<CherryPlanTerm>(initialTerm);
    const [accepted, setAccepted] = useState<Set<CherryConsentId>>(new Set());
    const [open, setOpen] = useState<CherryConsentId | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [relogin, setRelogin] = useState(false);
    const submitted = useRef(false);

    const reservation = offers.audience === 'reservation';
    const plan = offers.options[term];
    const ready = CHERRY_CONSENTS.every(item => accepted.has(item.id));

    function toggle(id: CherryConsentId, checked: boolean) {
        const next = new Set(accepted);
        if (checked) next.add(id); else next.delete(id);
        setAccepted(next);
    }

    async function pay() {
        if (submitted.current || !ready) return;
        submitted.current = true;
        setBusy(true);
        setError(null);
        const tracked = { concept, cherry_term: term, amount_krw: plan.priceKrw };
        trackEvent(CHERRY_EVENTS.CHECKOUT_STARTED, tracked);
        try {
            const { status, data } = await postJson('/api/cherry/checkout', {
                targetCheckId: target.id, offerCode: plan.code, expectedAmountKrw: plan.priceKrw, termsVersion: CHERRY_TERMS_VERSION,
                consents: Object.fromEntries(CHERRY_CONSENTS.map(item => [item.id, accepted.has(item.id)])),
            });
            if (status === 401) return window.location.reload();
            if (data.outcome === 'ready' && data.provider === 'groble' && typeof data.redirectUrl === 'string') {
                // Leaving for Groble drops unsent events, so give them a moment (bounded) first.
                trackEvent(CHERRY_EVENTS.CHECKOUT_REDIRECTED, { ...tracked, payment_provider: 'groble' });
                await flushAnalytics();
                return window.location.assign(data.redirectUrl);
            }
            if (data.outcome === 'ready' && data.provider === 'toss') {
                trackEvent(CHERRY_EVENTS.CHECKOUT_REDIRECTED, { ...tracked, payment_provider: 'toss' });
                await flushAnalytics();
                return await openTossBilling({ clientKey: String(data.clientKey), customerKey: String(data.customerKey), email, checkId: target.id });
            }
            setRelogin(data.outcome === 'phone_required');
            setError(OUTCOME_MESSAGES[String(data.outcome)] ?? OUTCOME_MESSAGES.payment_unavailable);
            // The plans this member may buy changed under the card: ask the server again.
            if (data.outcome === 'price_changed' || data.outcome === 'offer_unavailable') onOffersChanged();
        } catch {
            setError('결제창을 열지 못했어요. 잠시 뒤 다시 시도해 주세요.');
        }
        submitted.current = false;
        setBusy(false);
    }

    return <section className="chp" aria-label="구독 요금제">
        {offers.audience === 'earlybird' && offers.options['1m'].code === 'earlybird_monthly'
            ? <EarlybirdCountdown onEnded={onOffersChanged} /> : null}
        <span className="chp-chip"><CherryFace src={target.imagePath} name={target.username} />@{target.username}</span>
        <h1 className="ch-title chp-title">{reservation ? <>사전예약 전용 혜택가로<br />지금 시작할 수 있어요</> : '새 맞팔 알림을 시작할게요'}</h1>
        <div className={`chp-plan ${term === '6m' ? 'chp-plan--premium' : 'chp-plan--light'}`}>
            {term === '6m' ? <span className="chp-ribbon">{reservation ? '사전예약 혜택' : '추천'}</span> : null}
            <div className="chp-seg" role="group" aria-label="구독 기간">
                <button type="button" className={term === '1m' ? 'is-on' : undefined} aria-pressed={term === '1m'} onClick={() => setTerm('1m')}>1개월</button>
                <button type="button" className={term === '6m' ? 'is-on' : undefined} aria-pressed={term === '6m'} onClick={() => setTerm('6m')}>
                    6개월{offers.options['6m'].discountPct > 0 ? <> <em>{offers.options['6m'].discountPct}% 할인</em></> : null}
                </button>
            </div>
            <div className="chp-price-block">
                {/* At the list price (regular_*, from 12-11) there is nothing to strike through. */}
                {plan.discountPct > 0 ? <p className="chp-list"><del>월 {won.format(CHERRY_LIST_PRICE_KRW)}원</del><span className="chp-pct">{plan.discountPct}% 할인</span></p> : null}
                <div className="chp-price-row">
                    <strong><small>월 </small>{won.format(plan.monthlyKrw)}<small>원</small></strong>
                    {term === '6m' ? <span className="chp-per-day">하루 약 <b>{won.format(plan.perDayKrw)}원</b></span> : null}
                </div>
            </div>
            <ul className="chp-incl">
                {INCLUDED.map(item => <li key={item}>{item}</li>)}
                {reservation ? <li className="chp-first"><span>앞으로 추가될 기능을 누구보다 먼저 이용<em>사전예약 전용</em></span></li> : null}
            </ul>
            <p className="chp-cancel">
                <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10.5" rx="2.5" /><path d="M8 10.5V7.5a4 4 0 0 1 7.6-1.7" /></svg>
                언제든 해지할 수 있어요
            </p>
        </div>

        {/* The landing shows KakaoTalk notices; until Alimtalk is approved, members learn before paying that texts come instead. */}
        <aside className="chp-beta">
            <b>12월까지는 문자로 알려드려요</b>
            <p>12월은 베타 기간이라 새 맞팔 알림과 리포트 링크를 문자로 보내드려요. 카카오 알림톡이 열리면 알림톡으로 바꿔 드릴게요.</p>
        </aside>

        <div className="chp-consents" role="group" aria-label="결제 전 동의">
            <div className="chp-row chp-all">
                <input id="chp-all" type="checkbox" checked={ready}
                    onChange={event => setAccepted(new Set(event.target.checked ? CHERRY_CONSENTS.map(item => item.id) : []))} />
                <label htmlFor="chp-all" className="chp-text">모두 동의</label>
            </div>
            {CHERRY_CONSENTS.map(item => <div className="chp-row" key={item.id}>
                <input id={`chp-${item.id}`} type="checkbox" checked={accepted.has(item.id)} onChange={event => toggle(item.id, event.target.checked)} />
                <label htmlFor={`chp-${item.id}`} className="chp-text">
                    <span className="chp-req">[필수]</span> {item.label}
                    {item.id === 'restriction' ? <span className="chp-limit">{item.detail[0]}</span> : null}
                </label>
                {item.id === 'restriction' ? null : <button type="button" className="chp-view" aria-expanded={open === item.id}
                    aria-controls={`chp-${item.id}-detail`} onClick={() => setOpen(open === item.id ? null : item.id)}>보기</button>}
                {item.id !== 'restriction' && open === item.id ? <div className="chp-detail" id={`chp-${item.id}-detail`}>
                    {item.detail.map(line => <p key={line}>{line}</p>)}
                    {item.id === 'terms'
                        ? <p><Link href="/terms" target="_blank">이용약관</Link> · <Link href="/cherry/refund" target="_blank">환불 안내</Link></p>
                        : <p><Link href="/privacy#namchin" target="_blank">개인정보처리방침</Link></p>}
                </div> : null}
            </div>)}
        </div>

        <div className="chp-pay">
            {error ? <p className="ch-error" role="alert">{error}</p> : null}
            {relogin
                ? <div className="ch-kakao"><AuthButtons redirectTo={cherryStartPath(target.id, 'plan', new URLSearchParams(window.location.search))} promptKakaoLogin kakaoLabel="카카오로 다시 로그인하기" /></div>
                : <button type="button" className="ch-button chp-start" disabled={!ready || busy} onClick={() => void pay()}>
                    {busy ? '결제창을 여는 중' : '체리 시작하기'}
                </button>}
            {reservation ? null : <ReservationByNumber onClaimed={onOffersChanged} />}
        </div>
    </section>;
}
