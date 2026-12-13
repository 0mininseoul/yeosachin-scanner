'use client';

import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { AuthButtons } from '@/components/auth-buttons';
import { CHERRY_EVENTS, flushAnalytics, trackEvent } from '@/lib/services/analytics';
import type { CherryConcept } from '@/lib/services/cherry-funnel-analytics';
import {
    CHERRY_CONSENTS, CHERRY_LIST_PRICE_KRW, CHERRY_TERMS_VERSION, type CherryConsentId,
} from '@/lib/services/cherry/contracts';
import { cherryRegistrationDeadline } from '@/lib/services/cherry/landing-earlybird';
import { planTermMonths, type CherryPlanOffers, type CherryPlanOption, type CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';
import {
    CHERRY_GIFT_WINDOW_MS, cherryGiftPercent, giftClock, useCherryGiftEndsAt, type CherryGiftState,
} from './gift-coupon';
import { ALL_CHERRY_CONSENTS, clearPendingPay, savePendingPay, takePendingPay } from './pending-pay';
import { CherryFace } from './shell';
import { cherryStartPath } from './start-flow-state';
import { openNicepay } from './nicepay-window';
import { openTossBilling } from './toss-billing';
import './plan-card.css';

const won = new Intl.NumberFormat('ko-KR');
const INCLUDED = ['등록 계정 1개 매일 확인', '새 맞팔이 생기면 카카오 알림톡으로 바로 알림', '새 맞팔 계정 상세 리포트'];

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

/** This page's query with the card's term, so a login comes back on it (and picks up the start saved for it). */
function withTerm(term: CherryPlanTerm): URLSearchParams {
    const query = new URLSearchParams(window.location.search);
    query.set('plan', term);
    return query;
}

/** "1일 02:13:45", or "02:13:45" on the last day. */
function countdownText(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    const days = Math.floor(seconds / 86_400);
    const clock = `${two(Math.floor(seconds / 3600) % 24)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
    return days > 0 ? `${days}일 ${clock}` : clock;
}

/** The bar's label (owner, 2026-12-11): the same words as the landing's boards. */
const DEADLINE_LABEL = '신규 등록 마감까지';

/** About 30 updates a second: the milliseconds still run, at half the work of every frame. */
const CLOCK_FRAME_MS = 33;

/** ".384": the milliseconds after a bar clock's seconds (owner, 2026-12-13). */
const millis = (ms: number) => `.${String(Math.floor(ms % 1000)).padStart(3, '0')}`;

/**
 * Runs a bar's clock down to the millisecond: `whole` ("02:13:45", "14:52") and `fraction` (".384") are written
 * straight into the DOM about 30 times a second, so the card does not re-render for them. Without `endsAt` it counts
 * to the registration deadline, which moves on to the next day's when it passes. With reduced motion it moves once a
 * second, without the milliseconds. It starts after mount, so the server's markup and the first render agree.
 */
function useBarClock(endsAt: number | null, format: (ms: number) => string) {
    const whole = useRef<HTMLSpanElement>(null);
    const fraction = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        let frame = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let drawn = 0;
        function tick() {
            const now = Date.now();
            const left = Math.max(0, (endsAt ?? cherryRegistrationDeadline(now)) - now);
            if (calm || now - drawn >= CLOCK_FRAME_MS) {
                drawn = now;
                if (whole.current) whole.current.textContent = format(left);
                if (fraction.current) fraction.current.textContent = calm ? '' : millis(left);
            }
            // A coupon at zero stays there until the card takes its bar away.
            if (endsAt !== null && left === 0) return;
            if (calm) timer = setTimeout(tick, (left % 1000) + 5);
            else frame = requestAnimationFrame(tick);
        }
        tick();
        return () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
        };
    }, [endsAt, format]);
    return { whole, fraction };
}

/**
 * The bar over the early-bird card, pinned edge to edge at the top while the card scrolls: counts down to the
 * registration deadline (every day at 14:00 KST, cherryRegistrationDeadline), down to the millisecond. The prices
 * do not change with it.
 */
function RegistrationCountdown() {
    const { whole, fraction } = useBarClock(null, countdownText);
    return <div className="chp-timer" role="timer" aria-live="off" aria-label={`${DEADLINE_LABEL} 남은 시간`}>
        <span className="chp-timer-label"><i className="chp-timer-dot" aria-hidden="true" />{DEADLINE_LABEL}</span>
        <b className="chp-timer-clock"><span ref={whole}>--:--:--</span><span ref={fraction} className="chp-timer-ms" /></b>
    </div>;
}

const GiftIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="3.5" y="9" width="17" height="11.5" rx="2" /><path d="M2.5 9h19" /><path d="M12 7v13.5" />
    <path d="M12 7c-1.6-3.6-6-3.9-5.6-1.2C6.7 7.2 9.5 7 12 7Zm0 0c1.6-3.6 6-3.9 5.6-1.2C17.3 7.2 14.5 7 12 7Z" />
</svg>;

/**
 * The bar while the gift coupon runs (gift-coupon.ts), in place of the registration deadline: "최대 35%" and the
 * time left down to the millisecond, with the fifteen minutes draining out of its bottom edge. The gift modal flies
 * its clock here (`data-gift-bar`). The last minute glows hotter.
 */
function GiftCountdown({ endsAt, percent }: { endsAt: number; percent: number }) {
    const { whole, fraction } = useBarClock(endsAt, giftClock);
    // The drain and the last minute move four times a second; the digits run on their own.
    const [now, setNow] = useState<number | null>(null);
    useEffect(() => {
        const tick = () => setNow(Date.now());
        tick();
        const timer = window.setInterval(tick, 250);
        return () => window.clearInterval(timer);
    }, []);
    const left = now === null ? CHERRY_GIFT_WINDOW_MS : Math.max(0, endsAt - now);
    const label = `최대 ${percent}% 할인 혜택 종료까지`;
    return <div className={`chp-timer chp-timer--gift${left <= 60_000 ? ' is-last' : ''}`} role="timer" aria-live="off"
        aria-label={`${label} 남은 시간`} data-gift-bar>
        <span className="chp-timer-label"><GiftIcon /><b>최대 {percent}%</b>할인 혜택 종료까지</span>
        <b className="chp-timer-clock"><span ref={whole}>--:--</span><span ref={fraction} className="chp-timer-ms" /></b>
        <i className="chp-timer-drain" aria-hidden="true" style={{ '--left': (left / CHERRY_GIFT_WINDOW_MS).toFixed(4) } as CSSProperties} />
    </div>;
}

/** The coupon on this card: running, or over once its fifteen minutes pass (checked before the card paints). */
function useGiftState(endsAt: number | null, percent: number | null): CherryGiftState {
    const [over, setOver] = useState(false);
    useLayoutEffect(() => {
        if (endsAt === null) return;
        const check = () => setOver(Date.now() >= endsAt);
        check();
        const timer = window.setTimeout(check, Math.max(0, endsAt - Date.now()) + 50);
        return () => window.clearTimeout(timer);
    }, [endsAt]);
    if (endsAt === null || percent === null) return 'none';
    return over ? 'expired' : 'active';
}

/**
 * What the card shows for a term (owner, 2026-12-13): the price of one day, 30 days a month and whole won, over
 * the term's total ("월 ₩10,000 → ₩7,900", "6개월 ₩60,000 → ₩39,000"). Once the coupon is over the card shows the
 * list price; the checkout still charges the plan's.
 */
const DAYS_PER_MONTH = 30;
type CardPrice = { totalKrw: number; listTotalKrw: number; dailyKrw: number; listDailyKrw: number; discountPct: number };

function cardPrice(option: CherryPlanOption, listed: boolean): CardPrice {
    const months = planTermMonths(option.term);
    const days = DAYS_PER_MONTH * months;
    const listTotalKrw = CHERRY_LIST_PRICE_KRW * months;
    const totalKrw = listed ? listTotalKrw : option.priceKrw;
    return {
        totalKrw, listTotalKrw, dailyKrw: Math.floor(totalKrw / days), listDailyKrw: Math.floor(listTotalKrw / days),
        discountPct: listed ? 0 : option.discountPct,
    };
}

/** "Did you pre-reserve?" under the early-bird card: links the reservation by its number, no SMS code. */
function ReservationByNumber({ onClaimed, onOpen }: { onClaimed: () => void; onOpen: () => boolean }) {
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
        // One quiet row under the start button: the whole row takes the tap (the link stretches over it).
        return <p className="chp-resv"><span>사전예약하셨나요?</span>
            <button type="button" className="chp-resv-link" onClick={() => { if (onOpen()) setOpen(true); }}>예약한 번호로 혜택가 받기</button>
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
 * button to the payment window. The plans come from resolveCherryPlanOffers on the server, for a visitor too.
 * A visitor sees the whole card; Kakao login comes only when they tap 체리 시작하기 (or the reservation link),
 * and a tap made before login goes on by itself once they are back (pending-pay.ts).
 */
export function CherryPlanCard({ offers, initialTerm, target, email, onOffersChanged, concept, signedIn = true, onSignIn }: {
    offers: CherryPlanOffers; initialTerm: CherryPlanTerm;
    signedIn?: boolean;
    /** Opens Kakao login for a visitor; the card has saved any start waiting for it. */
    onSignIn?: (reason: 'pay' | 'reservation', term: CherryPlanTerm) => void;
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
    const [notice, setNotice] = useState<string | null>(null);
    const submitted = useRef(false);
    const resumed = useRef(false);
    const payArea = useRef<HTMLDivElement>(null);

    const reservation = offers.audience === 'reservation';
    const plan = offers.options[term];
    const ready = CHERRY_CONSENTS.every(item => accepted.has(item.id));
    const seen = { concept, signed_in: signedIn };
    // The gift coupon (gift-coupon.ts): the screen's prices and clocks only; the checkout keeps the plan's price.
    const giftPercent = cherryGiftPercent(offers);
    const giftEndsAt = useCherryGiftEndsAt();
    const gift = useGiftState(giftEndsAt, giftPercent);
    const listed = gift === 'expired';
    const price = cardPrice(plan, listed);

    function toggle(id: CherryConsentId, checked: boolean) {
        const next = new Set(accepted);
        if (checked) next.add(id); else next.delete(id);
        setAccepted(next);
        setNotice(null);
        // A start saved before login stands only for the card as it was then.
        clearPendingPay();
        trackEvent(CHERRY_EVENTS.PLAN_CONSENT_CHANGED, {
            ...seen, consent: id, checked, consents_ready: CHERRY_CONSENTS.every(item => next.has(item.id)),
        });
    }

    function toggleAll(checked: boolean) {
        setAccepted(new Set(checked ? ALL_CHERRY_CONSENTS : []));
        setNotice(null);
        clearPendingPay();
        trackEvent(CHERRY_EVENTS.PLAN_CONSENT_CHANGED, { ...seen, consent: 'all', checked, consents_ready: checked });
    }

    function pickTerm(next: CherryPlanTerm) {
        if (next === term) return;
        setTerm(next);
        clearPendingPay();
        trackEvent(CHERRY_EVENTS.PLAN_TERM_SELECTED, { ...seen, cherry_term: next });
    }

    // How many visitors scroll down to the button at all.
    useEffect(() => {
        const area = payArea.current;
        if (!area || typeof IntersectionObserver === 'undefined') return;
        const watcher = new IntersectionObserver(entries => {
            if (!entries.some(entry => entry.isIntersecting)) return;
            watcher.disconnect();
            trackEvent(CHERRY_EVENTS.PLAN_PAY_SEEN, { concept, signed_in: signedIn });
        });
        watcher.observe(area);
        return () => watcher.disconnect();
    }, [concept, signedIn]);

    // Back from Kakao login: a start tapped before it goes on with the same plan and consents. A different
    // price now (a reservation found at login) or new terms is shown first instead of being charged unseen.
    useEffect(() => {
        if (!signedIn || resumed.current) return;
        resumed.current = true;
        const pending = takePendingPay(target.id);
        // Login comes back on the term it was asked from (`plan=`); anything else is not that start.
        if (!pending || pending.term !== initialTerm) return;
        const option = offers.options[pending.term];
        setTerm(pending.term);
        const sameTerms = pending.termsVersion === CHERRY_TERMS_VERSION;
        const samePrice = option.code === pending.code && option.priceKrw === pending.priceKrw;
        const outcome = !sameTerms ? 'terms_changed' : samePrice ? 'continued' : 'price_changed';
        trackEvent(CHERRY_EVENTS.PAY_RESUMED, { concept, cherry_term: pending.term, resume_outcome: outcome });
        if (!sameTerms) return setNotice('이용약관이 바뀌었어요. 내용을 확인하고 다시 동의해 주세요.');
        const all = new Set<CherryConsentId>(ALL_CHERRY_CONSENTS);
        setAccepted(all);
        if (option.kakaoPay) return setNotice('금액을 확인하고 결제 수단을 선택해 주세요.');
        if (outcome === 'continued') {
            void pay({ term: pending.term, accepted: all, resumed: true });
            return;
        }
        setNotice(offers.audience === 'reservation'
            ? '사전예약 혜택가가 적용됐어요. 금액을 확인하고 체리 시작하기를 눌러 주세요.'
            : '요금이 바뀌었어요. 금액을 확인하고 체리 시작하기를 눌러 주세요.');
        // The start runs once, after login; the rest of the card stays as it was.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /** Every tap on 체리 시작하기. Before the consents it says what is missing; signed out it saves the start and logs in. */
    const kakao = signedIn && term === '1m' ? plan.kakaoPay : undefined;
    function start(useKakao = false) {
        trackEvent(CHERRY_EVENTS.PAY_CLICKED, {
            ...seen, cherry_term: term, amount_krw: useKakao && kakao ? kakao.firstKrw : plan.priceKrw,
            consents_ready: ready, cherry_gift: gift,
        });
        if (busy) return;
        if (!ready) {
            setError(null);
            return setNotice('필수 항목에 모두 동의해 주세요.');
        }
        if (!signedIn) {
            savePendingPay({
                checkId: target.id, term, code: plan.code, priceKrw: plan.priceKrw, termsVersion: CHERRY_TERMS_VERSION, at: Date.now(),
            });
            return onSignIn?.('pay', term);
        }
        void pay({ term, accepted, useKakao });
    }

    async function pay(chosen: { term: CherryPlanTerm; accepted: Set<CherryConsentId>; resumed?: boolean; useKakao?: boolean }) {
        const choice = offers.options[chosen.term];
        if (submitted.current || !CHERRY_CONSENTS.every(item => chosen.accepted.has(item.id))) return;
        submitted.current = true;
        setBusy(true);
        setError(null);
        setNotice(null);
        const quote = chosen.useKakao ? choice.kakaoPay : undefined;
        const tracked = { concept, cherry_term: chosen.term, amount_krw: quote?.firstKrw ?? choice.priceKrw };
        trackEvent(CHERRY_EVENTS.CHECKOUT_STARTED, { ...tracked, resumed: chosen.resumed === true, cherry_gift: gift });
        try {
            const { status, data } = await postJson('/api/cherry/checkout', {
                targetCheckId: target.id, offerCode: choice.code, expectedAmountKrw: choice.priceKrw, termsVersion: CHERRY_TERMS_VERSION,
                ...(quote ? { kakaoPay: quote } : {}),
                consents: Object.fromEntries(CHERRY_CONSENTS.map(item => [item.id, chosen.accepted.has(item.id)])),
            });
            if (status === 401) return window.location.reload();
            if (data.outcome === 'ready' && quote) {
                if (data.provider !== 'nicepay' || data.amountKrw !== quote.firstKrw) throw new Error('NICEPAY_QUOTE_CHANGED');
                trackEvent(CHERRY_EVENTS.CHECKOUT_REDIRECTED, { ...tracked, payment_provider: 'nicepay' });
                await flushAnalytics();
                return await openNicepay(data, () => {
                    submitted.current = false;
                    setBusy(false);
                    setError('카카오페이 등록을 완료하지 못했어요. 다시 시도해 주세요.');
                });
            }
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
            // Logging in again for the phone number keeps this start, so it goes on once they are back.
            if (!quote && data.outcome === 'phone_required') savePendingPay({
                checkId: target.id, term: chosen.term, code: choice.code, priceKrw: choice.priceKrw, termsVersion: CHERRY_TERMS_VERSION, at: Date.now(),
            });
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
        {gift === 'active' && giftEndsAt !== null && giftPercent !== null
            ? <GiftCountdown endsAt={giftEndsAt} percent={giftPercent} />
            : offers.audience === 'earlybird' && offers.options['1m'].code === 'earlybird_monthly' ? <RegistrationCountdown /> : null}
        <span className="chp-chip"><CherryFace src={target.imagePath} name={target.username} />@{target.username}</span>
        <h1 className="ch-title chp-title">{reservation ? <>사전예약 전용 혜택가로<br />지금 시작할 수 있어요</> : '새 맞팔 알림을 시작할게요'}</h1>
        <div className={`chp-plan ${term === '6m' ? 'chp-plan--premium' : 'chp-plan--light'}`}>
            {term === '6m' ? <span className="chp-ribbon">{reservation ? '사전예약 혜택' : '추천'}</span> : null}
            <div className="chp-seg" role="group" aria-label="구독 기간">
                <button type="button" className={term === '1m' ? 'is-on' : undefined} aria-pressed={term === '1m'} onClick={() => pickTerm('1m')}>1개월</button>
                <button type="button" className={term === '6m' ? 'is-on' : undefined} aria-pressed={term === '6m'} onClick={() => pickTerm('6m')}>
                    6개월{cardPrice(offers.options['6m'], listed).discountPct > 0 ? <> <em>{offers.options['6m'].discountPct}% 할인</em></> : null}
                </button>
            </div>
            <div className="chp-price-block">
                {/* At the list price (regular_*, or the coupon run out) there is nothing to strike through. */}
                {price.discountPct > 0 ? <p className="chp-list"><del>하루 {won.format(price.listDailyKrw)}원</del><span className="chp-pct">{price.discountPct}% 할인</span>
                    {gift === 'active' ? <span className="chp-gift-tag"><GiftIcon />쿠폰 적용</span> : null}</p> : null}
                <div className="chp-price-row">
                    <strong><small>하루 </small>{won.format(price.dailyKrw)}<small className="chp-won">원</small></strong>
                </div>
                <p className="chp-total"><span>{term === '6m' ? '6개월' : '월'}</span>
                    {price.discountPct > 0 ? <><del>₩{won.format(price.listTotalKrw)}</del><i aria-hidden="true">→</i></> : null}
                    <b>₩{won.format(price.totalKrw)}</b></p>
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

        <div className="chp-consents" role="group" aria-label="결제 전 동의">
            <div className="chp-row chp-all">
                <input id="chp-all" type="checkbox" checked={ready} onChange={event => toggleAll(event.target.checked)} />
                <label htmlFor="chp-all" className="chp-text">모두 동의</label>
            </div>
            {CHERRY_CONSENTS.map(item => <div className="chp-row" key={item.id}>
                <input id={`chp-${item.id}`} type="checkbox" checked={accepted.has(item.id)} onChange={event => toggle(item.id, event.target.checked)} />
                <label htmlFor={`chp-${item.id}`} className="chp-text">
                    <span className="chp-req">[필수]</span> {item.label}
                </label>
                {/* The restriction folds too (owner, 2026-12-13): the text opens on a tap, like the other two. */}
                <button type="button" className="chp-view" aria-expanded={open === item.id}
                    aria-controls={`chp-${item.id}-detail`} onClick={() => {
                        if (open !== item.id) trackEvent(CHERRY_EVENTS.PLAN_CONSENT_OPENED, { ...seen, consent: item.id });
                        setOpen(open === item.id ? null : item.id);
                    }}>보기</button>
                {open === item.id ? <div className="chp-detail" id={`chp-${item.id}-detail`}>
                    {item.detail.map(line => <p key={line}>{line}</p>)}
                    {item.id === 'terms'
                        ? <p><Link href="/cherry/terms" target="_blank">이용약관</Link> · <Link href="/cherry/refund" target="_blank">환불 안내</Link></p>
                        : item.id === 'privacy' ? <p><Link href="/cherry/privacy" target="_blank">개인정보처리방침</Link></p> : null}
                </div> : null}
            </div>)}
        </div>

        <div className="chp-pay" ref={payArea}>
            {error ? <p className="ch-error" role="alert">{error}</p> : null}
            {!error && notice ? <p className="ch-error chp-notice" role="alert">{notice}</p> : null}
            {relogin
                ? <div className="ch-kakao"><AuthButtons redirectTo={cherryStartPath(target.id, 'plan', withTerm(term))} promptKakaoLogin kakaoLabel="카카오로 다시 로그인하기" /></div>
                // Before the consents the button looks off but still answers a tap, so the visitor learns what is missing.
                : <button type="button" className="ch-button chp-start" disabled={busy} aria-disabled={!ready} onClick={() => start()}>
                    {busy ? '결제창을 여는 중' : kakao ? '기존 결제수단으로 시작하기' : '체리 시작하기'}
                </button>}
            {kakao && !relogin ? <div className="chp-kakao">
                <p className="ch-note">카카오페이 등록 후 오늘 {won.format(kakao.firstKrw)}원 결제해요.
                    {' '}첫 목록 준비일 기준 매월 기본료 {won.format(kakao.baseKrw)}원
                    {kakao.unitKrw ? `에 지난 이용 기간의 일일 확인에서 수집한 항목 ${won.format(kakao.included)}건 초과분을 건당 ${won.format(kakao.unitKrw)}원씩 더해 최대 ${won.format(kakao.capKrw)}원까지` : '을'} 자동 결제해요.
                    {kakao.firstKrw < kakao.baseKrw ? ' 첫 달 할인 종료 전 내 서비스에서 정가 전환에 동의해야 갱신돼요.' : null}
                    {' '}내 서비스에서 해지하면 남은 기간까지 이용하고 다음 결제는 없어요.</p>
                <button type="button" className="ch-button" disabled={busy} aria-disabled={!ready} onClick={() => start(true)}>
                    카카오페이 정기결제 동의하고 {won.format(kakao.firstKrw)}원 결제
                </button>
            </div> : null}
            {reservation ? null : <ReservationByNumber onClaimed={onOffersChanged} onOpen={() => {
                trackEvent(CHERRY_EVENTS.PLAN_RESERVATION_OPENED, seen);
                // Linking a reservation needs a member: a visitor logs in, and a reserver's price comes with it.
                if (signedIn) return true;
                // This login is for the reservation, not a start tapped earlier.
                clearPendingPay();
                onSignIn?.('reservation', term);
                return false;
            }} />}
        </div>
    </section>;
}
