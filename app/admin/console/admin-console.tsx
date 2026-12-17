'use client';

import Image from 'next/image';
import Link from 'next/link';
import { isAdminConsoleId } from '@/lib/contracts/admin-console';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { ApifyAccountCreditInventoryRow } from '@/lib/contracts/apify-account-credit-inventory';
import type { OrderAuditSummary } from '@/lib/services/analysis/order-audit-bundle';
import { APIFY_FREE_CREDENTIAL_SLOTS, type ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import {
    PAGE_SIZE,
    accountTone,
    adminOrderStatus,
    adminOrdersSchema,
    errorMessage,
    formatDateTime,
    inventoryEnvelopeSchema,
    overviewSchema,
    requestJson,
    type AdminOrderRow,
    type ConsoleOverview,
} from './console-data';
import { AccountsView } from './accounts-view';
import { PreflightView } from './preflight-view';
import { OrderDetailView, OrderTimeline } from './order-detail-view';
import { OrderHoldControl } from './order-hold-control';
import { OrderFailureCause } from './order-failure-cause';
import { OrderLiveProgress } from './order-live-progress';
import { OrdersView, orderSearchRequestId, useFilteredOrders, type OrderFilters } from './orders-view';
import { ErrorNotice, Loading } from './console-ui';
import { ResultFeedbackView } from './result-feedback-view';
import { OverviewView } from './overview-view';
import { UsersView, type UsersTab } from './users-view';
import { PipelineView } from './pipeline-view';
import { ConsoleWorkspaceSwitch } from './console-workspace-switch';
import type { PipelineMap } from '@/lib/services/admin/pipeline-map';

type View = 'overview' | 'orders' | 'users' | 'accounts' | 'preflight' | 'pipeline' | 'feedback';
type OrderDetailLocation = { requestId: string | null; orderId: string | null };
type Selection = OrderDetailLocation & { order?: AdminOrderRow };
type OrderAuditHistory = 'list' | OrderDetailLocation;

const VIEWS: readonly View[] = ['overview', 'orders', 'preflight', 'feedback', 'users', 'pipeline', 'accounts'];

const TITLES: Record<View, { title: string; description: string }> = {
    overview: { title: '개요', description: '지금 조치가 필요한 항목과 리소스 상태를 한 화면에서 확인합니다.' },
    orders: { title: '주문 감사', description: '결제 완료된 모든 주문 · 감사 번들이 있으면 함께 표시합니다.' },
    users: { title: '유저', description: '가입자 통계와 유저 DB 테이블' },
    accounts: { title: 'Apify 계정', description: `잔액 스냅샷과 배차 상태 · 유료 1개 + 무료 ${APIFY_FREE_CREDENTIAL_SLOTS.length}개` },
    preflight: { title: 'Preflight', description: '분석할 계정 입력 1회 = 1행 · 사전 점검 완료·실패·미요청과 실패 사유' },
    feedback: { title: '결과 피드백', description: '결과 페이지 하단에서 사용자가 남긴 피드백을 확인합니다.' },
    pipeline: { title: '파이프라인', description: '대상 계정 입력부터 결과 공개까지 실제 코드의 실행 순서 · 단계를 누르면 상세가 나옵니다.' },
};

function NavIcon({ view }: { view: View }) {
    const common = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
    if (view === 'overview') return <svg {...common}><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></svg>;
    if (view === 'orders') return <svg {...common}><path d="M8 6h13M8 12h13M8 18h13" /><path d="M3 6h.01M3 12h.01M3 18h.01" /></svg>;
    if (view === 'users') return <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8" /></svg>;
    if (view === 'accounts') return <svg {...common}><rect x="2" y="6" width="20" height="13" rx="2" /><path d="M2 10h20M6 15h4" /></svg>;
    if (view === 'pipeline') return <svg {...common}><rect x="3" y="3" width="6" height="6" rx="1.5" /><rect x="15" y="3" width="6" height="6" rx="1.5" /><rect x="9" y="15" width="6" height="6" rx="1.5" /><path d="M6 9v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9M12 13v2" /></svg>;
    if (view === 'preflight') return <svg {...common}><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>;
    if (view === 'feedback') return <svg {...common}><path d="M21 11.5a8 8 0 0 1-8 8H5l1.5-3.2A8 8 0 1 1 21 11.5Z" /><path d="M9 10h7m-7 4h5" /></svg>;
    return <svg {...common}><circle cx="9" cy="8" r="4" /><path d="M2 21c0-3.9 3.1-7 7-7s7 3.1 7 7M17 4a4 4 0 0 1 0 8M22 21c0-2.9-1.7-5.4-4.2-6.4" /></svg>;
}

function parseView(value: string | undefined): View {
    if (value === 'leads') return 'preflight';
    return VIEWS.includes(value as View) ? value as View : 'overview';
}

function orderAuditHistory(state: { orderAudit?: OrderAuditHistory } | null): OrderAuditHistory | undefined {
    return state?.orderAudit;
}

function writeLocation(view: View, requestId: string | null, usersTab?: UsersTab, orderEntry?: OrderAuditHistory, push = false, orderSearch?: string, orderId?: string | null) {
    const url = new URL(window.location.href);
    if (view === 'overview' && !requestId) url.searchParams.delete('view'); else url.searchParams.set('view', view);
    if (requestId && !orderId) url.searchParams.set('requestId', requestId); else url.searchParams.delete('requestId');
    if (orderId) url.searchParams.set('orderId', orderId); else url.searchParams.delete('orderId');
    if (view === 'users' && usersTab) url.searchParams.set('tab', usersTab); else url.searchParams.delete('tab');
    url.searchParams.delete('customerOrderId');
    if (view === 'orders' && orderSearch) url.searchParams.set('orderSearch', orderSearch);
    else url.searchParams.delete('orderSearch');
    const history = window.history;
    const state = { ...history.state };
    if (orderEntry) state.orderAudit = orderEntry; else delete state.orderAudit;
    history[push ? 'pushState' : 'replaceState'](state, '', `${url.pathname}${url.search}${url.hash}`);
}

export function AdminConsole({ initialRequestId, initialOrderId, initialView, initialTab, initialCustomerOrderId, initialOrderSearch, pipelineMap }: {
    initialRequestId: string;
    initialOrderId?: string;
    initialView?: string;
    initialTab?: string;
    initialCustomerOrderId?: string;
    initialOrderSearch?: string;
    pipelineMap?: PipelineMap;
}) {
    const [view, setView] = useState<View>(() => initialCustomerOrderId ? 'users' : initialOrderId || initialOrderSearch || isAdminConsoleId(initialRequestId) ? 'orders' : parseView(initialView));
    const [usersTab, setUsersTab] = useState<UsersTab>(() => (initialCustomerOrderId || initialTab === 'table' ? 'table' : 'stats'));
    const [customerOrderId, setCustomerOrderId] = useState(initialCustomerOrderId);
    const [searchOpen, setSearchOpen] = useState(false);
    const mainRef = useRef<HTMLElement>(null);
    const scrollTop = useCallback(() => {
        if (mainRef.current) mainRef.current.scrollTop = 0;
        window.scrollTo({ top: 0 });
    }, []);
    const [selection, setSelection] = useState<Selection | null>(() => {
        if (initialCustomerOrderId) return null;
        if (initialOrderId) return { requestId: null, orderId: initialOrderId };
        return isAdminConsoleId(initialRequestId) ? { requestId: initialRequestId, orderId: null } : null;
    });
    const showingOrderList = view === 'orders' && !selection;
    const orderListRef = useRef<HTMLDivElement>(null);
    const savedOrderScroll = useRef<{ tableTop: number; tableLeft: number; mainTop: number; pageTop: number }>(null);
    const saveOrderScroll = useCallback(() => {
        const table = orderListRef.current;
        if (!showingOrderList || !table) return;
        savedOrderScroll.current = {
            tableTop: table.scrollTop,
            tableLeft: table.scrollLeft,
            mainTop: mainRef.current?.scrollTop ?? 0,
            pageTop: window.scrollY,
        };
    }, [showingOrderList]);

    useLayoutEffect(() => {
        const position = savedOrderScroll.current;
        const table = orderListRef.current;
        if (!showingOrderList || !position || !table) return;
        savedOrderScroll.current = null;
        table.scrollTop = position.tableTop;
        table.scrollLeft = position.tableLeft;
        if (mainRef.current) mainRef.current.scrollTop = position.mainTop;
        window.scrollTo({ top: position.pageTop });
    }, [showingOrderList]);

    const [detailSummary, setDetailSummary] = useState<OrderAuditSummary | null>(null);
    const [search, setSearch] = useState('');
    const [searchError, setSearchError] = useState<string | null>(null);
    const [syncedAt, setSyncedAt] = useState<string | null>(null);
    const [refreshVersion, setRefreshVersion] = useState(0);

    const [overview, setOverview] = useState<ConsoleOverview | null>(null);
    const [overviewError, setOverviewError] = useState<string | null>(null);

    const [inventory, setInventory] = useState<readonly ApifyAccountCreditInventoryRow[] | null>(null);
    const [inventoryError, setInventoryError] = useState<string | null>(null);
    const [inventoryActionError, setInventoryActionError] = useState<string | null>(null);
    const [busySlot, setBusySlot] = useState<ApifyCredentialSlot | null>(null);
    const [paidBusy, setPaidBusy] = useState(false);

    const [orders, setOrders] = useState<readonly AdminOrderRow[]>([]);
    const [ordersCursor, setOrdersCursor] = useState<string | null>(null);
    const [ordersLoading, setOrdersLoading] = useState(true);
    const [ordersError, setOrdersError] = useState<string | null>(null);
    const ordersSequence = useRef(0);
    const [orderSearch, setOrderSearch] = useState(initialOrderSearch ?? '');
    const exactOrderSearchId = orderSearchRequestId(orderSearch);
    const changeOrderSearch = (value: string) => {
        setOrderSearch(value);
        const url = new URL(window.location.href);
        const requestId = orderSearchRequestId(value);
        if (requestId) url.searchParams.set('orderSearch', requestId);
        else url.searchParams.delete('orderSearch');
        if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
    };
    const [orderFilters, setOrderFilters] = useState<OrderFilters>({ status: '', from: '', to: '', sort: 'paidAt' });
    const [orderListRefreshVersion, setOrderListRefreshVersion] = useState(0);
    const filteredOrders = useFilteredOrders(orderFilters, orderListRefreshVersion, exactOrderSearchId);
    const [detailAttempt, setDetailAttempt] = useState(0);
    const [orderDetail, setOrderDetail] = useState<{ key: string; order: AdminOrderRow | null; error?: string }>();
    const selectedOrderId = selection?.orderId;
    const selectedRequestId = selectedOrderId ? null : selection?.requestId;
    const detailKey = `${selectedOrderId ?? ''}:${selectedRequestId ?? ''}:${refreshVersion}:${detailAttempt}`;

    const loadOverview = useCallback(async () => {
        setOverviewError(null);
        try {
            setOverview(await requestJson('/api/admin/overview', overviewSchema));
        } catch (caught) {
            setOverviewError(errorMessage(caught, '개요 지표를 불러오지 못했습니다.'));
        }
    }, []);

    const loadInventory = useCallback(async () => {
        setInventoryError(null);
        try {
            setInventory((await requestJson('/api/admin/apify-accounts', inventoryEnvelopeSchema)).inventory);
            setInventoryActionError(null);
        } catch (caught) {
            setInventory(null);
            setInventoryError(errorMessage(caught, '계정 상태를 불러오지 못했습니다.'));
        }
    }, []);

    const loadOrders = useCallback(async (cursor: string | null) => {
        const sequence = ordersSequence.current + 1;
        ordersSequence.current = sequence;
        setOrdersLoading(true);
        setOrdersError(null);
        const params = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
        if (cursor) params.set('cursor', cursor);
        try {
            const payload = await requestJson(`/api/admin/orders?${params.toString()}`, adminOrdersSchema);
            if (ordersSequence.current !== sequence) return;
            setOrders(previous => (cursor ? [...previous, ...payload.rows] : payload.rows));
            setOrdersCursor(payload.nextCursor);
        } catch (caught) {
            if (ordersSequence.current !== sequence) return;
            if (!cursor) { setOrders([]); setOrdersCursor(null); }
            setOrdersError(errorMessage(caught, '주문 목록을 불러오지 못했습니다.'));
        } finally {
            if (ordersSequence.current === sequence) setOrdersLoading(false);
        }
    }, []);

    // Re-reads one order and swaps it into the loaded list, keeping the pages already open.
    const refreshOrderRow = useCallback(async (orderId: string) => {
        try {
            const page = await requestJson(`/api/admin/orders?${new URLSearchParams({ orderId })}`, adminOrdersSchema);
            const fresh = page.rows[0];
            if (fresh) setOrders(previous => previous.map(row => (row.orderId === orderId ? fresh : row)));
        } catch {
            // The list keeps its row until the next refresh.
        }
    }, []);

    const refreshAll = useCallback((includeOrderList = true) => {
        const requests = [loadOverview(), loadInventory()];
        if (includeOrderList) requests.push(loadOrders(null));
        void Promise.allSettled(requests)
            .then(() => setSyncedAt(new Date().toISOString()));
    }, [loadInventory, loadOrders, loadOverview]);

    useEffect(() => { refreshAll(); }, [refreshAll]);

    useEffect(() => {
        if (!selectedOrderId && !selectedRequestId) return;
        const controller = new AbortController();
        const params = selectedOrderId ? new URLSearchParams({ orderId: selectedOrderId })
            : new URLSearchParams({ requestId: selectedRequestId ?? '' });
        void requestJson(`/api/admin/orders?${params}`, adminOrdersSchema, { signal: controller.signal }).then(page => {
            if (!controller.signal.aborted) setOrderDetail({ key: detailKey, order: page.rows[0] ?? null });
        }).catch(caught => {
            if (!controller.signal.aborted) setOrderDetail({ key: detailKey, order: null, error: errorMessage(caught) });
        });
        return () => controller.abort();
    }, [detailKey, selectedOrderId, selectedRequestId]);

    const refreshVisible = () => {
        setRefreshVersion(version => version + 1);
        if (!selection) setOrderListRefreshVersion(version => version + 1);
        refreshAll(!selection);
    };

    const toggleExclusion = useCallback(async (row: ApifyAccountCreditInventoryRow) => {
        setBusySlot(row.credentialSlot);
        setInventoryActionError(null);
        try {
            const body = await requestJson('/api/admin/apify-accounts', inventoryEnvelopeSchema, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ credentialSlot: row.credentialSlot, excluded: !row.manuallyExcluded }),
            });
            setInventory(body.inventory);
        } catch (caught) {
            setInventoryActionError(errorMessage(caught, '배차 상태를 저장하지 못했습니다.'));
        } finally {
            setBusySlot(null);
        }
    }, []);

    const refreshPaid = useCallback(async () => {
        setPaidBusy(true);
        setInventoryActionError(null);
        try {
            const body = await requestJson('/api/admin/apify-accounts', inventoryEnvelopeSchema, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'refresh-paid-secondary' }),
            });
            setInventory(body.inventory);
        } catch (caught) {
            setInventoryActionError(errorMessage(caught, '유료 계정 잔액을 새로고침하지 못했습니다.'));
            // The refresh may still have landed server-side; show the latest snapshot.
            void loadInventory();
        } finally {
            setPaidBusy(false);
        }
    }, [loadInventory]);

    const showList = useCallback((next: View, resetScroll = true) => {
        setView(next);
        setSelection(null);
        setDetailSummary(null);
        setInventoryActionError(null);
        setSearchError(null);
        if (resetScroll) scrollTop();
    }, [scrollTop]);

    const go = useCallback((next: View) => {
        const entry = orderAuditHistory(window.history.state);
        if (next === 'orders' && selection && entry && entry !== 'list') {
            window.history.back();
            return;
        }
        if (!selection || !entry) savedOrderScroll.current = null;
        setCustomerOrderId(undefined);
        showList(next);
        writeLocation(
            next, null, next === 'users' ? usersTab : undefined,
            entry === 'list' && next === 'orders' ? 'list' : undefined,
            entry === 'list' && next !== 'orders',
            exactOrderSearchId,
        );
    }, [exactOrderSearchId, selection, showList, usersTab]);

    const switchUsersTab = useCallback((next: UsersTab) => {
        setUsersTab(next);
        setCustomerOrderId(undefined);
        writeLocation('users', null, next);
        scrollTop();
    }, [scrollTop]);

    const showDetail = useCallback((target: Selection, resetScroll = true) => {
        setView('orders');
        setSelection(target);
        setDetailAttempt(value => value + 1);
        setDetailSummary(null);
        setSearchError(null);
        if (resetScroll) scrollTop();
    }, [scrollTop]);

    const openDetail = useCallback((target: Selection, pushHistory = false) => {
        saveOrderScroll();
        const entry = { orderId: target.orderId, requestId: target.requestId };
        const previousEntry = orderAuditHistory(window.history.state);
        if (showingOrderList) writeLocation('orders', null, undefined, 'list', false, exactOrderSearchId);
        const push = showingOrderList || pushHistory;
        writeLocation('orders', target.requestId, undefined, push || previousEntry ? entry : undefined, push, exactOrderSearchId, target.orderId);
        showDetail(target);
    }, [exactOrderSearchId, saveOrderScroll, showDetail, showingOrderList]);

    const openRequestAudit = (requestId: string) => openDetail({ orderId: null, requestId });
    const openOrder = useCallback((order: AdminOrderRow, exactRequestId?: string) => {
        openDetail({ orderId: exactRequestId ? null : order.orderId, requestId: exactRequestId ?? order.requestId, order });
    }, [openDetail]);

    useEffect(() => {
        const pathname = window.location.pathname;
        const onPopState = (event: PopStateEvent) => {
            if (window.location.pathname !== pathname) return;
            const params = new URLSearchParams(window.location.search);
            if (params.get('view') === 'orders') {
                const requestSearch = orderSearchRequestId(params.get('orderSearch') ?? '');
                setOrderSearch(previous => requestSearch ?? (orderSearchRequestId(previous) ? '' : previous));
            }
            const entry = orderAuditHistory(event.state);
            if (entry && entry !== 'list') {
                saveOrderScroll();
                showDetail(entry, false);
                return;
            }
            const auditOrderId = params.get('orderId') ?? '';
            if (isAdminConsoleId(auditOrderId)) {
                showDetail({ requestId: null, orderId: auditOrderId }, false);
                return;
            }
            const requestId = params.get('requestId') ?? '';
            if (isAdminConsoleId(requestId)) {
                showDetail({ requestId, orderId: null }, false);
                return;
            }
            const orderId = params.get('customerOrderId') ?? '';
            setCustomerOrderId(isAdminConsoleId(orderId) ? orderId : undefined);
            if (params.get('view') === 'users') setUsersTab(params.get('tab') === 'table' ? 'table' : 'stats');
            showList(parseView(params.get('view') ?? undefined), false);
        };
        window.addEventListener('popstate', onPopState);
        return () => window.removeEventListener('popstate', onPopState);
    }, [saveOrderScroll, showDetail, showList]);

    useEffect(() => {
        const entry = orderAuditHistory(window.history.state);
        if (entry && entry !== 'list') showDetail(entry);
    }, [showDetail]);

    const onSearch = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const value = search.trim();
        setSearchError(null);
        if (isAdminConsoleId(value)) { openDetail({ requestId: value.toLowerCase(), orderId: null }); setSearch(''); setSearchOpen(false); return; }
        const target = value.replace(/^@+/, '').toLowerCase();
        const match = orders.find(row => row.targetInstagramId.toLowerCase() === target);
        if (match) { openOrder(match); setSearch(''); setSearchOpen(false); return; }
        setSearchError(target ? '불러온 주문에서 찾지 못했습니다. 요청 ID로 검색해 보세요.' : null);
    };

    const orderAttention = useMemo(() => orders.filter(row => {
        const tone = adminOrderStatus(row).tone;
        return tone === 'warn' || tone === 'block';
    }).length, [orders]);
    const accountAttention = useMemo(() => (inventory ?? []).filter(row => {
        const tone = accountTone(row).tone;
        return tone === 'warn' || tone === 'block';
    }).length, [inventory]);
    const counts: Partial<Record<View, number>> = {
        overview: orderAttention + accountAttention,
        orders: orderAttention,
        accounts: accountAttention,
    };

    const loadedOrderDetail = orderDetail?.key === detailKey ? orderDetail : undefined;
    const currentOrder = loadedOrderDetail?.order ?? null;
    const currentRequestId = currentOrder ? currentOrder.requestId : selection?.requestId ?? null;
    const selectedTarget = currentOrder?.targetInstagramId ?? selection?.order?.targetInstagramId ?? detailSummary?.targetInstagramId;
    const header = selection
        ? { title: `@${selectedTarget ?? '주문'}`, description: currentRequestId ? `주문 · 요청 ${currentRequestId}` : `주문 ${selectedOrderId ?? ''}` }
        : TITLES[view];

    let body: ReactNode;
    if (selection) {
        if (!loadedOrderDetail) body = <Loading label="주문 상세를 불러오는 중…" />;
        else if (loadedOrderDetail.error || (selectedOrderId && !currentOrder)) body = <ErrorNotice
            message={loadedOrderDetail.error ? '주문 상세를 불러오지 못했습니다.' : '해당 주문을 찾지 못했습니다.'}
            onRetry={() => setDetailAttempt(value => value + 1)}
        />;
        else body = <div className="ac-stack">
            {currentOrder && !selectedOrderId
                ? <div className="ac-row"><button type="button" className="ac-btn ac-btn--sm"
                    onClick={() => openDetail({ orderId: currentOrder.orderId, requestId: currentOrder.requestId, order: currentOrder }, true)}>
                    현재 주문 감사 열기
                </button></div> : null}
            {currentOrder && !currentOrder.retainedOrder && ['paid', 'analysis_in_progress'].includes(currentOrder.orderStatus)
                ? <OrderLiveProgress key={currentOrder.orderId} orderId={currentOrder.orderId} /> : null}
            {currentOrder
                ? <OrderHoldControl
                    key={`hold:${currentOrder.orderId}:${currentOrder.hold?.heldAt ?? 'none'}`}
                    orderId={currentOrder.orderId}
                    hold={currentOrder.hold ?? null}
                    holdable={currentOrder.holdable === true}
                    onChanged={() => {
                        setDetailAttempt(value => value + 1);
                        setOrderListRefreshVersion(version => version + 1);
                        void loadOverview();
                        void refreshOrderRow(currentOrder.orderId);
                    }}
                /> : null}
            {currentOrder?.failureCause ? <OrderFailureCause cause={currentOrder.failureCause} /> : null}
            {currentOrder ? <OrderTimeline order={currentOrder} /> : null}
            <OrderDetailView
                key={`${selectedOrderId ?? 'order'}:${currentRequestId ?? ''}`}
                requestId={currentRequestId}
                order={currentOrder}
                onSummary={setDetailSummary}
                costRefreshKey={refreshVersion}
                onRetryOrder={currentOrder ? undefined : () => setDetailAttempt(value => value + 1)}
            />
        </div>;
    } else if (view === 'overview') {
        body = <OverviewView
            overview={overview}
            overviewError={overviewError}
            onRetryOverview={() => void loadOverview()}
            inventory={inventory}
            inventoryError={inventoryError}
            orders={orders}
            ordersLoading={ordersLoading}
            onOpenOrder={openOrder}
            onOpenAccounts={() => go('accounts')}
            onOpenOrders={() => go('orders')}
        />;
    } else if (view === 'users') {
        body = <UsersView tab={usersTab} customerOrderId={customerOrderId} refreshVersion={refreshVersion} onRefresh={refreshVisible} />;
    } else if (view === 'feedback') {
        body = <ResultFeedbackView key={refreshVersion} />;
    } else if (view === 'accounts') {
        body = <AccountsView
            inventory={inventory}
            loadError={inventoryError}
            actionError={inventoryActionError}
            busySlot={busySlot}
            paidBusy={paidBusy}
            onRetry={() => void loadInventory()}
            onToggle={row => void toggleExclusion(row)}
            onRefreshPaid={() => void refreshPaid()}
        />;
    } else if (view === 'pipeline') {
        body = pipelineMap ? <PipelineView map={pipelineMap} /> : <p className="ac-alert ac-alert--soft">파이프라인 맵을 불러오지 못했습니다.</p>;
    } else if (view === 'preflight') {
        body = <PreflightView refreshVersion={refreshVersion} />;
    }

    const fixedLayout = !selection && (view === 'orders' || view === 'preflight' || view === 'feedback' || (view === 'users' && usersTab === 'table'));

    return <div className="ac-app">
        <aside className="ac-side">
            <Link className="ac-brand" href="/admin0min" aria-label="위장여사친 판독기 운영 콘솔 처음으로">
                <Image src="/logo.png" alt="" width={34} height={34} className="ac-brand-logo" priority />
                <span><b>위장여사친 <em>판독기</em></b><small>운영 콘솔 · production</small></span>
            </Link>
            <nav className="ac-nav" aria-label="콘솔 메뉴">
                <div className="ac-nav-label">운영</div>
                {VIEWS.map(item => <button
                    key={item}
                    type="button"
                    className={`ac-nav-btn${view === item ? ' is-active' : ''}`}
                    aria-current={view === item ? 'page' : undefined}
                    onClick={() => go(item)}
                >
                    <NavIcon view={item} />{TITLES[item].title}
                    {counts[item] ? <span className="ac-nav-count">{counts[item]}</span> : null}
                </button>)}
            </nav>
            <div className="ac-side-bottom">
                <ConsoleWorkspaceSwitch active="yeosachin" />
                <div className="ac-side-foot"><span className="ac-live-dot" />operator session<br />응답 캐시 private / no-store<br />확인할 수 없는 값은 <b>미상</b>으로 표시</div>
            </div>
        </aside>
        <main ref={mainRef} className={`ac-main${fixedLayout ? ' is-fixed' : ''}`}><div className="ac-wrap">
            <header className="ac-top">
                <div>
                    <div className="ac-crumb">{selection
                        ? <><button type="button" className="ac-link" onClick={() => go('orders')}>← 주문 감사</button><span>/</span><span className="ac-tabular">@{selectedTarget ?? '주문'}</span></>
                        : <span>운영 콘솔</span>}</div>
                    <h1>{header.title}</h1>
                    <p>{header.description}</p>
                </div>
                <div className="ac-top-tools">
                    {searchOpen || search ? <form className="ac-search" role="search" onSubmit={onSearch}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
                        <label className="ac-sr" htmlFor="ac-search-input">요청 ID 또는 대상 검색</label>
                        <input
                            id="ac-search-input"
                            type="search"
                            value={search}
                            autoFocus
                            placeholder="요청 ID 또는 @대상으로 바로 열기"
                            onChange={event => setSearch(event.target.value)}
                            onKeyDown={event => { if (event.key === 'Escape') { setSearch(''); setSearchOpen(false); setSearchError(null); } }}
                            onBlur={() => { if (!search) setSearchOpen(false); }}
                        />
                    </form> : <button type="button" className="ac-icon-btn ac-icon-btn--lg" onClick={() => setSearchOpen(true)} aria-label="요청 ID 또는 대상으로 주문 열기" title="요청 ID 또는 @대상으로 주문 열기">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
                        <span>주문 바로 열기</span>
                    </button>}
                    <span className="ac-meta">{syncedAt ? `동기화 ${formatDateTime(syncedAt)}` : '동기화 중'}</span>
                    <button type="button" className="ac-btn" onClick={refreshVisible}>새로고침</button>
                </div>
            </header>
            {view === 'users' && !selection ? <div className="ac-subtabs" role="tablist" aria-label="유저 화면">
                {(['stats', 'table'] as const).map(tab => <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={usersTab === tab}
                    className={usersTab === tab ? 'is-on' : undefined}
                    onClick={() => switchUsersTab(tab)}
                >{tab === 'stats' ? '통계' : 'DB 테이블'}</button>)}
            </div> : null}
            {searchError ? <p className="ac-alert ac-alert--soft" role="status">{searchError}</p> : null}
            {view === 'orders' && <OrdersView
                rows={orders}
                loading={ordersLoading}
                error={ordersError}
                hasNext={ordersCursor !== null}
                onNext={() => { if (ordersCursor) void loadOrders(ordersCursor); }}
                onRetry={() => void loadOrders(null)}
                onOpen={openOrder}
                onOpenAudit={openRequestAudit}
                orderFilters={orderFilters}
                onOrderFiltersChange={setOrderFilters}
                filteredOrders={filteredOrders}
                query={orderSearch}
                onQueryChange={changeOrderSearch}
                hidden={!showingOrderList}
                scrollRef={orderListRef}
            />}
            {body}
        </div></main>
    </div>;
}
