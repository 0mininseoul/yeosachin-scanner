'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { adminOrderDetailPath } from '@/lib/contracts/admin-console';
import { adminUserOrderHistorySchema, type AdminUserOrderHistory } from '@/lib/contracts/admin-user-order-history';
import { errorMessage, formatDateTime, formatKrw, requestJson, type ChipTone } from './console-data';
import { Chip, ErrorNotice, Loading } from './console-ui';

type Order = AdminUserOrderHistory['rows'][number];

const STATUS: Record<Order['orderStatus'], { label: string; tone: ChipTone }> = {
    payment_pending: { label: '결제 대기', tone: 'none' },
    payment_failed: { label: '결제 실패', tone: 'block' },
    paid: { label: '결제 완료', tone: 'ok' },
    analysis_in_progress: { label: '분석 중', tone: 'info' },
    completed: { label: '분석 완료', tone: 'ok' },
    overflow_refund_required: { label: '환불 필요', tone: 'warn' },
    cancelled: { label: '취소', tone: 'none' },
    refund_pending: { label: '환불 대기', tone: 'warn' },
    refunded: { label: '환불 완료', tone: 'none' },
};

export function UserOrderHistory({ userId, refreshVersion, targetRedacted, tag }: { userId: string; refreshVersion: number; targetRedacted: boolean; tag?: ReactNode }) {
    const [page, setPage] = useState<AdminUserOrderHistory>({ rows: [], nextCursor: null });
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<{ message: string; cursor: string | null } | null>(null);
    const activeRequest = useRef<AbortController | null>(null);

    const load = useCallback(async (cursor: string | null) => {
        if (activeRequest.current) return;
        const controller = new AbortController();
        activeRequest.current = controller;
        setLoading(true);
        setError(null);
        try {
            const next = await requestJson('/api/admin/user-order-history', adminUserOrderHistorySchema, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ userId, cursor: cursor ?? undefined }),
                signal: controller.signal,
            });
            if (!controller.signal.aborted) {
                setPage(previous => ({ rows: cursor ? [...previous.rows, ...next.rows] : next.rows, nextCursor: next.nextCursor }));
            }
        } catch (caught) {
            if (!controller.signal.aborted) setError({ message: errorMessage(caught, '결제 주문 내역을 불러오지 못했습니다.'), cursor });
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

    return <section className="ac-user-order-history" aria-labelledby={`user-order-history-${userId}`}>
        <header className="ac-card-h"><h3 id={`user-order-history-${userId}`}>{tag}결제 주문 내역</h3></header>
        {error ? <ErrorNotice message={error.message} onRetry={() => void load(error.cursor)} /> : null}
        {loading && page.rows.length === 0 ? <Loading label="결제 주문 내역을 불러오는 중…" /> : null}
        {!loading && !error && page.rows.length === 0 ? <p className="ac-empty">결제 주문 내역이 없습니다.</p> : null}
        {page.rows.length > 0 ? <div className="ac-table-box">
            <table className="ac-table">
                <caption className="ac-sr">유저의 결제 주문 내역</caption>
                <thead><tr>
                    <th scope="col">결제 시각</th><th scope="col">분석 대상</th><th scope="col">플랜</th>
                    <th scope="col" className="ac-num">결제 금액</th><th scope="col">주문 상태</th>
                </tr></thead>
                <tbody>
                    {page.rows.map(order => {
                        const status = STATUS[order.orderStatus];
                        return <tr key={order.orderId}>
                            <td>{formatDateTime(order.paidAt)}</td>
                            <td><a className="ac-link" href={adminOrderDetailPath(order.orderId)}>{targetRedacted && order.targetInstagramId === 'deleted' ? '주문 감사 열기' : `@${order.targetInstagramId}`}</a></td>
                            <td>{order.planId}</td>
                            <td className="ac-num">{formatKrw(order.paidAmountKrw)}</td>
                            <td>
                                <Chip tone={status.tone}>{status.label}</Chip>
                                {order.partiallyRefunded && order.orderStatus !== 'refunded' && order.orderStatus !== 'cancelled'
                                    ? <span className="ac-sub">부분 환불</span> : null}
                            </td>
                        </tr>;
                    })}
                </tbody>
            </table>
        </div> : null}
        {page.nextCursor && !error ? <div className="ac-tfoot">
            <button type="button" className="ac-btn ac-btn--sm" disabled={loading} onClick={() => void load(page.nextCursor)}>
                {loading ? '불러오는 중…' : '주문 더 불러오기'}
            </button>
        </div> : null}
    </section>;
}
