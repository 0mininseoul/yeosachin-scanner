'use client';

import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { CherryLookupScreen } from '@/components/cherry/lookup-screen';
import { cherryStartSubject, type CherrySubject } from '@/components/cherry/start-flow-state';
import type { CherryLookupPreview } from '@/lib/services/cherry/target-checks';
import { ErrorNotice, Loading, Segmented } from './console-ui';
import '../../cherry/cherry.css';

const SUBJECTS = [{ value: '남친', label: '남친' }, { value: '짝남', label: '짝남' }, { value: '전남친', label: '전남친' }] as const;

/**
 * Inside the phone copy a link stays put and no button handler runs, whatever it is wired to; a fold
 * (<details>) still opens because that is the browser's own action, not a handler.
 */
function holdClick(event: MouseEvent<HTMLElement>) {
    event.stopPropagation();
    if (event.target instanceof Element && event.target.closest('a')) event.preventDefault();
}

/** What the operator should know before reading the copy as the visitor's screen. */
function notes(preview: CherryLookupPreview): { text: string; warn?: boolean }[] {
    const { target } = preview;
    const lines: { text: string; warn?: boolean }[] = [
        { text: preview.signedIn ? '로그인한 회원이 본 화면입니다.' : '로그인하지 않은 방문자가 본 화면입니다.' },
        { text: preview.arm
            ? `호칭은 유입 기록의 광고 버전(v=${preview.arm})을 따릅니다.`
            : '유입 기록에 광고 버전이 없어 남친으로 보여 줍니다. 방문자가 본 호칭과 다를 수 있습니다.' },
    ];
    if (preview.mediaRemoved) lines.push({ text: '7일이 지나 사진·AI 분석은 삭제됨', warn: true });
    else if (target.result === 'ok' && !target.analysis) lines.push({ text: 'AI 분석 없이 보인 결과입니다.' });
    if (preview.signedIn && (target.isPrivate || target.result === 'too_large')) {
        lines.push({ text: '사전예약 확인 여부는 남지 않아 접힌 사전예약 안내로 보여 줍니다.' });
    }
    return lines;
}

/**
 * The start page exactly as a lookup's visitor saw it, in a phone-sized frame, from the stored row. It never opens
 * the live /cherry/start link, so no analytics, cookies or member records are touched, and it opens after 30 minutes.
 */
export function CherryLookupPreviewDrawer({ lookup, onClose }: { lookup: { id: string; username: string }; onClose: () => void }) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const pressedBackdrop = useRef(false);
    const [version, setVersion] = useState(0);
    const [state, setState] = useState<{ key: string; preview: CherryLookupPreview | null } | null>(null);
    const [chosen, setChosen] = useState<CherrySubject | null>(null);
    const key = `${lookup.id}|${version}`;

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const opener = document.activeElement;
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
        return () => {
            if (typeof dialog.close === 'function') dialog.close();
            else dialog.removeAttribute('open');
            if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
        };
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        fetch(`/api/admin/cherry?${new URLSearchParams({ view: 'lookup', id: lookup.id })}`, { cache: 'no-store', signal: controller.signal })
            .then(async response => {
                if (!response.ok) throw new Error('unavailable');
                return response.json() as Promise<CherryLookupPreview>;
            })
            .then(preview => { if (!controller.signal.aborted) setState({ key, preview }); })
            .catch(() => { if (!controller.signal.aborted) setState({ key, preview: null }); });
        return () => controller.abort();
    }, [key, lookup.id]);

    const current = state?.key === key ? state : null;
    const preview = current?.preview ?? null;
    const subject = chosen ?? cherryStartSubject({ variant: preview?.arm ?? null });

    return <dialog
        ref={dialogRef}
        className="ac-user-drawer ac-lookup-preview"
        aria-modal="true"
        aria-labelledby="cherry-lookup-preview-title"
        onCancel={event => { event.preventDefault(); onClose(); }}
        onPointerDown={event => { pressedBackdrop.current = event.button === 0 && event.target === event.currentTarget; }}
        onPointerCancel={() => { pressedBackdrop.current = false; }}
        onPointerUp={event => {
            if (pressedBackdrop.current && event.target === event.currentTarget) onClose();
            pressedBackdrop.current = false;
        }}
    >
        <header className="ac-user-drawer-header">
            <div className="ac-user-drawer-account">
                <h2 id="cherry-lookup-preview-title">@{lookup.username} 결과 화면</h2>
            </div>
            <div className="ac-user-drawer-actions">
                <button type="button" className="ac-btn ac-btn--sm" onClick={onClose} aria-label="결과 화면 닫기">닫기</button>
            </div>
        </header>
        <div className="ac-lookup-preview-body">
            <div className="ac-lookup-preview-tools">
                <span>호칭</span>
                <Segmented label="결과 화면 호칭" value={subject} options={SUBJECTS} onChange={setChosen} />
            </div>
            {current && !preview ? <ErrorNotice message="결과 화면을 불러오지 못했습니다." onRetry={() => setVersion(value => value + 1)} /> : null}
            {!current ? <Loading label="불러오는 중…" /> : null}
            {preview ? <>
                <ul className="ac-lookup-preview-notes">
                    {notes(preview).map(note => <li key={note.text} className={note.warn ? 'is-warn' : undefined}>{note.text}</li>)}
                    <li>방문자 화면을 그대로 옮긴 것이라 안의 버튼은 눌러도 동작하지 않습니다.</li>
                </ul>
                {preview.target.status === 'pending'
                    ? <p className="ac-empty">아직 확인 중인 조회라 결과 화면이 없습니다.</p>
                    : <div className="ac-phone">
                        <div className="ch-app ac-phone-screen" onClickCapture={holdClick} onSubmitCapture={event => event.preventDefault()}>
                            <CherryLookupScreen target={preview.target} subject={subject} signedIn={preview.signedIn} />
                        </div>
                    </div>}
            </> : null}
        </div>
    </dialog>;
}
