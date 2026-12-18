'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { openTossBilling } from './toss-billing';

async function post(url: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, unknown> };
}

type Action = 'cancel' | 'resume';
const CONFIRM: Record<Action, string | null> = {
    cancel: '해지하면 다음 결제가 없고, 남은 기간까지 이용할 수 있어요. 해지할까요?',
    resume: null,
};

export function CherryActionButton({ action, label, quiet = true }: { action: Action; label: string; quiet?: boolean }) {
    const router = useRouter();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    async function run() {
        const question = CONFIRM[action];
        if (busy || (question && !window.confirm(question))) return;
        setBusy(true);
        setError(null);
        try {
            const { data } = await post('/api/cherry/subscription', { action });
            if (data.outcome === 'done') router.refresh();
            else setError('지금은 처리할 수 없어요. 화면을 새로고침한 뒤 다시 시도해 주세요.');
        } catch {
            setError('인터넷 연결을 확인하고 다시 시도해 주세요.');
        }
        setBusy(false);
    }
    return <div>
        <button type="button" className={quiet ? 'ch-text-button' : 'ch-button ch-button--quiet'} disabled={busy} onClick={run}>{busy ? '처리 중' : label}</button>
        {error ? <p className="ch-error" role="alert">{error}</p> : null}
    </div>;
}

export function CherryRenewButton({ label, amountKrw, quiet = false }: { label: string; amountKrw: number; quiet?: boolean }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    async function run() {
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
            const { data } = await post('/api/cherry/renew', { expectedAmountKrw: amountKrw });
            if (data.outcome === 'ready' && typeof data.redirectUrl === 'string') return window.location.assign(data.redirectUrl);
            if (data.outcome === 'ready' && data.provider === 'toss') {
                return await openTossBilling({ clientKey: String(data.clientKey), customerKey: String(data.customerKey), email: null, checkId: null });
            }
            setError(data.outcome === 'price_changed' ? '요금이 바뀌었어요. 화면을 새로고침해 금액을 다시 확인해 주세요.'
                : data.outcome === 'payment_in_progress' ? '결제를 확인하고 있어요. 잠시 뒤 다시 확인해 주세요.' : '지금은 결제를 시작할 수 없어요. 잠시 뒤 다시 시도해 주세요.');
        } catch {
            setError('인터넷 연결을 확인하고 다시 시도해 주세요.');
        }
        setBusy(false);
    }
    return <div style={{ width: '100%' }}>
        <button type="button" className={quiet ? 'ch-text-button' : 'ch-button'} disabled={busy} onClick={run}>{busy ? '결제창을 여는 중' : label}</button>
        {error ? <p className="ch-error" role="alert" style={{ marginTop: 10 }}>{error}</p> : null}
    </div>;
}

/** While the payment webhook is on its way: look again every few seconds, for up to ten minutes. */
export function CherryPaymentWatch() {
    const router = useRouter();
    useEffect(() => {
        const started = Date.now();
        const timer = setInterval(() => {
            if (Date.now() - started > 10 * 60_000) return clearInterval(timer);
            router.refresh();
        }, 5000);
        return () => clearInterval(timer);
    }, [router]);
    return <div className="ch-spinner" role="status" aria-label="결제 확인 중" />;
}

export function NicepayConfirmation({ end, base, cap }: { end: string; base: number; cap: number }) {
    const router = useRouter();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    async function confirm() {
        setBusy(true);
        try {
            const { data } = await post('/api/cherry/nicepay/confirm', { end, base, cap });
            if (data.done) return router.refresh();
        } catch { /* show retry guidance below */ }
        setFailed(true);
        setBusy(false);
    }
    return <>
        <button type="button" className="ch-button" disabled={busy} onClick={confirm}>정가 전환과 카카오페이 자동결제에 동의</button>
        {failed ? <p className="ch-error" role="alert">동의가 저장되지 않았어요. 새로고침 후 다시 확인해 주세요.</p> : null}
    </>;
}
