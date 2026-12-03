'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { ADMIN_CONSOLE_PATH } from '@/lib/contracts/admin-console';
import { PAGE_SIZE, errorMessage, formatCount, formatDateTime, formatKrw, requestJson } from './console-data';
import { Chip, EmptyRow, ErrorNotice } from './console-ui';
import { TablePanel, TableTools } from './table-panel';
import { UserOrderHistory } from './user-order-history';
import { UserFeedbackHistory } from './result-feedback-view';
import { UserStatsPanel } from './user-stats-panel';

type UserRow = Record<string, string | number | boolean | null> & { id: string };

const userIdSchema = z.string().uuid();

const usersSchema = z.object({
    rows: z.array(z.object({ id: z.string().uuid() }).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()]))).max(50),
    nextCursor: z.string().nullable(),
});

/** Korean labels for known users columns; any new column still shows under its raw name. */
const FIELD_LABEL: Record<string, string> = {
    id: '유저 ID', email: '이메일', provider: '로그인 수단', name: '이름', nickname: '닉네임',
    phone_number: '전화번호', phone_number_normalized: '전화번호(정규화)',
    phone_number_verification_source: '전화번호 확인 출처', phone_number_verified_at: '전화번호 확인 시각',
    gender: '성별', birthyear: '출생연도', profile_image: '프로필 사진',
    analysis_count: '분석 횟수', is_paid_user: '유료 사용자', is_unlimited: '무제한',
    account_class: '계정 분류', traffic_class: '트래픽 분류', lifecycle: '계정 상태',
    classification_version: '분류 버전', first_paid_at: '첫 결제 시각', signup_attribution_label: '가입 유입 경로',
    created_at: '가입 시각', updated_at: '수정 시각', withdrawal_state: '회원 탈퇴 상태', withdrawn_at: '탈퇴 시각',
    paid_order_count: '결제 주문 수', refunded_order_count: '환불 주문 수',
    partially_refunded_order_count: '부분 환불 주문 수', cancelled_order_count: '취소 주문 수',
    paid_amount_krw: '누적 결제 금액', last_paid_at: '마지막 결제 시각',
    lead_input_count: '분석 입력 수',
};

const FIELD_ORDER = Object.keys(FIELD_LABEL);

function str(value: UserRow[string]): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function withdrawalStatus(value: UserRow[string]): { tone: 'block' | 'warn'; label: string } | null {
    if (value === 'completed') return { tone: 'block', label: '탈퇴' };
    if (value === 'in_progress' || value === 'database_purged') return { tone: 'warn', label: '탈퇴 처리 중' };
    return null;
}

function withdrawalDataPurged(row: UserRow): boolean {
    return row.withdrawal_state === 'completed' || row.withdrawal_state === 'database_purged';
}

function userLabel(row: UserRow): string {
    if (row.withdrawal_state === 'completed') return '탈퇴한 유저';
    if (row.withdrawal_state === 'database_purged') return '탈퇴 처리 중인 유저';
    return str(row.name) ?? str(row.nickname) ?? '이름 없음';
}

function visibleEmail(row: UserRow): string | null {
    return withdrawalDataPurged(row) ? null : str(row.email);
}

function displayValue(key: string, value: UserRow[string]): string {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'boolean') return value ? '예' : '아니오';
    if (key === 'withdrawal_state') return withdrawalStatus(value)?.label ?? '—';
    if (key === 'paid_amount_krw' && typeof value === 'number') return formatKrw(value);
    if (typeof value === 'number') return formatCount(value);
    if (/_at$/.test(key)) return formatDateTime(value);
    if (key === 'gender') return value === 'female' ? '여성' : value === 'male' ? '남성' : value;
    return value;
}

