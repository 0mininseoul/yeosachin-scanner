'use client';

import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { adminConsolePath, adminOrderCustomerPath, isAdminConsoleId } from '@/lib/contracts/admin-console';
import type { AdminOrderSort, AdminOrderStatusFilter } from '@/lib/contracts/admin-order-filters';
import {
    ConsoleRequestError,
    PAGE_SIZE,
    adminOrderStatus,
    adminOrdersSchema,
    errorMessage,
    formatDateTime,
    formatKrw,
    orderCost,
    orderCustomerOf,
    requestJson,
    type AdminOrderRow,
    type OrderCustomer,
} from './console-data';
import { Chip, EmptyRow, Segmented } from './console-ui';
import { TablePanel, TableTools, type ActiveFilter } from './table-panel';
import { dateRangeLabel, setKstDateRange, TableDateRange } from './table-date-range';

type AuditFilter = 'all' | 'attention' | 'ok';
type PlanFilter = 'all' | 'basic' | 'standard' | 'plus' | 'pro';
export type OrderFilters = { status: AdminOrderStatusFilter | ''; from: string; to: string; sort: AdminOrderSort };

export function CustomerCell({ customer, orderId }: { customer: OrderCustomer | undefined; orderId: string }) {
    if (!customer) return <span className="ac-muted">미상</span>;
    const facts = [customer.gender, customer.birthyear ? `${customer.birthyear}년생` : null, customer.deviceLabel]
        .filter(Boolean).join(' · ');
    return <>
        <a className="ac-link" href={adminOrderCustomerPath(orderId)}>{customer.userName ?? '이름 미상'}</a>
        <span className="ac-sub">{facts || '프로필 정보 없음'}</span>
    </>;
}

const AUDIT_LABEL: Record<AuditFilter, string> = { all: '전체', attention: '확인 필요', ok: '정상' };
const STATUS_LABEL: Record<AdminOrderStatusFilter, string> = {
    paid: '분석 대기', recovery_waiting: '복구 대기', analysis_in_progress: '분석 중', analysis_delayed: '분석 지연',
    precision_review: '정밀 분석 필요', analysis_on_hold: '분석 보류', completed: '완료 주문', payment_failed: '결제 실패', refund_pending: '환불 대기',
    overflow_refund_required: '환불 필요', refunded: '환불 완료', cancelled: '취소',
};

export function orderSearchRequestId(query: string): string | undefined {
    const id = query.trim().toLowerCase();
    return isAdminConsoleId(id) ? id : undefined;
}

export function useFilteredOrders(orderFilters: OrderFilters, refreshVersion: number, requestId?: string) {
    const [filteredPage, setFilteredPage] = useState<{ key: string; rows: AdminOrderRow[]; nextCursor: string | null }>();
    const [filteredError, setFilteredError] = useState<{ key: string; message: string; cursor: string | null }>();
    const activeFetch = useRef<AbortController | null>(null);
    const [filterLoading, setFilterLoading] = useState(false);
    const { status, from, to, sort } = orderFilters;
    const serverFiltered = Boolean(requestId || status || from || to || sort === 'completedAt');
    const invalidRange = !requestId && Boolean(from && to && from > to);
    const params = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
    if (requestId) {
        params.set('requestId', requestId);
    } else {
        if (status) params.set('status', status);
        if (sort === 'completedAt') params.set('sort', sort);
        if (!invalidRange) setKstDateRange(params, from, to);
    }
    const filterParams = params.toString();
    const filterKey = `${refreshVersion}:${filterParams}`;

    const loadFiltered = useCallback(async (cursor: string | null) => {
        if (!serverFiltered || invalidRange || activeFetch.current) return;
        const controller = new AbortController();
        activeFetch.current = controller;
        setFilterLoading(true);
        setFilteredError(undefined);
        const search = new URLSearchParams(filterParams);
        if (cursor) search.set('cursor', cursor);
        const requestPage = () => requestJson(`/api/admin/orders?${search}`, adminOrdersSchema, { signal: controller.signal });
        try {
            const result = await requestPage().catch((caught: unknown) => {
                if (controller.signal.aborted || !cursor || !(caught instanceof ConsoleRequestError) || caught.status !== 409) throw caught;
                search.delete('cursor');
                return requestPage();
            });
            if (!controller.signal.aborted) setFilteredPage(previous => ({
                key: filterKey,
                rows: search.has('cursor') && previous?.key === filterKey ? [...previous.rows, ...result.rows] : result.rows,
                nextCursor: result.nextCursor,
            }));
        } catch (caught) {
            if (!controller.signal.aborted) setFilteredError({ key: filterKey, message: errorMessage(caught), cursor: search.get('cursor') });
        } finally {
            if (activeFetch.current === controller) {
                activeFetch.current = null;
                setFilterLoading(false);
            }
        }
    }, [filterKey, filterParams, invalidRange, serverFiltered]);

    useEffect(() => {
        void loadFiltered(null);
        return () => {
            activeFetch.current?.abort();
            activeFetch.current = null;
        };
    }, [loadFiltered]);

    const activePage = filteredPage?.key === filterKey ? filteredPage : undefined;
    const activeError = filteredError?.key === filterKey ? filteredError : undefined;
    return { serverFiltered, invalidRange, activePage, filteredError: activeError?.message ?? null,
        filterLoading, loadFiltered, retryFiltered: () => void loadFiltered(activeError?.cursor ?? null) };
}

