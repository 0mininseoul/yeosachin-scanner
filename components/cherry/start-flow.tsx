'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CHERRY_EVENTS, trackEvent } from '@/lib/services/analytics';
import { cherryConceptFor, trackCherryOnce } from '@/lib/services/cherry-funnel-analytics';
import type { CherryPlanOffers, CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';
import type { CherryTargetView } from '@/lib/services/cherry/target-checks';
import { cherryAttribution, cherryAttributionCookie } from '@/public/cherry/attribution.mjs';
import { cherryEntryCookieFor, cherryEntryFromVisit, readCherryEntryCookie } from '@/public/cherry/entry-source.mjs';
import { CherryLoginSheet } from './login-sheet';
import { CherryLookupForm } from './lookup-form';
import { cherryGiftPercent, cherryGiftState, readCherryGiftStart, startCherryGift, CHERRY_GIFT_WINDOW_MS } from './gift-coupon';
import { CherryGiftModal } from './gift-modal';
import { clearPendingPay } from './pending-pay';
import { CherryPlanCard } from './plan-card';
import { CherryMascot } from './shell';
import {
    CHERRY_RESULT_MESSAGES, cherryLookupShowsAccount, cherryResultMessage, cherryStartIsReturn, cherryStartPath, cherryTypedHandle,
    type CherryStartStep, type CherrySubject,
} from './start-flow-state';
import styles from './start-flow.module.css';
import { CherryGenderConfirm, CherryTargetResult } from './target-result';

const POLL_MS = 1500;
const POLL_LIMIT_MS = 120_000;
const EXPIRED = '계정 확인 시간이 지났어요. 아이디를 다시 입력해 주세요.';

const CHECK_STEPS = ['계정 찾기', '공개 여부 확인', '팔로워·팔로잉 규모 확인', '최근 게시물 살펴보기', 'AI 분석 정리하기'];
/** A lookup usually takes 20 to 30 seconds; the bar and steps pace themselves to that. */
const STEP_SECONDS = 5;

async function postJson(url: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    const response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
    });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, unknown> };
}

function currentQuery(): URLSearchParams {
    return new URLSearchParams(window.location.search);
}

/** Mockup 02. The lookup reports no stages, so the steps advance on time alone and never claim a result. */
function CheckingProfile({ username }: { username: string | null }) {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        const timer = setInterval(() => setSeconds(value => value + 1), 1000);
        return () => clearInterval(timer);
    }, []);
    const current = Math.min(CHECK_STEPS.length - 1, Math.floor(seconds / STEP_SECONDS));
    const progress = Math.min(92, Math.round(8 + seconds * 3.2));
    return <section className={styles.load} aria-live="polite">
        <CherryMascot moving />
        {username ? <span className={styles.chip}>@{username}</span> : null}
        <h1 className="ch-title">프로필을 확인하고 있어요</h1>
        <p className="ch-lead">보통 30초 안에 끝나요.<br />화면을 나갔다 와도 돼요. 확인은 계속 하고 있을게요.<br />이 계정에는 아무 알림도 가지 않아요.</p>
        <div className={styles.bar} role="progressbar" aria-label="프로필 확인 진행" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
            <span style={{ width: `${progress}%` }} />
        </div>
        <ol className={styles.ticks}>
            {CHECK_STEPS.map((label, index) => index < current
                ? <li key={label}><span className={styles.dot} aria-hidden="true">✓</span>{label}<small>완료</small></li>
                : index === current
                    ? <li key={label}><span className={`${styles.dot} ${styles.run}`} aria-hidden="true" />{label}<small>확인 중</small></li>
                    : <li key={label} className={styles.waiting}><span className={`${styles.dot} ${styles.wait}`} aria-hidden="true" />{label}</li>)}
        </ol>
        <p className={styles.safe}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7.5a5 5 0 0 1 10 0V10" /><rect x="4.5" y="10" width="15" height="11" rx="3" /><path d="M12 14.5v2.5" /></svg>
            <span>로그인하거나 팔로우하지 않아요. 누구나 볼 수 있는 공개 프로필만 확인해요.</span>
        </p>
    </section>;
}

/**
 * The free check and the way into a subscription (design §3): ID → profile check → result → subscription card.
 * Since 2026-12-10 a visitor sees the card signed out; Kakao login comes at 체리 시작하기 and returns here with
 * `step=plan`, where the card picks the waiting start back up.
 */
