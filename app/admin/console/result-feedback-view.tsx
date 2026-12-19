'use client';

import { adminOrderSearchPath } from '@/lib/contracts/admin-console';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { adminResultFeedbackSchema } from '@/lib/contracts/admin-result-feedback';
import { errorMessage, formatDateTime, requestJson } from './console-data';
import { EmptyRow, ErrorNotice, Loading } from './console-ui';
import { TablePanel, TableTools } from './table-panel';

type FeedbackPage = ReturnType<typeof adminResultFeedbackSchema.parse>;

function useResultFeedback(userId?: string, refreshVersion = 0) {
    const [page, setPage] = useState<FeedbackPage>({ rows: [], nextCursor: null });
    const [loading, setLoading] = useState(true);
    const [failure, setFailure] = useState<{ message: string; cursor: string | null } | null>(null);
    const activeRequest = useRef<AbortController | null>(null);

    const load = useCallback(async (cursor: string | null) => {
        if (activeRequest.current) return;
        const controller = new AbortController();
        activeRequest.current = controller;
        setLoading(true);
        setFailure(null);
        const search = cursor ? `?${new URLSearchParams({ cursor })}` : '';
        try {
            const next = await requestJson(userId ? '/api/admin/result-feedback' : `/api/admin/result-feedback${search}`,
                adminResultFeedbackSchema, userId ? {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId, cursor: cursor ?? undefined }),
                    signal: controller.signal,
                } : { signal: controller.signal });
            if (!controller.signal.aborted) {
                setPage(previous => cursor ? { ...next, rows: [...previous.rows, ...next.rows] } : next);
            }
        } catch (caught) {
            if (!controller.signal.aborted) setFailure({ message: errorMessage(caught, '결과 피드백을 불러오지 못했습니다.'), cursor });
        } finally {
            if (activeRequest.current === controller) {
                activeRequest.current = null;
                setLoading(false);
            }
        }
    }, [userId]);

    useEffect(() => {
        void load(null);
        return () => {
            activeRequest.current?.abort();
            activeRequest.current = null;
        };
    }, [load, refreshVersion]);

    return { page, loading, error: failure?.message ?? null, load, retry: () => void load(failure?.cursor ?? null) };
}

export function ResultFeedbackView() {
    const { page, loading, error, load, retry } = useResultFeedback();

    return <TablePanel
        tools={<TableTools summary={<><b>결과 피드백</b><span className="ac-muted">접수 최신순 · 한국시간</span></>} />}
        error={error}
        onRetry={retry}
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

export function UserFeedbackHistory({ userId, refreshVersion, tag }: { userId: string; refreshVersion: number; tag?: ReactNode }) {
    const { page, loading, error, load, retry } = useResultFeedback(userId, refreshVersion);
    return <section aria-labelledby="admin-user-feedback-title">
        <header className="ac-card-h"><h3 id="admin-user-feedback-title">{tag}결과 피드백</h3></header>
        <ErrorNotice message={error} onRetry={retry} />
        {loading && !page.rows.length ? <Loading label="결과 피드백을 불러오는 중…" /> : null}
        {!loading && !error && !page.rows.length ? <p className="ac-empty">남긴 결과 피드백이 없습니다.</p> : null}
        {page.rows.length ? <ul className="ac-user-feedback-list">
            {page.rows.map(row => <li key={row.id}>
                <div className="ac-user-feedback-meta">
                    <time dateTime={row.created_at}>{formatDateTime(row.created_at)}</time>
                    <a className="ac-link" href={adminOrderSearchPath(row.request_id)} aria-label={`분석 요청 ${row.request_id}`}><code>{row.request_id}</code></a>
                </div>
                <p>{row.body}</p>
            </li>)}
        </ul> : null}
        {page.nextCursor && !error ? <div className="ac-tfoot">
            <button type="button" className="ac-btn ac-btn--sm" disabled={loading} onClick={() => void load(page.nextCursor)}>
                {loading ? '불러오는 중…' : '피드백 더 불러오기'}
            </button>
        </div> : null}
    </section>;
}