export function OrdersView({ rows, loading, error, hasNext, onNext, onRetry, onOpen, onOpenAudit, orderFilters, onOrderFiltersChange, filteredOrders, query, onQueryChange, hidden, scrollRef }: {
    rows: readonly AdminOrderRow[];
    loading: boolean;
    error: string | null;
    hasNext: boolean;
    onNext: () => void;
    onRetry: () => void;
    onOpen: (row: AdminOrderRow, exactRequestId?: string) => void;
    onOpenAudit: (requestId: string) => void;
    orderFilters: OrderFilters;
    onOrderFiltersChange: Dispatch<SetStateAction<OrderFilters>>;
    filteredOrders: ReturnType<typeof useFilteredOrders>;
    query: string;
    onQueryChange: (query: string) => void;
    hidden?: boolean;
    scrollRef?: RefObject<HTMLDivElement | null>;
}) {
    const [audit, setAudit] = useState<AuditFilter>('all');
    const [plan, setPlan] = useState<PlanFilter>('all');
    const needle = query.trim().replace(/^@+/, '').toLowerCase();
    const requestId = orderSearchRequestId(query);
    const { status, from, to, sort } = orderFilters;
    const { serverFiltered, invalidRange, activePage, filteredError, filterLoading, loadFiltered, retryFiltered } = filteredOrders;
    const listedRows = serverFiltered ? invalidRange ? [] : activePage?.rows ?? [] : rows;
    const listError = invalidRange ? '종료일은 시작일보다 빠를 수 없습니다.'
        : serverFiltered ? filteredError : error;
    const listLoading = serverFiltered ? !invalidRange && (filterLoading || (!activePage && !listError)) : loading;
    const more = serverFiltered ? Boolean(activePage?.nextCursor) : hasNext;
    const decorated = listedRows.map(row => ({ row, status: adminOrderStatus(row), customer: orderCustomerOf(row) }));
    const attentionCount = decorated.filter(item => item.status.tone === 'warn' || item.status.tone === 'block').length;
    const okCount = decorated.filter(item => item.status.tone === 'ok').length;
    const visible = decorated.filter(item => {
        if (requestId) return true;
        const tone = item.status.tone;
        const statusMatch = audit === 'all' || (audit === 'attention' ? tone === 'warn' || tone === 'block' : tone === 'ok');
        const textMatch = !needle
            || item.row.targetInstagramId.toLowerCase().includes(needle)
            || (item.row.excludedInstagramId ?? '').toLowerCase().includes(needle)
            || (item.customer?.userName ?? '').toLowerCase().includes(needle);
        return statusMatch && textMatch && (plan === 'all' || item.row.planId === plan);
    });
    const activeFilters: ActiveFilter[] = [
        ...(status ? [{ key: 'status', label: STATUS_LABEL[status], onClear: () => onOrderFiltersChange(previous => ({ ...previous, status: '' })) }] : []),
        ...(from || to ? [{ key: 'period', label: dateRangeLabel(from, to), onClear: () => onOrderFiltersChange(previous => ({ ...previous, from: '', to: '' })) }] : []),
        ...(audit !== 'all' ? [{ key: 'audit', label: AUDIT_LABEL[audit], onClear: () => setAudit('all') }] : []),
        ...(plan !== 'all' ? [{ key: 'plan', label: `요금제 ${plan}`, onClear: () => setPlan('all') }] : []),
    ];
    const filtered = visible.length !== listedRows.length;
    const sortByCompletion = !requestId && sort === 'completedAt';
    const dateLabel = sortByCompletion ? '완료 시각' : '결제 시각';

    return <TablePanel
        hidden={hidden}
        scrollRef={scrollRef}
        tools={<TableTools
            summary={<><b>결제 주문</b><span className="ac-muted">{filtered ? `${visible.length} / ${listedRows.length}건` : `${listedRows.length}건`} · {dateLabel} 최신순 · 한국시간</span></>}
            search={{ value: query, onChange: onQueryChange, label: '주문 검색', placeholder: '분석 요청 ID · 대상 · 제외 계정 · 고객 이름' }}
            actions={requestId ? null : <Segmented<AdminOrderSort>
                label="주문 정렬"
                value={sort}
                onChange={value => {
                    if (scrollRef?.current) scrollRef.current.scrollTop = 0;
                    onOrderFiltersChange(previous => ({ ...previous, sort: value }));
                }}
                options={[{ value: 'paidAt', label: '결제 시각' }, { value: 'completedAt', label: '완료 시각' }]}
            />}
            activeFilters={requestId ? [] : activeFilters}
            filters={requestId ? <span className="ac-meta">분석 요청 ID로 전체 주문을 조회합니다.</span> : <>
                <label className="ac-field">주문 상태
                    <select value={status} onChange={event => onOrderFiltersChange({ ...orderFilters, status: event.target.value as OrderFilters['status'] })}>
                        <option value="">전체</option>
                        {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                </label>
                <TableDateRange basis="결제" from={from} to={to} onChange={(start, end) => onOrderFiltersChange({ ...orderFilters, from: start, to: end })} />
                <Segmented
                    label="감사 판정 필터"
                    value={audit}
                    onChange={setAudit}
                    options={[
                        { value: 'all', label: <>전체 <em>{listedRows.length}</em></> },
                        { value: 'attention', label: <>확인 필요 <em>{attentionCount}</em></> },
                        { value: 'ok', label: <>정상 <em>{okCount}</em></> },
                    ]}
                />
                <label className="ac-field ac-field--inline">요금제
                    <select value={plan} onChange={event => setPlan(event.target.value as PlanFilter)}>
                        <option value="all">전체</option><option value="basic">basic</option><option value="standard">standard</option><option value="plus">plus</option><option value="pro">pro</option>
                    </select>
                </label>
                <span className="ac-meta">검색·감사 판정·요금제는 불러온 주문에 적용됩니다</span>
            </>}
        />}
        error={listError}
        onRetry={invalidRange ? undefined : serverFiltered ? retryFiltered : onRetry}
        loading={listLoading}
        loadedLabel={`${listedRows.length}건 불러옴`}
        hasNext={!listError && more}
        onLoadMore={serverFiltered ? () => { if (activePage?.nextCursor) void loadFiltered(activePage.nextCursor); } : onNext}
    >
        <table className="ac-table">
            <caption className="ac-sr">결제 주문 목록</caption>
            <thead><tr>
                <th scope="col">대상 · {dateLabel}</th><th scope="col">고객</th><th scope="col">유입 경로</th>
                <th scope="col" className="ac-num">결제</th><th scope="col" className="ac-num">실측 원가</th>
                <th scope="col">상태</th><th scope="col">결함 코드</th>
                <th scope="col"><span className="ac-sr">열기</span></th>
            </tr></thead>
            <tbody>
                {visible.length === 0 && !listLoading ? <EmptyRow colSpan={8}>{listError
                    ? '주문 목록을 확인할 수 없습니다.'
                    : requestId ? <>
                        <span>이 분석 요청 ID와 연결된 결제 주문이 없습니다.</span>{' '}
                        <a className="ac-link" href={adminConsolePath(requestId)} onClick={event => {
                            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                            event.preventDefault();
                            onOpenAudit(requestId);
                        }}>분석 감사 상세 열기</a>
                    </> : '조건에 맞는 주문이 없습니다.'}</EmptyRow> : null}
                {visible.map(({ row, status: rowStatus, customer }) => {
                    const cost = orderCost(row);
                    return <tr key={row.orderId} className={rowStatus.tone === 'block' ? 'is-block' : rowStatus.tone === 'warn' ? 'is-flag' : undefined}>
                        <td>
                            <button type="button" className="ac-link" onClick={() => onOpen(row, requestId)}>@{row.targetInstagramId}</button>
                            {sortByCompletion ? <span className="ac-sub">{row.completedAt
                                ? <>완료 시각 <time dateTime={row.completedAt}>{formatDateTime(row.completedAt)}</time></>
                                : '완료 기록 없음'}</span> : null}
                            <span className="ac-sub">
                                {sortByCompletion ? '결제 시각 ' : null}
                                <time dateTime={row.paidAt}>{formatDateTime(row.paidAt)}</time>
                                {row.excludedInstagramId ? ` · 제외 @${row.excludedInstagramId}` : ''}
                            </span>
                        </td>
                        <td><CustomerCell customer={customer} orderId={row.orderId} /></td>
                        <td>{row.attributionLabel ?? <span className="ac-muted">미상</span>}</td>
                        <td className="ac-num"><b className="ac-strong">{formatKrw(row.paidAmountKrw)}</b><span className="ac-sub">{row.planId}</span></td>
                        <td className="ac-num"><b className="ac-strong">{cost.known}</b>{cost.conservative ? <span className="ac-sub">보수 추정 {cost.conservative}</span> : null}</td>
                        <td><Chip tone={rowStatus.badgeTone ?? rowStatus.tone}>{rowStatus.label}</Chip><span className="ac-sub">{rowStatus.reason}</span></td>
                        <td>{row.bundle && row.bundle.gapCodes.length > 0 ? row.bundle.gapCodes.map(code => <span key={code} className="ac-gap">{code}</span>) : <span className="ac-muted">{row.bundle ? '없음' : '—'}</span>}</td>
                        <td><button type="button" className="ac-btn ac-btn--sm" aria-label={`@${row.targetInstagramId} 주문 열기`} onClick={() => onOpen(row, requestId)}>열기</button></td>
                    </tr>;
                })}
            </tbody>
        </table>
    </TablePanel>;
}
