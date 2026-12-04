'use client';

import { useEffect, useId, useState } from 'react';
import { adminOrderProgressSchema, type AdminOrderProgress } from '@/lib/contracts/admin-order-progress';
import { ConsoleRequestError, errorMessage, formatDateTime, requestJson } from './console-data';
import { Card, ErrorNotice, Meter } from './console-ui';

const LIVE_INTERVAL_MS = 8_000;
const LIVE_REQUEST_TIMEOUT_MS = 10_000;
const TRACKS = [
    { key: 'relationshipAi', label: '맞팔·AI 판독' },
    { key: 'interactions', label: '위험 단서 수집' },
    { key: 'finalization', label: '위험도·총평 정리' },
] as const;
const TRACK_STATUS = { pending: '대기', running: '진행 중', completed: '완료', failed: '실패' } as const;

export function OrderLiveProgress({ orderId }: { orderId: string }) {
    const [open, setOpen] = useState(false);
    const [result, setResult] = useState<{ progress: AdminOrderProgress; checkedAt: string }>();
    const [error, setError] = useState<string | null>(null);
    const [retry, setRetry] = useState(0);
    const id = useId();

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;

        async function check() {
            if (controller.signal.aborted) return;
            if (document.visibilityState === 'hidden') {
                timer = setTimeout(() => void check(), LIVE_INTERVAL_MS);
                return;
            }
            let terminal = false;
            const requestController = new AbortController();
            const abortRequest = () => requestController.abort();
            const deadline = setTimeout(abortRequest, LIVE_REQUEST_TIMEOUT_MS);
            controller.signal.addEventListener('abort', abortRequest, { once: true });
            try {
                const progress = await requestJson(
                    `/api/admin/orders/${encodeURIComponent(orderId)}/progress`,
                    adminOrderProgressSchema, { signal: requestController.signal },
                );
                if (controller.signal.aborted) return;
                setResult({ progress, checkedAt: new Date().toISOString() });
                setError(null);
                terminal = progress.status === 'completed' || progress.status === 'closed';
            } catch (caught) {
                if (controller.signal.aborted) return;
                setError(requestController.signal.aborted
                    ? '서버 응답이 지연되고 있습니다. 다시 확인합니다.'
                    : errorMessage(caught, '분석 진행을 불러오지 못했습니다.'));
                terminal = caught instanceof ConsoleRequestError && [401, 403, 404].includes(caught.status);
                if (terminal) setResult(undefined);
            } finally {
                clearTimeout(deadline);
                controller.signal.removeEventListener('abort', abortRequest);
            }
            if (!terminal) timer = setTimeout(() => void check(), LIVE_INTERVAL_MS);
        }

        void check();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [open, orderId, retry]);

    const progress = result?.progress;
    const tracks = progress?.tracks;
    const percent = progress?.progressBp == null ? null : Math.floor(progress.progressBp / 100);
    return <Card title="분석 진행 화면"
        actions={<button type="button" className="ac-btn ac-btn--sm" aria-expanded={open} aria-controls={open ? id : undefined}
            onClick={() => {
                if (!open) { setResult(undefined); setError(null); }
                setOpen(!open);
            }}>{open ? '닫기' : '실시간 진행 보기'}</button>}>
        {open && <div className="ac-order-live-progress" id={id}>
            <ErrorNotice message={error} onRetry={() => { setError(null); setRetry(value => value + 1); }} />
            {progress ? <>
                <p role="status"><b>{percent !== null ? `${percent}% · ` : ''}{progress.message}</b></p>
                <Meter ratio={progress.progressBp == null ? null : progress.progressBp / 10_000} />
                {tracks && <dl>
                    {TRACKS.map(({ key, label }) => {
                        const track = tracks[key];
                        return <div key={key}><dt>{label}</dt><dd>{TRACK_STATUS[track.state]} · {Math.floor(track.progressBp / 100)}%</dd></div>;
                    })}
                </dl>}
                <p className="ac-meta">마지막 조회 {formatDateTime(result.checkedAt)}</p>
            </> : !error ? <p role="status">진행 상태를 불러오는 중…</p> : null}
        </div>}
    </Card>;
}
