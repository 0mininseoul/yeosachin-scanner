'use client';

import { useId, useRef, useState } from 'react';
import { CHERRY_WITHDRAWAL_REASON_MAX_LENGTH, CHERRY_WITHDRAWAL_REASONS } from '@/lib/contracts/cherry-withdrawal';
import { CHERRY_CONTACT_EMAIL } from './contact-mail';
import { CherrySheet } from './sheet';
import styles from './withdrawal.module.css';

/** The option that opens the text box. */
const WRITE = '직접 입력';
/** 제출하고 탈퇴하기 opens right where 탈퇴하기 was, so the second tap of a double tap is not an answer. */
const SETTLE_MS = 600;
const ERRORS: Record<string, string> = {
    ACCOUNT_DELETION_AUTH_REQUIRED: '로그인이 풀렸어요. 다시 로그인한 뒤 탈퇴해 주세요.',
    ACCOUNT_DELETION_NOT_ALLOWED: '운영자 계정이나 테스트 계정은 탈퇴할 수 없어요.',
};

/**
 * What the member still has: nothing, nothing running but work left for us (a refund, a Groble plan to cancel), a plan
 * that ends by itself, or one Groble keeps charging for. All but the first keep the contacts for now.
 */
export type CherryWithdrawalPlan = 'none' | 'pending' | 'running' | 'recurring';

/**
 * 회원 탈퇴 in the footer of 내 서비스: a sheet that asks, a second that asks why, then a goodbye. Nothing is deleted before
 * the second is submitted, and an answer is welcome, not required. The same request signs this browser out.
 */
export function CherryWithdrawal({ plan, contactMail }: { plan: CherryWithdrawalPlan; contactMail: string }) {
    const titleId = useId();
    const [open, setOpen] = useState(false);
    const [step, setStep] = useState<'ask' | 'reason' | 'done'>('ask');
    const [busy, setBusy] = useState(false);
    const [picked, setPicked] = useState('');
    const [written, setWritten] = useState('');
    const [error, setError] = useState<string | null>(null);
    const askedAt = useRef(0);

    function askWhy() {
        askedAt.current = Date.now();
        setStep('reason');
    }

    function close() {
        if (busy) return;
        // The page behind still shows a member who is signed out now.
        if (step === 'done') return window.location.replace('/cherry');
        setOpen(false);
        setStep('ask');
        setError(null);
    }

    async function withdraw() {
        if (busy || Date.now() - askedAt.current < SETTLE_MS) return;
        const reason = picked === WRITE ? written.trim() : picked;
        setBusy(true);
        setError(null);
        try {
            const response = await fetch('/api/account/delete', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
                body: JSON.stringify({ confirmation: '탈퇴', ...(reason ? { reason } : {}) }),
            });
            if (response.ok) {
                setStep('done');
            } else {
                const { code } = await response.json().catch(() => ({})) as { code?: string };
                setError(ERRORS[code ?? ''] ?? '탈퇴를 마치지 못했어요. 잠시 뒤 다시 시도해 주세요.');
            }
        } catch {
            setError('인터넷 연결을 확인하고 다시 시도해 주세요.');
        }
        setBusy(false);
    }

    return <>
        <button type="button" onClick={() => setOpen(true)}>회원 탈퇴</button>
        {/* Each step is a sheet of its own: the key moves focus to it, so a screen reader reads the new title. */}
        <CherrySheet key={step} open={open} titleId={titleId} onClose={close}>
            {step === 'done' ? <>
                <h2 id={titleId} className={styles.title}>탈퇴가 완료되었어요.<br />조심히 가세요오....😢</h2>
                <div className={styles.actions}><button type="button" className="ch-button" onClick={close}>확인</button></div>
            </> : step === 'reason' ? <>
                <h2 id={titleId} className={styles.title}>정말요? ㅠㅠ 왜인지 궁금해요..</h2>
                <div className={styles.reason}>
                    <select className={styles.select} aria-label="탈퇴하는 이유" value={picked} disabled={busy} onChange={event => setPicked(event.target.value)}>
                        <option value="">이유를 알려 주세요</option>
                        {[...CHERRY_WITHDRAWAL_REASONS, WRITE].map(reason => <option key={reason} value={reason}>{reason}</option>)}
                    </select>
                    {picked === WRITE ? <textarea className="ch-textarea" aria-label="탈퇴하는 이유 직접 입력" rows={4} placeholder="편하게 적어 주세요"
                        maxLength={CHERRY_WITHDRAWAL_REASON_MAX_LENGTH} value={written} disabled={busy} onChange={event => setWritten(event.target.value)} /> : null}
                </div>
                {error ? <p className={styles.error} role="alert">{error}</p> : null}
                <div className={styles.actions}>
                    <button type="button" className="ch-button" disabled={busy} onClick={withdraw}>{busy ? '탈퇴하는 중' : '제출하고 탈퇴하기'}</button>
                    <button type="button" className="ch-text-button" disabled={busy} onClick={close}>취소</button>
                </div>
            </> : <>
                <h2 id={titleId} className={styles.title}>체리를 탈퇴할까요?</h2>
                <p className={styles.lede}>탈퇴하면 바로 로그아웃되고 되돌릴 수 없어요.</p>
                <ul className={styles.points}>
                    {plan === 'none' || plan === 'pending' ? <li>지금까지 받은 리포트를 다시 볼 수 없어요.</li> : <>
                        <li>남은 이용 기간이 사라지고, 맞팔 알림과 리포트를 더 받을 수 없어요.</li>
                        <li>환불은 자동으로 되지 않아요. 환불을 원하시면 탈퇴하기 전에 <a className={styles.mail} href={contactMail}>{CHERRY_CONTACT_EMAIL}</a>로 먼저 문의해 주세요.</li>
                    </>}
                    {plan === 'none' ? null : <li>{plan === 'recurring' ? '정기결제는 저희가 해지해 드려요. 이름과 연락처는 해지를 마친 뒤에 지워요.'
                        : '이름과 연락처는 남은 처리를 마친 뒤에 지워요.'}</li>}
                </ul>
                <div className={styles.actions}>
                    <button type="button" className="ch-button" onClick={askWhy}>탈퇴하기</button>
                    <button type="button" className="ch-text-button" onClick={close}>취소</button>
                </div>
            </>}
        </CherrySheet>
    </>;
}
