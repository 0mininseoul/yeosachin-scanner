'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CherryPlanOffers, CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';
import type { CherryTargetView } from '@/lib/services/cherry/target-checks';
import { cherryAttribution, cherryAttributionCookie } from '@/public/cherry/attribution.mjs';
import { CherryLoginSheet } from './login-sheet';
import { CherryPlanCard } from './plan-card';
import { cherryStartPath, cherryTypedHandle, type CherryStartStep, type CherrySubject } from './start-flow-state';
import styles from './start-flow.module.css';
import { CherryTargetResult } from './target-result';

const POLL_MS = 1500;
const POLL_LIMIT_MS = 120_000;
const EXPIRED = '계정 확인 시간이 지났어요. 아이디를 다시 입력해 주세요.';

const RESULT_MESSAGES: Record<string, string> = {
    not_found: '찾을 수 없는 아이디예요. 철자를 다시 확인해 주세요.',
    too_large: '팔로워와 팔로잉을 합쳐 1,500명이 넘는 계정은 아직 등록할 수 없어요.',
    too_small: '맞팔을 확인하기에는 팔로워와 팔로잉이 너무 적어요.',
    verified: '인증 배지가 있는 계정은 목록을 끝까지 확인할 수 없어 등록할 수 없어요.',
    blocked: '등록할 수 없는 계정이에요.',
    unavailable: '지금은 계정을 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.',
};

