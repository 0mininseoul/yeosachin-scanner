'use client';

import { useState, type FormEvent } from 'react';

type State = { step: 'form' | 'busy' | 'done'; error: string | null };

const ERRORS: Record<string, string> = {
    USERNAME: '인스타그램 아이디를 확인해 주세요.',
    limited: '오늘은 더 신고할 수 없어요. contact@ascentum.co.kr로 보내 주세요.',
    network: '인터넷 연결을 확인하고 다시 시도해 주세요.',
};

/** The screen the monitored account reaches from the small footer link. No sign-in. */
export function CherryReportForm() {
    const [state, setState] = useState<State>({ step: 'form', error: null });
    const [relation, setRelation] = useState<'self' | 'proxy'>('self');

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (state.step === 'busy') return;
        const form = new FormData(event.currentTarget);
        const contact = String(form.get('contact') ?? '').trim();
        if (contact.length < 3) return setState({ step: 'form', error: '연락받을 연락처를 적어 주세요.' });
        setState({ step: 'busy', error: null });
        try {
            const response = await fetch('/api/cherry/target-reports', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
                body: JSON.stringify({ username: String(form.get('username') ?? ''), contact, relation, body: String(form.get('body') ?? '') }),
            });
            const data = await response.json().catch(() => ({})) as { outcome?: string; code?: string };
            if (data.outcome === 'accepted') return setState({ step: 'done', error: null });
            setState({ step: 'form', error: ERRORS[data.outcome ?? data.code ?? ''] ?? ERRORS.network });
        } catch {
            setState({ step: 'form', error: ERRORS.network });
        }
    }

    if (state.step === 'done') {
        return <>
            <h1 className="ch-title">신고를 접수했어요</h1>
            <p className="ch-lead">이 계정이 체리에 등록돼 있다면 수집과 알림을 바로 멈췄어요. 본인 확인을 위해 남겨 주신 연락처로 연락드릴게요.</p>
        </>;
    }
    return <>
        <h1 className="ch-title">체리 이용 신고</h1>
        <p className="ch-lead">내 인스타그램 계정이 동의 없이 등록된 것 같다면 알려 주세요. 접수하면 확인 전에 그 계정의 수집과 알림부터 멈춰요.</p>
        <form className="ch-form" onSubmit={submit} noValidate>
            <div className="ch-field">
                <label htmlFor="report-username">신고할 인스타그램 아이디</label>
                <div className="ch-input"><input id="report-username" name="username" required maxLength={200} placeholder="아이디 또는 프로필 링크"
                    autoComplete="off" autoCapitalize="none" spellCheck={false} /></div>
            </div>
            <div className="ch-field">
                <label htmlFor="report-contact">연락받을 연락처</label>
                <div className="ch-input"><input id="report-contact" name="contact" required maxLength={120} placeholder="휴대폰 번호 또는 이메일" autoComplete="off" /></div>
            </div>
            <fieldset className="ch-field ch-report-who">
                <legend>신고하는 분</legend>
                <div className="ch-choice">
                    {([['self', '계정 주인 본인'], ['proxy', '대리 신고']] as const).map(([value, label]) => <label key={value}>
                        <input type="radio" name="relation" value={value} checked={relation === value} onChange={() => setRelation(value)} />{label}
                    </label>)}
                </div>
            </fieldset>
            <div className="ch-field">
                <label htmlFor="report-body">내용</label>
                <textarea id="report-body" name="body" className="ch-textarea" rows={5} maxLength={2000} placeholder="상황을 적어 주세요 (선택)" />
            </div>
            {state.error ? <p className="ch-error" role="alert">{state.error}</p> : null}
            <button type="submit" className="ch-button" disabled={state.step === 'busy'}>{state.step === 'busy' ? '접수하는 중' : '신고하기'}</button>
        </form>
    </>;
}
