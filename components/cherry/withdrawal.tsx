'use client';

import { useId, useState } from 'react';
import { CherrySheet } from './sheet';
import styles from './withdrawal.module.css';

const CONTACT = 'contact@ascentum.co.kr';
const ERRORS: Record<string, string> = {
    ACCOUNT_DELETION_AUTH_REQUIRED: '로그인이 풀렸어요. 다시 로그인한 뒤 탈퇴해 주세요.',
    ACCOUNT_DELETION_NOT_ALLOWED: '운영자 계정이나 테스트 계정은 탈퇴할 수 없어요.',
};

/**
 * What the member still has: nothing, nothing running but work left for us (a refund, a Groble plan to cancel), a plan
 * that ends by itself, or one Groble keeps charging for. All but the first keep the contacts for now.
 */
export type CherryWithdrawalPlan = 'none' | 'pending' | 'running' | 'recurring';

/** 회원 탈퇴 in the footer of 내 서비스. Once the account is gone this browser is signed out by the same answer. */
export function CherryWithdrawal({ plan }: { plan: CherryWithdrawalPlan }) {
    const titleId = useId();
    const [open, setOpen] = useState(false);
    const [state, setState] = useState<'ask' | 'busy' | 'done'>('ask');
    const [error, setError] = useState<string | null>(null);

    function close() {
        if (state === 'busy') return;
        // The page behind still shows a member who is signed out now.
        if (state === 'done') return window.location.replace('/cherry');
        setOpen(false);
        setError(null);
    }

    async function withdraw() {
        if (state !== 'ask') return;
        setState('busy');
        setError(null);
        try {
            const response = await fetch('/api/account/delete', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: '탈퇴' }), cache: 'no-store',
            });
            if (response.ok) return setState('done');
            const { code } = await response.json().catch(() => ({})) as { code?: string };
            setError(ERRORS[code ?? ''] ?? '탈퇴를 마치지 못했어요. 잠시 뒤 다시 시도해 주세요.');
        } catch {
            setError('인터넷 연결을 확인하고 다시 시도해 주세요.');
        }
        setState('ask');
    }

    return <>
        <button type="button" onClick={() => setOpen(true)}>회원 탈퇴</button>
        <CherrySheet open={open} titleId={titleId} onClose={close}>
            {state === 'done' ? <>
                <h2 id={titleId} className={styles.title}>탈퇴했어요</h2>
                <p className={styles.lede} role="status">로그아웃도 함께 했어요. 그동안 체리를 이용해 주셔서 고마워요.</p>
                <div className={styles.actions}><button type="button" className="ch-button" onClick={close}>확인</button></div>
            </> : <>
                <h2 id={titleId} className={styles.title}>체리를 탈퇴할까요?</h2>
                <p className={styles.lede}>탈퇴하면 바로 로그아웃되고 되돌릴 수 없어요.</p>
                <ul className={styles.points}>
                    {plan === 'none' || plan === 'pending' ? <li>지금까지 받은 리포트를 다시 볼 수 없어요.</li> : <>
                        <li>남은 이용 기간이 사라지고, 맞팔 알림과 리포트를 더 받을 수 없어요.</li>
                        <li>환불은 자동으로 되지 않아요. 환불을 원하시면 탈퇴하기 전에 <a className={styles.mail} href={`mailto:${CONTACT}`}>{CONTACT}</a>로 먼저 문의해 주세요.</li>
                    </>}
                    {plan === 'none' ? null : <li>{plan === 'recurring' ? '그로블 정기결제는 저희가 해지해 드려요. 이름과 연락처는 해지를 마친 뒤에 지워요.'
                        : '이름과 연락처는 남은 처리를 마친 뒤에 지워요.'}</li>}
                </ul>
                {error ? <p className={styles.error} role="alert">{error}</p> : null}
                <div className={styles.actions}>
                    <button type="button" className="ch-button" disabled={state === 'busy'} onClick={withdraw}>{state === 'busy' ? '탈퇴하는 중' : '탈퇴하기'}</button>
                    <button type="button" className="ch-text-button" disabled={state === 'busy'} onClick={close}>취소</button>
                </div>
            </>}
        </CherrySheet>
    </>;
}
