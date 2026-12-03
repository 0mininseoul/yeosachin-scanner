'use client';

import { adminOrderSearchPath } from '@/lib/contracts/admin-console';

import { useCallback, useEffect, useRef, useState } from 'react';
import { adminResultFeedbackSchema } from '@/lib/contracts/admin-result-feedback';
import { errorMessage, formatDateTime, requestJson } from './console-data';
import { EmptyRow } from './console-ui';
import { TablePanel, TableTools } from './table-panel';

type FeedbackPage = ReturnType<typeof adminResultFeedbackSchema.parse>;

export function ResultFeedbackView() {
    const [page, setPage] = useState<FeedbackPage>({ rows: [], nextCursor: null });
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const activeRequest = useRef<AbortController | null>(null);

    const load = useCallback(async (cursor: string | null) => {
        if (activeRequest.current) return;
        const controller = new AbortController();
        activeRequest.current = controller;
        setLoading(true);
        setError(null);
        const search = cursor ? `?${new URLSearchParams({ cursor })}` : '';
        try {
            const next = await requestJson(`/api/admin/result-feedback${search}`, adminResultFeedbackSchema, { signal: controller.signal });
            if (!controller.signal.aborted) {
                setPage(previous => cursor ? { ...next, rows: [...previous.rows, ...next.rows] } : next);
            }
        } catch (caught) {
            if (!controller.signal.aborted) setError(errorMessage(caught, '결과 피드백을 불러오지 못했습니다.'));
        } finally {
            if (activeRequest.current === controller) {
                activeRequest.current = null;
                setLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        void load(null);
        return () => {
            activeRequest.current?.abort();
            activeRequest.current = null;
        };
    }, [load]);

    return <TablePanel
        tools={<TableTools summary={<><b>결과 피드백</b><span className="ac-muted">접수 최신순 · 한국시간</span></>} />}
        error={error}
        onRetry={() => void load(page.nextCursor)}
        loading={loading}
        loadedLabel={`${page.rows.length}건 불러옴`}
        hasNext={!error && page.nextCursor !== null}
        onLoadMore={() => { if (page.nextCursor) void load(page.nextCursor); }}
    >
        <table className="ac-table">
            <caption className="ac-sr">결과 페이지에서 접수된 피드백</caption>
            <thead><tr><th scope="col">접수 일시</th><th scope="col">피드백 내용</th><th scope="col">분석 요청</th></tr></thead>
            <tbody>
                {!loading && !page.rows.length ? <EmptyRow colSpan={3}>{error ? '피드백을 확인할 수 없습니다.' : '접수된 피드백이 없습니다.'}</EmptyRow> : null}
                {page.rows.map(row => <tr key={row.id}>
                    <td className="ac-muted"><time dateTime={row.created_at}>{formatDateTime(row.created_at)}</time></td>
                    <td className="ac-feedback-body">{row.body}</td>
                    <td className="ac-feedback-request"><a className="ac-link" href={adminOrderSearchPath(row.request_id)}><code>{row.request_id}</code></a></td>
                </tr>)}
            </tbody>
        </table>
    </TablePanel>;
}