const CHECK_STEPS = ['계정 찾기', '공개 여부 확인', '팔로워·팔로잉 규모 확인', '최근 활동 살펴보기'];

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
    const current = Math.min(CHECK_STEPS.length - 1, Math.floor(seconds / 3));
    const progress = Math.min(92, 12 + seconds * 7);
    const initial = username ? username.slice(0, 1).toUpperCase() : '';
    return <section className={styles.load} aria-live="polite">
        <div className="ch-pair">
            <svg viewBox="0 0 188 150" aria-hidden="true">
                <path d="M42 70C46 40 76 14 108 10M146 56C144 36 130 18 108 10" fill="none" stroke="#5c7a3a" strokeWidth="5" strokeLinecap="round" />
                <path d="M108 10c14-12 34-11 48 0-14 9-33 11-48 0Z" fill="#7a9a4b" />
            </svg>
            <span className={`ch-face ${styles.pulse}`} aria-hidden="true">{initial}</span>
            <span className="ch-face ch-face--open" aria-hidden="true">?</span>
        </div>
        {username ? <span className={styles.chip}><span className="ch-face" aria-hidden="true">{initial}</span>@{username}</span> : null}
        <h1 className="ch-title">프로필을 확인하고 있어요</h1>
        <p className="ch-lead">보통 10초 안에 끝나요.<br />이 계정에는 아무 알림도 가지 않아요.</p>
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
 * The free check and the way into a subscription (design §3): ID → profile check → result →
 * (Kakao login sheet) → subscription card. Kakao login comes back here with `step=plan`.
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
    // Kakao login and a failed Groble payment both come back to this account's card.
    const [planOpen, setPlanOpen] = useState(signedIn && (initialStep === 'plan' || paymentFailed));
    const [sheetOpen, setSheetOpen] = useState(false);
    const [error, setError] = useState<string | null>(paymentFailed ? '결제가 완료되지 않았어요. 다시 시도하거나 다른 카드를 사용해 주세요.' : null);
    const [busy, setBusy] = useState(Boolean(salesOpen && !initialCheckId && initialUsername?.trim()));
    const autoStarted = useRef(false);

    // A link into this screen may carry the visit itself (?v= or utm_source=) instead of the landing cookie.
    // The landing's own form (`username`) already recorded the visit, perhaps by source, so it is left alone.
    useEffect(() => {
        const query = currentQuery();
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
                if (response.status === 404) return restart(EXPIRED);
                if (response.ok) {
                    const view = await response.json() as CherryTargetView;
                    if (view.status === 'done') return setTarget(view);
                    setChecking(view.username);
                }
            } catch {
                if (controller.signal.aborted) return;
            }
            if (Date.now() - startedAt > POLL_LIMIT_MS) return restart(RESULT_MESSAGES.unavailable);
            timer = setTimeout(poll, POLL_MS);
        };
        void poll();
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [checkId, restart, target]);

    const findAccount = useCallback(async (input: string) => {
        setBusy(true);
        setError(null);
        setChecking(cherryTypedHandle(input));
        try {
            const { status, data } = await postJson('/api/cherry/target-checks', { username: input });
            if (status === 200 && typeof data.id === 'string') {
                setTarget(null);
                setCheckId(data.id);
                return window.history.replaceState(null, '', cherryStartPath(data.id, null, currentQuery()));
            }
            // A failed lookup must not repeat on reload and spend the day's checks.
            window.history.replaceState(null, '', cherryStartPath(null, null, currentQuery()));
            setChecking(null);
            setError(status === 400 ? '인스타그램 아이디를 다시 확인해 주세요. 영문, 숫자, 마침표, 밑줄만 쓸 수 있어요.'
                : status === 429 ? '오늘 확인할 수 있는 횟수를 모두 썼어요. 내일 다시 시도해 주세요.'
                    : RESULT_MESSAGES.unavailable);
        } catch {
            window.history.replaceState(null, '', cherryStartPath(null, null, currentQuery()));
            setChecking(null);
            setError('인터넷 연결을 확인하고 다시 시도해 주세요.');
        } finally {
            setBusy(false);
        }
    }, []);

    // The landing's form sends the ID here (`?username=`), so the check starts without a second tap.
    useEffect(() => {
        if (autoStarted.current || !salesOpen || initialCheckId || !initialUsername?.trim()) return;
        autoStarted.current = true;
        void findAccount(initialUsername);
    }, [findAccount, initialCheckId, initialUsername, salesOpen]);

    function notify() {
        if (!target) return;
        if (!signedIn) return setSheetOpen(true);
        setPlanOpen(true);
        window.history.replaceState(null, '', cherryStartPath(target.id, 'plan', currentQuery()));
        window.scrollTo(0, 0);
    }

    if (!salesOpen) {
        return <>
            <h1 className="ch-title">지금은 신규 등록을 받지 않고 있어요</h1>
            <p className="ch-lead">등록이 열리면 이 화면에서 바로 시작할 수 있어요.</p>
            <div className="ch-form"><Link className="ch-button" href="/cherry" prefetch={false}>체리 소개 보기</Link></div>
        </>;
    }

    // From the tap (or the landing's hand-off) until the lookup is done.
    if ((checkId && !target) || (!checkId && busy && checking)) return <CheckingProfile username={checking} />;

    if (target && (target.result === 'ok' || target.isPrivate)) {
        if (planOpen && signedIn && target.result === 'ok') {
            const again = <button type="button" className="ch-text-button" onClick={() => restart()}>다른 계정 확인하기</button>;
            if (!offers) {
                return <>
                    <h1 className="ch-title">요금 정보를 불러오지 못했어요</h1>
                    <p className="ch-lead">잠시 뒤 다시 시도해 주세요.</p>
                    <div className="ch-form"><button type="button" className="ch-button" onClick={() => router.refresh()}>다시 시도하기</button></div>
                    {again}
                </>;
            }
            // A failed payment's notice belongs to that attempt; it goes once the card is used again.
            return <div onClickCapture={() => setError(null)}>
                {error ? <p className="ch-error" role="alert">{error}</p> : null}
                <CherryPlanCard offers={offers} initialTerm={initialTerm} email={email}
                    target={{ id: target.id, username: target.username, imagePath: target.imagePath }}
                    onOffersChanged={() => router.refresh()} />
                {again}
            </div>;
        }
        const returnTo = typeof window === 'undefined' ? cherryStartPath(target.id, 'plan') : cherryStartPath(target.id, 'plan', currentQuery());
        return <>
            <CherryTargetResult target={target} subject={subject} signedIn={signedIn}
                reservationVerified={offers?.audience === 'reservation'} onNotify={notify} onRestart={() => restart()} />
            <CherryLoginSheet open={sheetOpen} target={{ username: target.username, imagePath: target.imagePath }}
                redirectTo={returnTo} onClose={() => setSheetOpen(false)} />
        </>;
    }

    const problem = target?.result ? RESULT_MESSAGES[target.result] ?? RESULT_MESSAGES.unavailable : null;
    return <>
        <h1 className="ch-title">{subject} 인스타 아이디를 알려주세요</h1>
        <form className="ch-form" onSubmit={event => { event.preventDefault(); if (!busy) void findAccount(username); }}>
            <div className="ch-field">
                <label htmlFor="ch-username">{subject} 인스타그램 아이디</label>
                <div className="ch-input">
                    <span aria-hidden="true">@</span>
                    <input id="ch-username" name="username" value={username} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                        autoComplete="off" inputMode="text" maxLength={120} placeholder="아이디 또는 프로필 링크" required
                        onChange={event => setUsername(event.target.value)} data-amp-mask />
                </div>
            </div>
            {error || problem ? <p className="ch-error" role="alert">{error ?? problem}</p> : null}
            <button type="submit" className="ch-button" disabled={busy || username.trim() === ''}>{busy ? '확인 요청 중' : '계정 확인하기'}</button>
        </form>
        <ul className="ch-facts">
            <li>공개 계정만 등록할 수 있어요.</li>
            <li>팔로워와 팔로잉을 합쳐 1,500명까지 확인해요.</li>
            <li>확인하는 계정에 로그인하거나 알림을 보내지 않아요.</li>
        </ul>
    </>;
}