function paidOrderCountLabel(row: UserRow): string {
    const total = Number(row.paid_order_count ?? 0);
    const reversals = [
        { label: '환불', count: Number(row.refunded_order_count ?? 0) },
        { label: '부분 환불', count: Number(row.partially_refunded_order_count ?? 0) },
        { label: '취소', count: Number(row.cancelled_order_count ?? 0) },
    ].filter(({ count }) => count > 0).map(({ label, count }) => total === 1 ? label : `${label} ${formatCount(count)}건`);
    return `${formatCount(total)}건${reversals.length ? `(${reversals.join(' · ')})` : ''}`;
}

function lifecycleTone(value: UserRow[string]): 'ok' | 'warn' | 'block' | 'none' {
    if (value === 'active') return 'ok';
    if (typeof value === 'string' && /(retired|deleted|blocked|suspend)/.test(value)) return 'block';
    return 'none';
}

function UserDetailDrawer({ row, refreshVersion, error, onRefresh, onClose, onDemographicsRemoved }: {
    row: UserRow;
    refreshVersion: number;
    error: string | null;
    onRefresh: () => void;
    onClose: () => void;
    onDemographicsRemoved: (userId: string) => void;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const pressedBackdrop = useRef(false);
    const withdrawal = withdrawalStatus(row.withdrawal_state);
    const extraKeys = Object.keys(row).filter(key => key !== 'retained_demographics' && !FIELD_ORDER.includes(key)).sort();
    const [removingDemographics, setRemovingDemographics] = useState(false);
    const [demographicsError, setDemographicsError] = useState<string | null>(null);

    const removeDemographics = async () => {
        if (removingDemographics || !window.confirm('이 탈퇴 계정의 보관된 성별과 출생연도를 삭제할까요?')) return;
        setRemovingDemographics(true);
        setDemographicsError(null);
        try {
            await requestJson('/api/admin/users/retained-demographics', z.object({ removed: z.literal(true) }), {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ userId: row.id }),
            });
            onDemographicsRemoved(row.id);
        } catch (caught) {
            setDemographicsError(errorMessage(caught, '보관 정보를 삭제하지 못했습니다.'));
        } finally {
            setRemovingDemographics(false);
        }
    };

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

    return <dialog
        ref={dialogRef}
        className="ac-user-drawer"
        aria-modal="true"
        aria-labelledby="admin-user-drawer-title"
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
                <h2 id="admin-user-drawer-title">{userLabel(row)}</h2>
                {withdrawal ? <Chip tone={withdrawal.tone}>{withdrawal.label}</Chip> : null}
            </div>
            <div className="ac-user-drawer-actions">
                <button type="button" className="ac-btn ac-btn--sm" onClick={onRefresh} aria-label="유저 상세 새로고침">새로고침</button>
                <button type="button" className="ac-btn ac-btn--sm" onClick={onClose} aria-label="유저 상세 닫기">닫기</button>
            </div>
        </header>
        <div className="ac-user-drawer-body">
            <section aria-labelledby="admin-user-account-title">
                <header className="ac-card-h">
                    <h3 id="admin-user-account-title">계정 정보</h3>
                    {row.retained_demographics === true
                        ? <button type="button" className="ac-btn ac-btn--sm" disabled={removingDemographics} onClick={() => void removeDemographics()}>
                            {removingDemographics ? '삭제 중…' : '보관된 성별·출생연도 삭제'}
                        </button>
                        : null}
                </header>
                <ErrorNotice message={error} onRetry={onRefresh} />
                <ErrorNotice message={demographicsError} />
                <dl className="ac-user-fields">
                    {[...FIELD_ORDER.filter(key => key in row), ...extraKeys].map(key => <div key={key}>
                        <dt>{FIELD_LABEL[key] ?? key}<small>{key}</small></dt>
                        <dd>{key === 'profile_image' && str(row[key])
                            ? <a href={str(row[key])!} target="_blank" rel="noreferrer noopener">사진 열기</a>
                            : displayValue(key, key === 'email' ? visibleEmail(row) : row[key] ?? null)}</dd>
                    </div>)}
                </dl>
            </section>
            <UserOrderHistory userId={row.id} refreshVersion={refreshVersion} targetRedacted={withdrawalDataPurged(row)} />
            <UserFeedbackHistory userId={row.id} refreshVersion={refreshVersion} />
        </div>
    </dialog>;
}