export function CherryStartFlow({
    signedIn, salesOpen, offers, email, initialCheckId, initialUsername, initialStep, initialTerm, paymentFailed, subject,
}: {
    signedIn: boolean; salesOpen: boolean; offers: CherryPlanOffers | null; email: string | null;
    initialCheckId: string | null; initialUsername: string | null; initialStep: CherryStartStep | null;
    initialTerm: CherryPlanTerm; paymentFailed: boolean; subject: CherrySubject;
}) {
    const router = useRouter();
    const [username, setUsername] = useState(initialUsername ?? '');
    const [checkId, setCheckId] = useState(initialCheckId);
    const [checking, setChecking] = useState<string | null>(initialUsername ? cherryTypedHandle(initialUsername) : null);
    const [target, setTarget] = useState<CherryTargetView | null>(null);
    // Kakao login and a failed payment both come back to this account's card.
    const [planOpen, setPlanOpen] = useState(initialStep === 'plan' || paymentFailed);
    const [sheetOpen, setSheetOpen] = useState(false);
    // The term the card had when it asked for login, so the card comes back on it.
    const [sheetTerm, setSheetTerm] = useState<CherryPlanTerm>(initialTerm);
    const [error, setError] = useState<string | null>(paymentFailed ? '결제가 완료되지 않았어요. 다시 시도하거나 다른 카드를 사용해 주세요.' : null);
    const [busy, setBusy] = useState(Boolean(salesOpen && !initialCheckId && initialUsername?.trim()));
    const autoStarted = useRef(false);
    const concept = cherryConceptFor(subject);
    // The gift box, open from the first 새 맞팔 알림 받기 of this browser until its clock lands on the card.
    const [giftEndsAt, setGiftEndsAt] = useState<number | null>(null);
    const giftPercent = cherryGiftPercent(offers);
    // The lookup whose "남친이 맞나요?" the visitor answered yes on this page; its result shows from then on.
    const [genderConfirmedId, setGenderConfirmedId] = useState<string | null>(null);

    // A link into this screen may carry the visit itself (?v= or utm_source=) instead of the landing cookie.
    // The landing's own form (`username`) already recorded the visit, perhaps by source, so it is left alone.
    useEffect(() => {
        const query = currentQuery();
        // Where the visit came from, for the console's lookup list. The landing usually set it already, and the
        // first visit that says something stays; a link straight into this screen sets it here. Coming back to an
        // account card from Kakao login or a payment page (`check`, `step`, `pay`) is not a new visit.
        if (!cherryStartIsReturn(query)) {
            try {
                const entry = cherryEntryFromVisit({ search: window.location.search, referrer: document.referrer, arm: query.get('v') });
                const line = cherryEntryCookieFor(readCherryEntryCookie(document.cookie), entry, window.location.hostname);
                if (line) document.cookie = line;
            } catch {
                // Bookkeeping only.
            }
        }
        if (query.has('username')) return;
        const attribution = cherryAttribution({ variant: query.get('v'), source: query.get('utm_source') });
        if (!attribution) return;
        try {
            document.cookie = cherryAttributionCookie(attribution, window.location.hostname);
        } catch {
            // A blocked cookie only loses the attribution.
        }
    }, []);

    const restart = useCallback((message: string | null = null) => {
        setCheckId(null);
        setTarget(null);
        setChecking(null);
        setPlanOpen(false);
        setSheetOpen(false);
        setError(message);
        window.history.replaceState(null, '', cherryStartPath(null, null, currentQuery()));
    }, []);

    useEffect(() => {
        if (!checkId || target?.status === 'done') return;
        const controller = new AbortController();
        const startedAt = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
            try {
                const response = await fetch(`/api/cherry/target-checks/${checkId}`, { cache: 'no-store', signal: controller.signal });
                if (response.status === 404) {
                    trackCherryOnce(CHERRY_EVENTS.LOOKUP_COMPLETED, checkId, { concept, lookup_result: 'expired' });
                    return restart(EXPIRED);
                }
                if (response.ok) {
                    const view = await response.json() as CherryTargetView;
                    if (view.status === 'done') {
                        trackCherryOnce(CHERRY_EVENTS.LOOKUP_COMPLETED, checkId, { concept, lookup_result: view.result ?? 'unavailable' });
                        return setTarget(view);
                    }
                    setChecking(view.username);
                }
            } catch {
                if (controller.signal.aborted) return;
            }
            if (Date.now() - startedAt > POLL_LIMIT_MS) {
                trackCherryOnce(CHERRY_EVENTS.LOOKUP_COMPLETED, checkId, { concept, lookup_result: 'timeout' });
                return restart(CHERRY_RESULT_MESSAGES.unavailable);
            }
            timer = setTimeout(poll, POLL_MS);
        };
        void poll();
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [checkId, concept, restart, target]);

    /** `trigger`: the landing's hand-off (`?username=`) or an ID typed on this screen. */
    const findAccount = useCallback(async (input: string, trigger: 'landing' | 'start') => {
        setBusy(true);
        setError(null);
        setChecking(cherryTypedHandle(input));
        try {
            const { status, data } = await postJson('/api/cherry/target-checks', { username: input });
            if (status === 200 && typeof data.id === 'string') {
                trackCherryOnce(CHERRY_EVENTS.LOOKUP_STARTED, data.id, { concept, trigger });
                setTarget(null);
                setCheckId(data.id);
                return window.history.replaceState(null, '', cherryStartPath(data.id, null, currentQuery()));
            }
            // A failed lookup must not repeat on reload and spend the day's checks.
            window.history.replaceState(null, '', cherryStartPath(null, null, currentQuery()));
            setChecking(null);
            trackEvent(CHERRY_EVENTS.LOOKUP_COMPLETED, {
                concept, lookup_result: status === 400 ? 'invalid' : status === 429 ? 'limited' : status === 403 ? 'closed' : 'unavailable',
            });
            setError(status === 400 ? '인스타그램 아이디를 다시 확인해 주세요. 영문, 숫자, 마침표, 밑줄만 쓸 수 있어요.'
                : status === 429 ? '오늘 확인할 수 있는 횟수를 모두 썼어요. 내일 다시 시도해 주세요.'
                    : CHERRY_RESULT_MESSAGES.unavailable);
        } catch {
            window.history.replaceState(null, '', cherryStartPath(null, null, currentQuery()));
            setChecking(null);
            trackEvent(CHERRY_EVENTS.LOOKUP_COMPLETED, { concept, lookup_result: 'network' });
            setError('인터넷 연결을 확인하고 다시 시도해 주세요.');
        } finally {
            setBusy(false);
        }
    }, [concept]);

    // The landing's form sends the ID here (`?username=`), so the check starts without a second tap.
    useEffect(() => {
        if (autoStarted.current || !salesOpen || initialCheckId || !initialUsername?.trim()) return;
        autoStarted.current = true;
        void findAccount(initialUsername, 'landing');
    }, [findAccount, initialCheckId, initialUsername, salesOpen]);

    // The card renders only while sales are open; the closed screen replaces it.
    const planShown = Boolean(salesOpen && planOpen && target?.result === 'ok' && offers);
    useEffect(() => {
        if (!planShown || !target) return;
        const started = readCherryGiftStart();
        const gift = cherryGiftState(started === null ? null : started + CHERRY_GIFT_WINDOW_MS, giftPercent, Date.now());
        trackCherryOnce(CHERRY_EVENTS.PLAN_VIEWED, target.id, { concept, signed_in: signedIn, cherry_gift: gift });
    }, [concept, giftPercent, planShown, signedIn, target]);

    const openPlan = useCallback((id: string) => {
        setPlanOpen(true);
        window.history.replaceState(null, '', cherryStartPath(id, 'plan', currentQuery()));
        window.scrollTo(0, 0);
    }, []);

    function notify() {
        if (!target) return;
        trackEvent(CHERRY_EVENTS.NOTIFY_CLICKED, { concept, signed_in: signedIn });
        // The first time in this browser the gift box comes first; after that the card shows its clock as it stands.
        if (giftPercent !== null && target.result === 'ok') {
            const { endsAt, fresh } = startCherryGift();
            if (fresh) {
                trackEvent(CHERRY_EVENTS.GIFT_SHOWN, { concept, signed_in: signedIn });
                return setGiftEndsAt(endsAt);
            }
        }
        openPlan(target.id);
    }

    const giftId = target?.id ?? null;
    const claimGift = useCallback(() => {
        trackEvent(CHERRY_EVENTS.GIFT_CLAIMED, { concept, signed_in: signedIn });
        if (giftId) openPlan(giftId);
    }, [concept, giftId, openPlan, signedIn]);
    const closeGift = useCallback(() => setGiftEndsAt(null), []);
    const giftModal = giftEndsAt !== null && giftPercent !== null && offers
        ? <CherryGiftModal percent={giftPercent} endsAt={giftEndsAt} onClaim={claimGift} onClosed={closeGift} />
        : null;

    const asksGender = Boolean(target?.askGender && !planOpen && genderConfirmedId !== target.id);
    const askedId = asksGender ? target?.id ?? null : null;
    useEffect(() => {
        if (askedId) trackCherryOnce(CHERRY_EVENTS.GENDER_CONFIRM_SHOWN, askedId, { concept });
    }, [askedId, concept]);
    const answerGender = (id: string, answer: 'confirmed' | 'rejected') => {
        trackEvent(CHERRY_EVENTS.GENDER_CONFIRM_ANSWERED, { concept, gender_answer: answer });
        // Kept for the console only; the screen moves on whether or not it is saved.
        void fetch(`/api/cherry/target-checks/${id}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ genderAnswer: answer }), keepalive: true,
        }).catch(() => undefined);
        if (answer === 'confirmed') setGenderConfirmedId(id);
        else restart();
    };

    // The gift box sits beside every screen in one place, so it lives on while the result gives way to the card.
    const screen = (): ReactNode => {
        if (!salesOpen) {
            return <>
                <h1 className="ch-title">지금은 신규 등록을 받지 않고 있어요</h1>
                <p className="ch-lead">등록이 열리면 이 화면에서 바로 시작할 수 있어요.</p>
                <div className="ch-form"><Link className="ch-button" href="/cherry" prefetch={false}>체리 소개 보기</Link></div>
            </>;
        }

        // From the tap (or the landing's hand-off) until the lookup is done.
        if ((checkId && !target) || (!checkId && busy && checking)) return <CheckingProfile username={checking} />;

        // Private and too-large accounts show their profile with a request to hear when they can be monitored.
        if (target && cherryLookupShowsAccount(target)) {
            if (planOpen && target.result === 'ok') {
                const again = <button type="button" className="ch-text-button" onClick={() => restart()}>다른 계정 확인하기</button>;
                if (!offers) {
                    return <>
                        <h1 className="ch-title">요금 정보를 불러오지 못했어요</h1>
                        <p className="ch-lead">잠시 뒤 다시 시도해 주세요.</p>
                        <div className="ch-form"><button type="button" className="ch-button" onClick={() => router.refresh()}>다시 시도하기</button></div>
                        {again}
                    </>;
                }
                // Login comes back to this card on the term it was showing.
                const from = typeof window === 'undefined' ? new URLSearchParams() : currentQuery();
                from.set('plan', sheetTerm);
                // A failed payment's notice belongs to that attempt; it goes once the card is used again.
                return <div onClickCapture={() => setError(null)}>
                    {error ? <p className="ch-error" role="alert">{error}</p> : null}
                    <CherryPlanCard offers={offers} initialTerm={initialTerm} email={email} concept={concept} signedIn={signedIn}
                        target={{ id: target.id, username: target.username, imagePath: target.imagePath }}
                        onOffersChanged={() => router.refresh()}
                        onSignIn={(reason, term) => {
                            trackEvent(CHERRY_EVENTS.LOGIN_SHEET_OPENED, { concept, reason });
                            setSheetTerm(term);
                            setSheetOpen(true);
                        }} />
                    <p className="chp-again">{again}</p>
                    <CherryLoginSheet open={sheetOpen} target={{ username: target.username, imagePath: target.imagePath }}
                        redirectTo={cherryStartPath(target.id, 'plan', from)} onClose={() => {
                            // Closing the login drops the start it was asked for; tapping again saves a new one.
                            clearPendingPay();
                            setSheetOpen(false);
                        }} />
                </div>;
            }
            if (asksGender) {
                return <CherryGenderConfirm target={target} subject={subject}
                    onConfirm={() => answerGender(target.id, 'confirmed')} onReject={() => answerGender(target.id, 'rejected')} />;
            }
            return <CherryTargetResult target={target} subject={subject} signedIn={signedIn}
                reservationVerified={offers?.audience === 'reservation'} onNotify={notify} onRestart={() => restart()} />;
        }

        const problem = target?.result ? cherryResultMessage(target.result) : null;
        return <CherryLookupForm subject={subject} username={username} message={error || problem} notFound={!error && target?.result === 'not_found'} busy={busy}
            onUsernameChange={setUsername} onSubmit={() => { if (!busy) void findAccount(username, 'start'); }} />;
    };
    return <>{screen()}{giftModal}</>;
}
