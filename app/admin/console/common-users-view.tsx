'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import {
    commonUserStatsSchema, commonUsersPageSchema, type CommonUserRow, type CommonUserScope, type CommonUserService,
    type CommonUserStats,
} from '@/lib/contracts/admin-common-users';
import { ADMIN_CONSOLE_PATH } from '@/lib/contracts/admin-console';
import { PAGE_SIZE, errorMessage, requestJson } from './console-data';
import { Chip, EmptyRow, Segmented } from './console-ui';
import { CommonUserDrawer, ServiceTag } from './common-user-drawer';
import {
    cherryArmLabel, count, dateOnly, dateTime, genderLabel, personLabel, phoneLabel, servicesOf, subscriptionStatus,
    visibleEmail, withdrawalPurged, withdrawalStatus, won,
} from './common-users-data';
import { CommonUsersStats } from './common-users-stats';
import { TablePanel, TableTools } from './table-panel';

export type CommonUsersTab = 'stats' | 'table';
export const parseCommonUsersTab = (value: unknown): CommonUsersTab => (value === 'table' ? 'table' : 'stats');

const userIdSchema = z.string().uuid();
const DB_VIEWS = [
    { value: 'yeosachin', label: '위장여사친판독기' }, { value: 'cherry', label: '체리' }, { value: 'all', label: '전체' },
] as const;

function yeosachinPayment(part: NonNullable<CommonUserRow['yeosachin']>): ReactNode {
    if (part.paid_order_count === 0) return <span className="ac-muted">결제 없음</span>;
    const reversals = [
        { key: 'refunded', label: '환불', value: part.refunded_order_count, tone: 'none' as const },
        { key: 'partial', label: '부분 환불', value: part.partially_refunded_order_count, tone: 'none' as const },
        { key: 'cancelled', label: '취소', value: part.cancelled_order_count, tone: 'none' as const },
        { key: 'pending', label: '환불 대기', value: part.refund_pending_order_count, tone: 'warn' as const },
    ].filter(item => item.value > 0);
    return <>
        <b className="ac-strong">결제 {count(part.paid_order_count)}건 · {won(part.paid_amount_krw)}</b>
        {reversals.length ? <span className="ac-cu-chips ac-cu-inline">
            {reversals.map(item => <Chip key={item.key} tone={item.tone}>{item.label} {count(item.value)}건</Chip>)}
        </span> : null}
        {part.last_paid_at ? <span className="ac-sub">마지막 결제 {dateOnly(part.last_paid_at)}</span> : null}
    </>;
}

function cherrySubscription(part: NonNullable<CommonUserRow['cherry']>): ReactNode {
    const subscription = part.subscription;
    if (!subscription) return <span className="ac-muted">구독 없음</span>;
    const status = subscriptionStatus(subscription);
    const grant = subscription.payment_provider === 'grant';
    return <>
        <span className="ac-cu-chips">
            <Chip tone={status.tone}>{status.label}</Chip>
            {grant ? <Chip tone="restricted">무료 이용권</Chip> : null}
            {subscription.refunded_krw ? <Chip tone="none">환불 {won(subscription.refunded_krw)}</Chip> : null}
            {subscription.refund_open_krw ? <Chip tone="warn">환불 대기 {won(subscription.refund_open_krw)}</Chip> : null}
        </span>
        <span className="ac-sub">
            {grant ? '0원' : `월 ${won(subscription.price_krw)} · ${count(subscription.payment_count)}회 결제`} · {status.when}
            {part.subscription_count > 1 ? ` · 구독 ${count(part.subscription_count)}개` : ''}
        </span>
    </>;
}

function serviceCells(row: CommonUserRow, service: CommonUserService) {
    const y = row.yeosachin;
    const c = row.cherry;
    const unknown = <span className="ac-muted">미상</span>;
    if (service === 'yeosachin' && y) return {
        pay: yeosachinPayment(y),
        ids: <>preflight <b>{count(y.lead_input_count)}</b>회</>,
        source: y.signup_source ?? unknown,
        joined: dateTime(y.joined_at),
        seen: dateOnly(y.last_seen_at),
    };
    if (service === 'cherry' && c) return {
        pay: cherrySubscription(c),
        ids: <>ID 조회 <b>{count(c.lookup_count)}</b>회</>,
        source: <>{c.signed_up_via_cherry ? '체리로 가입' : '판독기 회원'}{c.reserved ? <> <Chip tone="restricted">사전예약자</Chip></> : null}
            <span className="ac-sub">{cherryArmLabel(c) ?? '변형·유입 미상'}</span></>,
        joined: dateTime(c.joined_at),
        seen: dateOnly(c.last_seen_at),
    };
    return null;
}