export type UsersTab = 'stats' | 'table';

export function UsersView({ tab, customerOrderId, refreshVersion, onRefresh }: { tab: UsersTab; customerOrderId?: string; refreshVersion: number; onRefresh: () => void }) {
    return tab === 'stats' ? <UserStatsPanel /> : <UsersTable key={customerOrderId ?? 'list'} orderId={customerOrderId} refreshVersion={refreshVersion} onRefresh={onRefresh} />;
}

function UsersTable({ orderId, refreshVersion, onRefresh }: { orderId?: string; refreshVersion: number; onRefresh: () => void }) {
    const [search, setSearch] = useState('');
    const [debounced, setDebounced] = useState('');
    const [withdrawnOnly, setWithdrawnOnly] = useState(false);
    const [rows, setRows] = useState<UserRow[]>([]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [open, setOpen] = useState<string | null>(null);
    const sequence = useRef(0);
    const loadedPages = useRef(0);
    const lastRefresh = useRef(refreshVersion);
    const openedFromOrder = useRef(false);

    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(search.trim()), 300);
        return () => window.clearTimeout(timer);
    }, [search]);

    const load = useCallback(async (cursor: string | null, pages = 1, keepRowsOnError = false) => {
        const current = sequence.current + 1;
        sequence.current = current;
        setLoading(true);
        setError(null);
        const params = orderId ? new URLSearchParams({ orderId }) : new URLSearchParams({ pageSize: String(PAGE_SIZE) });
        const requestedId = userIdSchema.safeParse(debounced);
        const exactUserId = !orderId && requestedId.success ? requestedId.data : null;
        if (debounced && !exactUserId) params.set('search', debounced.slice(0, 100));
        if (withdrawnOnly) params.set('withdrawnOnly', 'true');
        try {
            const fetched: UserRow[] = [];
            let next = cursor;
            let pageCount = 0;
            do {
                if (next) params.set('cursor', next); else params.delete('cursor');
                const body = exactUserId ? await requestJson('/api/admin/users', usersSchema, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId: exactUserId, ...(withdrawnOnly ? { withdrawnOnly } : {}) }),
                }) : await requestJson(`/api/admin/users?${params.toString()}`, usersSchema);
                if (sequence.current !== current) return;
                fetched.push(...body.rows);
                next = body.nextCursor;
                pageCount += 1;
            } while (next && pageCount < pages);
            loadedPages.current = cursor ? loadedPages.current + pageCount : pageCount;
            setRows(previous => cursor ? [...previous, ...fetched] : fetched);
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
    }, [debounced, orderId, withdrawnOnly]);

    useEffect(() => {
        const refreshing = lastRefresh.current !== refreshVersion;
        lastRefresh.current = refreshVersion;
        void load(null, refreshing ? Math.max(1, loadedPages.current) : 1, refreshing);
    }, [load, refreshVersion]);

    const changeWithdrawalFilter = (next: boolean) => {
        sequence.current += 1;
        loadedPages.current = 0;
        setWithdrawnOnly(next);
        setOpen(null);
        setRows([]);
        setNextCursor(null);
        setLoading(true);
    };

    const selectedUser = rows.find(row => row.id === open);
    return <>
        <TablePanel
            tools={<TableTools
                summary={orderId
                    ? <><b>고객 상세</b><a className="ac-link" href={`${ADMIN_CONSOLE_PATH}?view=orders`}>← 주문 감사</a></>
                    : <><b>유저 DB</b><span className="ac-muted">가입 최신순 · 이름을 눌러 상세 보기</span></>}
                search={orderId ? undefined : { value: search, onChange: setSearch, label: '유저 검색', placeholder: '유저 ID · 이름 · 닉네임 · 이메일 · 전화번호' }}
                filters={orderId ? undefined : <label className="ac-field">계정 상태
                    <select value={withdrawnOnly ? 'withdrawn' : 'all'} onChange={event => changeWithdrawalFilter(event.target.value === 'withdrawn')}>
                        <option value="all">전체 계정</option>
                        <option value="withdrawn">탈퇴 계정만</option>
                    </select>
                </label>}
                activeFilters={withdrawnOnly
                    ? [{ key: 'withdrawn', label: '탈퇴 계정만', onClear: () => changeWithdrawalFilter(false) }]
                    : []}
            />}
            error={error}
            onRetry={() => void load(null, Math.max(1, loadedPages.current), rows.length > 0)}
            loading={loading}
            loadedLabel={`${rows.length}명 불러옴`}
            hasNext={!error && nextCursor !== null}
            onLoadMore={() => { if (nextCursor) void load(nextCursor); }}
        >
            <table className="ac-table">
                <caption className="ac-sr">유저 목록</caption>
                <thead><tr>
                    <th scope="col">가입 시각</th><th scope="col">이름</th><th scope="col">연락처</th>
                    <th scope="col">성별 · 출생</th><th scope="col">유입 경로</th>
                    <th scope="col" className="ac-num">결제</th><th scope="col" className="ac-num">분석 입력</th>
                    <th scope="col">계정 상태</th>
                </tr></thead>
                <tbody>
                    {rows.length === 0 && !loading ? <EmptyRow colSpan={8}>{error ? '유저 정보를 확인할 수 없습니다.' : orderId ? '이 주문에 연결된 유저가 없습니다.' : '조건에 맞는 유저가 없습니다.'}</EmptyRow> : null}
                    {rows.map(row => {
                        const accountStatus = withdrawalStatus(row.withdrawal_state) ?? {
                            tone: lifecycleTone(row.lifecycle ?? null),
                            label: row.lifecycle === 'retired' ? '비활성' : str(row.lifecycle) ?? '미상',
                        };
                        return (
                            <tr key={row.id}>
                                <td className="ac-muted">{displayValue('created_at', row.created_at ?? null)}</td>
                                <td><button type="button" className="ac-link" aria-haspopup="dialog" onClick={() => setOpen(row.id)}>{userLabel(row)}</button><span className="ac-sub">{str(row.nickname) ?? str(row.provider) ?? ''}</span></td>
                                <td><span>{visibleEmail(row) ?? '—'}</span><span className="ac-sub">{str(row.phone_number) ?? '전화번호 없음'}</span></td>
                                <td>{[displayValue('gender', row.gender ?? null), str(row.birthyear)].filter(value => value && value !== '—').join(' · ') || '—'}</td>
                                <td>{str(row.signup_attribution_label) ?? <span className="ac-muted">미상</span>}</td>
                                <td className="ac-num"><b className="ac-strong">{paidOrderCountLabel(row)}</b><span className="ac-sub">{formatKrw(Number(row.paid_amount_krw ?? 0))}</span></td>
                                <td className="ac-num">{formatCount(Number(row.lead_input_count ?? 0))}</td>
                                <td><Chip tone={accountStatus.tone}>{accountStatus.label}</Chip><span className="ac-sub">{[str(row.account_class), str(row.traffic_class)].filter(Boolean).join(' · ')}</span></td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </TablePanel>
        {selectedUser ? <UserDetailDrawer
            key={selectedUser.id}
            row={selectedUser}
            refreshVersion={refreshVersion}
            error={error}
            onRefresh={onRefresh}
            onClose={() => setOpen(null)}
            onDemographicsRemoved={userId => {
                sequence.current += 1;
                setRows(previous => previous.map(row => row.id === userId
                    ? { ...row, gender: null, birthyear: null, retained_demographics: false }
                    : row));
                onRefresh();
            }}
        /> : null}
    </>;
}
