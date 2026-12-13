'use client';

import { Fragment, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { AuthButtons } from '@/components/auth-buttons';
import type { CherryTargetView } from '@/lib/services/cherry/target-checks';
import { Chevron, KakaoMark } from './kakao';
import { CherryFace } from './shell';
import type { CherrySubject } from './start-flow-state';
import styles from './target-result.module.css';

const count = new Intl.NumberFormat('ko-KR');

/** Renders **phrase** from the AI text as bold; nothing else is interpreted. */
function Emphasis({ text }: { text: string }) {
    return <>{text.split(/\*\*(.+?)\*\*/g).map((part, index) =>
        <Fragment key={index}>{index % 2 === 1 ? <b>{part}</b> : part}</Fragment>)}</>;
}

function Profile({ target }: { target: CherryTargetView }) {
    return <div className={styles.profile}>
        <div className={styles.profileTop}>
            <CherryFace src={target.imagePath} name={target.username} />
            <div className={styles.names}>
                <h2>{target.fullName ?? `@${target.username}`}</h2>
                {target.fullName ? <p className={styles.handle}>@{target.username}</p> : null}
                {target.isPrivate ? <span className={styles.badgeLock}>🔒 비공개</span> : null}
            </div>
        </div>
        <dl className={styles.stats}>
            <div><dt>팔로워</dt><dd>{count.format(target.followersCount ?? 0)}</dd></div>
            <div><dt>팔로잉</dt><dd>{count.format(target.followingCount ?? 0)}</dd></div>
            <div><dt>게시물</dt><dd>{count.format(target.postsCount ?? 0)}</dd></div>
        </dl>
    </div>;
}

function Analysis({ analysis }: { analysis: NonNullable<CherryTargetView['analysis']> }) {
    return <section className={styles.analysis} aria-label="계정 분석">
        <div className={styles.analysisHead}><h2>계정 분석</h2><span className={styles.ai}>✦ AI 분석</span></div>
        <div className={styles.persona}><span className={styles.rail} aria-hidden="true" /><h3>{analysis.headline}</h3></div>
        <ol className={styles.ledger}>
            {analysis.points.map((point, index) => <li key={point.label}>
                <div className={styles.row}><span className={styles.n}>{String(index + 1).padStart(2, '0')}</span><span className={styles.cat}>{point.label}</span></div>
                <p><Emphasis text={point.body} /></p>
                {point.label === '알림으로 알 수 있는 것' ? <span className={styles.lock}>
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7.5a5 5 0 0 1 10 0V10" /><rect x="4.5" y="10" width="15" height="11" rx="3" /></svg>
                    맞팔 계정 목록은 구독 후 리포트로 보여드려요
                </span> : null}
            </li>)}
        </ol>
        <p className={styles.aiNote}>공개 프로필과 최근 게시물을 바탕으로 AI가 정리했어요. 사실과 다를 수 있어요.</p>
    </section>;
}

type RequestState = 'idle' | 'sending' | 'done' | 'failed' | 'login';
const REQUEST_TIMEOUT_MS = 15_000;

/** Accounts that cannot be monitored yet, and the wording for each. */
const WAITLIST = {
    private: {
        title: '비공개 계정이에요',
        heading: '비공개 계정은 곧 지원될 예정이에요',
        body: '지금은 공개 계정만 새 맞팔 알림을 받을 수 있어요. 카카오로 로그인해 두면, 비공개 계정 알림이 준비됐을 때 카카오톡으로 가장 먼저 알려드릴게요.',
        done: '비공개 계정 알림이 준비되면 카카오톡으로 가장 먼저 알려드릴게요.',
    },
    too_large: {
        title: '팔로워·팔로잉이 많은 계정이에요',
        heading: '2,000명이 넘는 계정은 곧 지원될 예정이에요',
        body: '지금은 팔로워와 팔로잉을 합쳐 2,000명까지만 새 맞팔 알림을 받을 수 있어요. 카카오로 로그인해 두면, 이 계정 알림이 준비됐을 때 카카오톡으로 가장 먼저 알려드릴게요.',
        done: '2,000명이 넘는 계정 알림이 준비되면 카카오톡으로 가장 먼저 알려드릴게요.',
    },
} as const;
type WaitlistKind = keyof typeof WAITLIST;

/** Keeps a tap inside the console's copy of the screen from reaching the real button under it. */
function swallow(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
}

/**
 * Private and too-large accounts are not monitored yet: a signed-in member leaves a request to hear when they are.
 * In `preview` the buttons look the same but send nothing, and the post-login request never fires.
 */
function WaitlistRequest({ target, signedIn, kind, preview }: { target: CherryTargetView; signedIn: boolean; kind: WaitlistKind; preview: boolean }) {
    const [state, setState] = useState<RequestState>(signedIn ? 'idle' : 'login');
    const started = useRef(false);
    const send = useCallback(async () => {
        if (preview || started.current) return;
        started.current = true;
        setState('sending');
        let next: RequestState = 'failed';
        try {
            const response = await fetch('/api/cherry/private-requests', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
                body: JSON.stringify({ targetCheckId: target.id }),
                // A stalled network must not leave the button busy for good.
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            next = response.ok ? 'done' : response.status === 401 ? 'login' : 'failed';
        } catch {
            next = 'failed';
        }
        started.current = next === 'done';
        setState(next);
    }, [preview, target.id]);

    // Coming back from the Kakao login this button sent the member to, the request is saved without a second tap.
    useEffect(() => {
        if (preview || !signedIn || new URLSearchParams(window.location.search).get('step') !== 'private') return;
        const timer = setTimeout(() => void send(), 0);
        return () => clearTimeout(timer);
    }, [preview, send, signedIn]);

    if (state === 'done') {
        return <div className={styles.requested} role="status">
            <strong>알림 신청을 받았어요</strong>
            <p>{WAITLIST[kind].done}</p>
        </div>;
    }
    if (state === 'login') {
        return <div className={styles.kakao} onClickCapture={preview ? swallow : undefined}>
            <AuthButtons redirectTo={`/cherry/start?check=${target.id}&step=private`} kakaoLabel="카카오 로그인하고 알림 받기" />
        </div>;
    }
    return <>
        <button type="button" className={`ch-button ${styles.kakaoButton}`} disabled={state === 'sending'} onClick={preview ? undefined : () => void send()}>
            <KakaoMark className={styles.kakaoMark} />카카오 로그인하고 알림 받기
        </button>
        {state === 'failed' ? <p className={`ch-error ${styles.requestError}`} role="alert">신청하지 못했어요. 잠시 뒤 다시 시도해 주세요.</p> : null}
    </>;
}

/** The start page acts on the buttons; the console's copy (`preview`) renders them and nothing more. */
type ResultActions =
    | { preview?: false; onNotify: () => void; onRestart: () => void }
    | { preview: true; onNotify?: never; onRestart?: never };

/**
 * The free lookup's result for an account that was found: `ok` (public), `private` or `too_large`.
 * Other results (not found, too small, blocked, ...) keep start-flow's own messages and never come here.
 */
/**
 * "남친이 맞나요?" (owner, 2026-12-13): when the AI found a registrable public account more likely not a man's, the
 * visitor confirms it before the result. Yes opens the result; no goes back to the form to type another ID.
 */
export function CherryGenderConfirm({ target, subject, onConfirm, onReject }: {
    target: CherryTargetView; subject: CherrySubject; onConfirm: () => void; onReject: () => void;
}) {
    return <div className={styles.result}>
        <section className={styles.found}>
            <span className={`${styles.eyebrow} ${styles.eyebrowAsk}`}>한 번만 확인할게요</span>
            <h1 className="ch-title">{subject}이 맞나요?</h1>
            <p className={`ch-lead ${styles.askLead}`}>프로필과 게시물로 보면 남성이 아닐 수도 있어 보여요. 입력한 계정이 {subject} 계정이 맞는지 확인해 주세요.</p>
        </section>
        <Profile target={target} />
        <div className={styles.askActions}>
            <button type="button" className="ch-button" onClick={onConfirm}>네, {subject}이 맞아요</button>
            <button type="button" className="ch-button ch-button--quiet" onClick={onReject}>아니에요, 다시 입력할게요</button>
        </div>
    </div>;
}

export function CherryTargetResult({ target, subject, signedIn, reservationVerified, preview = false, onNotify, onRestart }: {
    target: CherryTargetView; subject: CherrySubject;
    signedIn: boolean; reservationVerified: boolean;
} & ResultActions) {
    const again = <button type="button" className={`ch-text-button ${styles.again}`} onClick={onRestart}>이 계정이 아니에요</button>;
    const waitlist: WaitlistKind | null = target.isPrivate ? 'private' : target.result === 'too_large' ? 'too_large' : null;
    if (waitlist) {
        const copy = WAITLIST[waitlist];
        return <div className={styles.result}>
            <section className={styles.found}>
                <span className={styles.eyebrow}>✓ 프로필 확인 완료</span>
                <h1 className="ch-title">{copy.title}</h1>
            </section>
            <Profile target={target} />
            {again}
            <section className={styles.private}>
                <h3>{copy.heading}</h3>
                <p>{copy.body}</p>
                <WaitlistRequest target={target} signedIn={signedIn} kind={waitlist} preview={preview} />
                {reservationVerified
                    ? <p className={styles.resvDone}>사전예약 혜택이 확인됐어요</p>
                    : <details className={styles.resv}>
                        <summary>혹시 사전예약자이신가요?<Chevron className={styles.chevron} /></summary>
                        <div className={styles.resvA}>
                            <b>사전예약 혜택은 <em>2027년 11월 30일까지</em> 그대로 남아 있어요.</b>
                            <p>지금 등록하지 않아도 괜찮아요. 사전예약한 번호의 카카오 계정으로 로그인하면 자동으로 확인돼요.</p>
                        </div>
                    </details>}
            </section>
        </div>;
    }
    return <div className={styles.result}>
        <section className={styles.found}>
            <span className={styles.eyebrow}>✓ 프로필 확인 완료</span>
            <h1 className="ch-title">{subject} 계정을 찾았어요!</h1>
        </section>
        <Profile target={target} />
        {again}
        {target.analysis ? <Analysis analysis={target.analysis} /> : null}
        <div className={styles.sticky}>
            <button type="button" className={`ch-button ${styles.cta}`} onClick={onNotify}>새 맞팔 알림 받기</button>
            <p className={styles.safeNote}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5.5c0 4.2 2.9 7.9 7 9.5 4.1-1.6 7-5.3 7-9.5V6l-7-3Z" /><path d="m9 12 2.2 2.2L15.5 10" /></svg>
                이 계정에는 아무 알림도 가지 않아요
            </p>
        </div>
    </div>;
}