function NameCell({ row, rowSpan, onOpen }: { row: CommonUserRow; rowSpan: number; onOpen: (id: string) => void }) {
    const withdrawal = withdrawalStatus(row);
    const name = personLabel(row);
    return <td rowSpan={rowSpan} className="ac-cu-person ac-cu-name">
        <div className="ac-cu-name-line">
            <b className="ac-strong">{name}</b>
            {withdrawal ? <Chip tone={withdrawal.tone}>{withdrawal.label}</Chip> : null}
            {row.memo_count ? <span className="ac-cu-memo-dot" title={`메모 ${row.memo_count}개`}>메모 {count(row.memo_count)}</span> : null}
            <button type="button" className="ac-cu-open" aria-haspopup="dialog" aria-label={`${name} 상세 열기`} onClick={() => onOpen(row.id)}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-8 8M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4" /></svg>
                열기
            </button>
        </div>
        <span className="ac-sub">{withdrawalPurged(row) ? '—' : row.nickname ?? '닉네임 없음'}</span>
    </td>;
}

function PersonCells({ row, rowSpan }: { row: CommonUserRow; rowSpan: number }) {
    const phone = withdrawalPurged(row) ? null : phoneLabel(row);
    return <>
        <td rowSpan={rowSpan} className="ac-cu-person"><span>{visibleEmail(row) ?? '—'}</span><span className="ac-sub">{phone ?? '휴대전화 없음'}</span></td>
        <td rowSpan={rowSpan} className="ac-cu-person">{genderLabel(row.gender)} · {row.birthyear || '미상'}</td>
    </>;
}

