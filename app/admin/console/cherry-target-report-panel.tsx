'use client';

import { useCallback, useEffect, useState } from 'react';
import type { CherryTargetReportRow } from '@/lib/services/cherry/target-reports';
import { Chip, EmptyRow } from './console-ui';

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const STATUS = {
    suspended: { label: '중단 중(확인 전)', tone: 'warn' },
    confirmed: { label: '본인 확인·영구 차단', tone: 'block' },
    released: { label: '해제', tone: 'ok' },
} as const;

function when(value: string | null): string {
    return value ? DATE_TIME.format(new Date(value)) : '-';
}

function outcomeText(action: 'confirm' | 'release', result: Record<string, unknown>): string {
    if (result.outcome !== 'done') return '이미 처리된 신고입니다. 새로고침하세요.';
    if (action === 'release') {
        return Number(result.resumed ?? 0) > 0 ? `해제했습니다. 구독 ${result.resumed}건의 수집과 알림을 다시 시작합니다.`
            : '해제했습니다. 같은 계정의 다른 신고가 열려 있거나 차단 중이라 아직 재개하지 않습니다.';
    }
    return `영구 차단했습니다. 구독 ${result.ended ?? 0}건을 종료하고 환불 ${Number(result.refundKrw ?? 0).toLocaleString('ko-KR')}원을 처리할 일의 '환불'에 올렸습니다. `
        + '그로블 결제는 그로블에서 부분 환불하고 정기결제를 해지하세요.';
}

/**
 * Reports from monitored accounts. Every open report has already stopped collection, notices and report
 * access for that account; an operator confirms the reporter (permanent block, prorated refund) or releases it.
 * Open ones are rows of the 처리할 일 list; every report stays readable under 도구.
 * `reloadKey`: a new value reads the list again. `onResolved`: called after a confirm or release.
 */
export function useCherryTargetReports(reloadKey?: unknown, onResolved?: () => void) {
    const [reports, setReports] = useState<CherryTargetReportRow[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            const response = await fetch('/api/admin/cherry/target-reports', { cache: 'no-store' });
            if (!response.ok) throw new Error('unavailable');
            setReports((await response.json() as { reports: CherryTargetReportRow[] }).reports);
            setFailed(false);
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => {
        const timer = setTimeout(() => void load(), 0);
        return () => clearTimeout(timer);
    }, [load, reloadKey]);

    async function resolve(report: CherryTargetReportRow, action: 'confirm' | 'release') {
        const question = action === 'confirm'
            ? `@${report.username}을(를) 본인 확인으로 영구 차단할까요? 이 계정의 모든 구독을 종료하고 남은 기간을 환불합니다. 되돌릴 수 없습니다.`
            : `@${report.username} 신고를 해제할까요? 같은 계정의 다른 신고가 없으면 수집과 알림을 다시 시작합니다.`;
        if (busy || !window.confirm(question)) return;
        const note = window.prompt('처리 메모(선택, 500자 이내)', '');
        // Cancel here means stop, not "no note".
        if (note === null) return;
        setBusy(true);
        setMessage(null);
        try {
            const response = await fetch('/api/admin/cherry/target-reports', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
                body: JSON.stringify({ action, reportId: report.id, note: note.slice(0, 500) }),
            });
            setMessage(response.ok ? outcomeText(action, await response.json() as Record<string, unknown>) : '처리하지 못했습니다.');
            if (response.ok && onResolved) onResolved();
            else await load();
        } catch {
            setMessage('처리하지 못했습니다.');
        }
        setBusy(false);
    }

    return { reports, failed, busy, message, load, resolve, open: reports?.filter(report => report.status === 'suspended') ?? [] };
}

export type CherryTargetReports = ReturnType<typeof useCherryTargetReports>;

/** Open reports as rows of the 처리할 일 list. */
export function CherryReportRows({ state }: { state: CherryTargetReports }) {
    return <>{state.open.map(report => <li key={report.id} className="ac-ops-row">
        <div className="ac-ops-meta">
            <b>@{report.username}</b>
            <span>{report.relation === 'self' ? '본인' : '대리'} · {report.contact} · {when(report.receivedAt)} · 구독 {report.heldCount}건 보류</span>
        </div>
        <p className="ac-ops-line ac-ops-quote">{report.body || '(내용 없음)'}</p>
        <div className="ac-ops-acts">
            <button type="button" className="ac-btn" disabled={state.busy} onClick={() => void state.resolve(report, 'confirm')}>본인 확인 · 영구 차단</button>
            <button type="button" className="ac-link ac-ops-quiet" disabled={state.busy} onClick={() => void state.resolve(report, 'release')}>해제</button>
        </div>
    </li>)}</>;
}

/** Every report, resolved ones included. */
export function CherryReportHistory({ reports }: { reports: CherryTargetReportRow[] }) {
    return <div className="ac-table-box"><table className="ac-table" aria-label="대상자 신고 기록">
        <thead><tr>{['접수 · 중단', '대상', '신고자', '내용', '상태'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
        <tbody>{reports.length === 0 ? <EmptyRow colSpan={5}>신고가 없습니다.</EmptyRow> : reports.map(report => <tr key={report.id}>
            <td>{when(report.receivedAt)}<span className="ac-sub">중단 {when(report.suspendedAt)} · 구독 {report.heldCount}건</span></td>
            <td>@{report.username}<span className="ac-sub">{report.instagramId ? `id ${report.instagramId}` : 'id 모름'}</span></td>
            <td>{report.relation === 'self' ? '본인' : '대리'}<span className="ac-sub">{report.contact}</span></td>
            <td style={{ whiteSpace: 'pre-wrap', minWidth: 220, maxWidth: 360 }}>{report.body || '-'}</td>
            <td><Chip tone={STATUS[report.status].tone}>{STATUS[report.status].label}</Chip>
                {report.confirmedAt ? <span className="ac-sub">{when(report.confirmedAt)} · {report.confirmedBy}</span> : null}
                {report.releasedAt ? <span className="ac-sub">{when(report.releasedAt)} · {report.releasedBy}</span> : null}
                {report.note ? <span className="ac-sub">{report.note}</span> : null}</td>
        </tr>)}</tbody>
    </table></div>;
}