function UsersTable({ scope, onScopeChange, orderId, totals, refreshVersion, onRefresh }: {
    scope: CommonUserScope;
    onScopeChange: (scope: CommonUserScope) => void;
    orderId?: string;
    totals: CommonUserStats['totals'] | null;
    refreshVersion: number;
    onRefresh: () => void;
}) {
    const [search, setSearch] = useState('');
    const [debounced, setDebounced] = useState('');
    const [withdrawnOnly, setWithdrawnOnly] = useState(false);
    const [rows, setRows] = useState<CommonUserRow[]>([]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [open, setOpen] = useState<string | null>(null);
    const sequence = useRef(0);
    const loadedPages = useRef(0);
    const lastRefresh = useRef(refreshVersion);
    const openedFromOrder = useRef(false);
    const listScope: CommonUserScope = orderId ? 'all' : scope;

    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(search.trim()), 300);
        return () => window.clearTimeout(timer);
    }, [search]);

    const load = useCallback(async (cursor: string | null, pages = 1, keepRowsOnError = false) => {
        const current = sequence.current + 1;
        sequence.current = current;
        setLoading(true);
        setError(null);
        const params = orderId ? new URLSearchParams({ orderId }) : new URLSearchParams({ scope: listScope, pageSize: String(PAGE_SIZE) });
        const requestedId = userIdSchema.safeParse(debounced);
        const exactUserId = !orderId && requestedId.success ? requestedId.data : null;
        if (debounced && !exactUserId) params.set('search', debounced.slice(0, 100));
        if (withdrawnOnly && !orderId) params.set('withdrawnOnly', 'true');
        try {
            const fetched: CommonUserRow[] = [];
            let next = cursor;
            let pageCount = 0;
            do {
                if (next) params.set('cursor', next); else params.delete('cursor');
                const body = exactUserId ? await requestJson('/api/admin/common-users', commonUsersPageSchema, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId: exactUserId, scope: listScope, ...(withdrawnOnly ? { withdrawnOnly } : {}) }),
                }) : await requestJson(`/api/admin/common-users?${params.toString()}`, commonUsersPageSchema);
                if (sequence.current !== current) return;
                fetched.push(...body.rows);
                next = body.nextCursor;
                pageCount += 1;
            } while (next && pageCount < pages);
            loadedPages.current = cursor ? loadedPages.current + pageCount : pageCount;
            setRows(previous => (cursor ? [...previous, ...fetched.filter(row => !previous.some(item => item.id === row.id))] : fetched));
            setNextCursor(next);
            if (orderId && !openedFromOrder.current && fetched[0]) {
                openedFromOrder.current = true;
                setOpen(fetched[0].id);
            }
        } catch (caught) {
            if (sequence.current !== current) return;
            if (!cursor && !keepRowsOnError) { setRows([]); setNextCursor(null); }
            setError(errorMessage(caught, '유저 목록을 불러오지 못했습니다.'));
        } finally {
            if (sequence.current === current) setLoading(false);
        }
    }, [debounced, listScope, orderId, withdrawnOnly]);

    useEffect(() => {
        const refreshing = lastRefresh.current !== refreshVersion;
        lastRefresh.current = refreshVersion;
        void load(null, refreshing ? Math.max(1, loadedPages.current) : 1, refreshing);
    }, [load, refreshVersion]);

    const resetList = () => {
        sequence.current += 1;
        loadedPages.current = 0;
        setOpen(null);
        setRows([]);
        setNextCursor(null);
        setLoading(true);
    };
    const changeWithdrawalFilter = (next: boolean) => { resetList(); setWithdrawnOnly(next); };
    const changeScope = (next: CommonUserScope) => { if (next === scope) return; resetList(); onScopeChange(next); };

    const all = listScope === 'all';
    const columns = all ? 9 : 8;
    const filtered = Boolean(debounced) || withdrawnOnly;
    const total = totals && !filtered
        ? all ? `${count(totals.all.signups)}명 (중복 제거)` : `${count(totals[listScope].signups)}명`
        : null;
    const selected = rows.find(row => row.id === open);
    const updateRow = useCallback((userId: string, patch: Partial<CommonUserRow>) => {
        setRows(previous => previous.map(row => (row.id === userId ? { ...row, ...patch } : row)));
    }, []);
    const memoCount = useCallback((userId: string, value: number) => updateRow(userId, { memo_count: value }), [updateRow]);

    return <>
        <TablePanel
            tools={<TableTools
                summary={orderId
                    ? <><b>고객 상세</b><a className="ac-link" href={`${ADMIN_CONSOLE_PATH}?view=orders`}>← 주문 감사</a></>
                    : <>
                        <Segmented label="DB 보기" value={scope} options={DB_VIEWS} onChange={changeScope} />
                        <span className="ac-muted">{total ? `${total} · ` : ''}가입 최신순 · 행에 마우스를 올리면 나오는 ‘열기’로 상세 보기</span>
                    </>}
                search={orderId ? undefined : { value: search, onChange: setSearch, label: '유저 검색', placeholder: '유저 ID · 이름 · 카카오 닉네임 · 이메일 · 휴대전화' }}
                filters={orderId ? undefined : <label className="ac-field">계정 상태
                    <select value={withdrawnOnly ? 'withdrawn' : 'all'} onChange={event => changeWithdrawalFilter(event.target.value === 'withdrawn')}>
                        <option value="all">전체 계정</option>
                        <option value="withdrawn">탈퇴 계정만</option>
                    </select>
                </label>}
                activeFilters={withdrawnOnly && !orderId
                    ? [{ key: 'withdrawn', label: '탈퇴 계정만', onClear: () => changeWithdrawalFilter(false) }]
                    : []}
            />}
            error={error}
            onRetry={() => void load(null, Math.max(1, loadedPages.current), rows.length > 0)}
            loading={loading}
            loadedLabel={`${count(rows.length)}명 불러옴`}
            hasNext={!error && nextCursor !== null}
            onLoadMore={() => { if (nextCursor) void load(nextCursor); }}
        >
            <table className={`ac-table ac-cu-db${all ? ' is-all' : ''}`}>
                <caption className="ac-sr">유저 DB</caption>
                <thead><tr>
                    <th scope="col">유저</th>
                    {all ? <th scope="col">서비스</th> : null}
                    <th scope="col">{listScope === 'cherry' ? '구독 정보' : listScope === 'yeosachin' ? '결제 정보' : '구독 · 결제 정보'}</th>
                    <th scope="col" className="ac-num">ID 입력 횟수</th>
                    <th scope="col">연락처</th>
                    <th scope="col">성별 · 출생연도</th>
                    <th scope="col">유입 경로</th>
                    <th scope="col">가입일시</th>
                    <th scope="col">최근 방문일자</th>
                </tr></thead>
                {rows.length === 0 && !loading ? <tbody><EmptyRow colSpan={columns}>
                    {error ? '유저 정보를 확인할 수 없습니다.' : orderId ? '이 주문에 연결된 유저가 없습니다.' : '조건에 맞는 유저가 없습니다.'}
                </EmptyRow></tbody> : null}
                {rows.map(row => {
                    const services = servicesOf(row, listScope);
                    if (services.length === 0) return null;
                    return <tbody key={row.id} className="ac-cu-group">
                        {services.map((service, index) => {
                            const cells = serviceCells(row, service)!;
                            return <tr key={service} className={index > 0 ? 'ac-cu-sub' : undefined}>
                                {index === 0 ? <NameCell row={row} rowSpan={services.length} onOpen={setOpen} /> : null}
                                {all ? <td><ServiceTag service={service} /></td> : null}
                                <td>{cells.pay}</td>
                                <td className="ac-num">{cells.ids}</td>
                                {index === 0 ? <PersonCells row={row} rowSpan={services.length} /> : null}
                                <td>{cells.source}</td>
                                <td className="ac-muted">{cells.joined}</td>
                                <td className="ac-muted">{cells.seen}</td>
                            </tr>;
                        })}
                    </tbody>;
                })}
            </table>
        </TablePanel>
        {selected ? <CommonUserDrawer
            key={selected.id}
            row={selected}
            refreshVersion={refreshVersion}
            error={error}
            onRefresh={onRefresh}
            onClose={() => setOpen(null)}
            onMemoCount={memoCount}
            onDemographicsRemoved={userId => {
                sequence.current += 1;
                updateRow(userId, { gender: null, birthyear: null, retained_demographics: false });
                onRefresh();
            }}
        /> : null}
    </>;
}

/** 유저 menu of both consoles: 통계 and DB tabs over both services' members. */
export function CommonUsersView({ tab, onTabChange, customerOrderId, refreshVersion, onRefresh, initialScope = 'all' }: {
    tab: CommonUsersTab;
    onTabChange: (tab: CommonUsersTab) => void;
    customerOrderId?: string;
    refreshVersion: number;
    onRefresh: () => void;
    initialScope?: CommonUserScope;
}) {
    const [scope, setScope] = useState<CommonUserScope>(initialScope);
    const [totals, setTotals] = useState<CommonUserStats['totals'] | null>(null);
    const showTable = tab === 'table' || Boolean(customerOrderId);

    useEffect(() => {
        if (!showTable) return;
        const controller = new AbortController();
        void requestJson('/api/admin/common-users/stats', commonUserStatsSchema, { signal: controller.signal })
            .then(stats => { if (!controller.signal.aborted) setTotals(stats.totals); })
            .catch(() => { /* The table works without totals. */ });
        return () => controller.abort();
    }, [refreshVersion, showTable]);

    return <>
        {customerOrderId ? null : <div className="ac-subtabs" role="tablist" aria-label="유저 화면">
            {(['stats', 'table'] as const).map(item => <button
                key={item}
                type="button"
                role="tab"
                aria-selected={tab === item}
                className={tab === item ? 'is-on' : undefined}
                onClick={() => onTabChange(item)}
            >{item === 'stats' ? '통계' : 'DB'}</button>)}
        </div>}
        {showTable
            ? <UsersTable key={customerOrderId ?? 'list'} scope={scope} onScopeChange={setScope} orderId={customerOrderId}
                totals={totals} refreshVersion={refreshVersion} onRefresh={onRefresh} />
            : <CommonUsersStats refreshVersion={refreshVersion} />}
    </>;
}
