/** @vitest-environment jsdom */
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminConsole } from '@/app/admin/console/admin-console';
import { CustomerProgress } from '@/app/admin0min/orders/[orderId]/progress/customer-progress';
import { OrderLiveProgress } from '@/app/admin/console/order-live-progress';
import { adminOrdersSchema, overviewSchema, type AdminOrderRow } from '@/app/admin/console/console-data';
import { OverviewTrends } from '@/app/admin/console/overview-metrics';
import { OrdersView, orderSearchRequestId, useFilteredOrders, type OrderFilters } from '@/app/admin/console/orders-view';
import { PreflightView } from '@/app/admin/console/preflight-view';
import { CommonUsersView } from '@/app/admin/console/common-users-view';
import { personLabel, subscriptionStatus, visibleEmail, visiblePhone } from '@/app/admin/console/common-users-data';
import { CherryServiceConsole } from '@/app/admin/console/cherry-service-console';
import type { CommonUserRow } from '@/lib/contracts/admin-common-users';

function yeosachinPart(overrides: Partial<NonNullable<CommonUserRow['yeosachin']>> = {}): NonNullable<CommonUserRow['yeosachin']> {
    return {
        joined_at: '2026-12-01T00:00:00Z', signup_source: null, last_seen_at: '2026-12-02T00:00:00Z', lead_input_count: 0,
        paid_order_count: 0, refunded_order_count: 0, partially_refunded_order_count: 0, cancelled_order_count: 0,
        refund_pending_order_count: 0, paid_amount_krw: 0, last_paid_at: null, ...overrides,
    };
}

function cherryPart(overrides: Partial<NonNullable<CommonUserRow['cherry']>> = {}): NonNullable<CommonUserRow['cherry']> {
    return {
        joined_at: '2026-12-03T00:00:00Z', last_seen_at: '2026-12-04T00:00:00Z', signed_up_via_cherry: false, variant: null,
        source: null, page_variant: null, lookup_count: 0, reserved: false, subscription_count: overrides.subscription ? 1 : 0,
        subscription: null, ...overrides,
    };
}

/** A row of GET /api/admin/common-users: a 판독기 member unless the overrides say otherwise. */
function commonRow(overrides: Partial<CommonUserRow> & { id: string }): CommonUserRow {
    return {
        name: null, nickname: null, provider: 'kakao', email: null, phone_number: null, phone_number_normalized: null,
        gender: null, birthyear: null, retained_demographics: false, profile_image: null, created_at: '2026-12-01T00:00:00Z',
        lifecycle: 'active', account_class: null, traffic_class: null, withdrawal_state: null, withdrawn_at: null, withdrawn_contacts: null, withdrawal_reason: null, memo_count: 0,
        yeosachin: yeosachinPart(), cherry: null, ...overrides,
    };
}

/** Fetch stub for the 유저 screen: totals and memos answer empty unless the handler takes them. */
function commonUsersFetch(handler: (url: URL, init?: RequestInit) => Promise<Response>) {
    return vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'https://example.test');
        if (url.pathname === '/api/admin/common-users/stats') return Response.json({}, { status: 503 });
        const response = await handler(url, init);
        return response;
    });
}

function Orders() {
    const [filters, setFilters] = useState<OrderFilters>({ status: '', from: '', to: '', sort: 'paidAt' });
    const [query, setQuery] = useState('');
    const filteredOrders = useFilteredOrders(filters, 0, orderSearchRequestId(query));
    return <OrdersView
        rows={[]} loading={false} error={null} hasNext={false} onNext={() => {}} onRetry={() => {}} onOpen={() => {}} onOpenAudit={() => {}}
        orderFilters={filters} onOrderFiltersChange={setFilters} filteredOrders={filteredOrders} query={query} onQueryChange={setQuery}
    />;
}

afterEach(() => vi.unstubAllGlobals());

function changeInput(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

it('opens the customer progress screen and stops its read-only polling after order completion', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>()
        .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }))
        .mockResolvedValueOnce(Response.json({ kind: 'waiting', message: '분석 요청 대기' }))
        .mockResolvedValueOnce(Response.json({
            kind: 'progress', expectedAnalysisMaxMinutes: 30,
            progress: {
                schemaVersion: 1,
                snapshot: {
                    schemaVersion: 1, requestId: '30000000-0000-4000-8000-000000000022', revision: 1, status: 'processing',
                    progressBp: 4200, backgroundProcessing: true,
                    tracks: Object.fromEntries(['relationshipAi', 'interactions', 'finalization'].map(track => [
                        track, { state: 'running', stageCode: 'PROFILE_SCREENING', done: 42, total: 100, progressBp: 4200 },
                    ])),
                    activeProfile: null, candidateMedia: [], etaRange: null, lastEventSeq: 0,
                },
                events: [],
            },
        }))
        .mockResolvedValueOnce(Response.json({ kind: 'completed', message: '분석이 완료됐습니다.' }));
    vi.stubGlobal('fetch', fetch);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        const orderId = '30000000-0000-4000-8000-000000000011';
        await act(async () => root.render(<OrderLiveProgress orderId={orderId} />));
        expect(fetch).not.toHaveBeenCalled();
        expect(container.querySelector('a')?.getAttribute('href')).toBe(`/admin0min/orders/${orderId}/progress`);
        await act(async () => root.render(<CustomerProgress orderId={orderId} />));
        expect(container.textContent).toContain('진행 상황을 불러오고 있습니다');
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(container.textContent).toContain('서버 응답이 지연되고 있습니다');
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(container.textContent).toContain('분석 요청 대기');
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(container.textContent).toContain('꼼꼼하게 정밀 분석 중이에요.');
        expect(container.textContent).toContain('맞팔·AI 판독');
        expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('42');
        expect(container.querySelector('a[href="/mypage"]')).toBeNull();
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(container.textContent).toContain('분석이 완료됐습니다.');
        await act(async () => vi.advanceTimersByTimeAsync(24_000));
        expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
        await act(async () => root.unmount());
        visibility.mockRestore();
        vi.useRealTimers();
    }
});

it('opens completion sorting from the first page and keeps it when fetching more', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const row: AdminOrderRow = {
        orderId: '30000000-0000-4000-8000-000000000001', requestId: null, orderStatus: 'completed',
        targetInstagramId: 'completed.example', excludedInstagramId: null, planId: 'basic',
        paidAt: '2026-12-03T08:00:00Z', completedAt: '2026-12-03T09:00:00Z', paidAmountKrw: 4900,
        preflightId: null, preflightScreenArchived: false, userName: null, gender: null, birthyear: null,
        attributionLabel: null, deviceLabel: null, bundle: null, costSnapshot: null,
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = new URL(String(input), 'https://example.test');
        if (url.searchParams.has('cursor')) return Response.json({
            rows: [{ ...row, orderId: '30000000-0000-4000-8000-000000000002', targetInstagramId: 'waiting.example', completedAt: null }],
            nextCursor: 'third-completion',
        });
        return Response.json({ rows: [row], nextCursor: 'next-completion' });
    });
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    const root = createRoot(container);
    const button = (label: string) => [...container.querySelectorAll('button')].find(element => element.textContent === label)!;
    try {
        await act(async () => root.render(<Orders />));
        expect(button('결제 시각').getAttribute('aria-pressed')).toBe('true');
        await act(async () => button('완료 시각').click());
        expect(fetch).toHaveBeenLastCalledWith('/api/admin/orders?pageSize=25&sort=completedAt', expect.anything());
        expect(container.querySelector('th')?.textContent).toBe('대상 · 완료 시각');
        const completedCell = container.querySelector('tbody tr td')!;
        expect(completedCell.textContent).toContain('@completed.example');
        expect([...completedCell.querySelectorAll('time')].map(time => time.dateTime)).toEqual([row.completedAt, row.paidAt]);
        expect(completedCell.textContent).toContain('완료 시각 ');
        expect(completedCell.textContent).toContain('결제 시각 ');

        await act(async () => button('더 불러오기').click());
        expect(fetch).toHaveBeenLastCalledWith('/api/admin/orders?pageSize=25&sort=completedAt&cursor=next-completion', expect.anything());
        const waitingCell = container.querySelector('tbody tr:nth-child(2) td')!;
        expect(waitingCell.textContent).toContain('완료 기록 없음');
        expect(waitingCell.textContent).toContain('결제 시각 ');
        expect(waitingCell.querySelector('time')?.dateTime).toBe(row.paidAt);

        await act(async () => button('결제 시각').click());
        expect(container.querySelector('th')?.textContent).toBe('대상 · 결제 시각');
        expect(container.querySelector('tbody')?.textContent).not.toContain('@completed.example');

        fetch.mockResolvedValueOnce(Response.json({ error: 'Order service unavailable' }, { status: 503 }));
        await act(async () => button('완료 시각').click());
        await act(async () => button('다시 시도').click());
        expect(fetch).toHaveBeenLastCalledWith('/api/admin/orders?pageSize=25&sort=completedAt', expect.anything());
        expect(container.querySelector('tbody')?.textContent).not.toContain('@waiting.example');

        fetch.mockResolvedValueOnce(Response.json({ error: 'Order sort changed' }, { status: 409 }));
        await act(async () => button('더 불러오기').click());
        expect(fetch).toHaveBeenNthCalledWith(fetch.mock.calls.length - 1,
            '/api/admin/orders?pageSize=25&sort=completedAt&cursor=next-completion', expect.anything());
        expect(fetch).toHaveBeenLastCalledWith('/api/admin/orders?pageSize=25&sort=completedAt', expect.anything());
        expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it.each([
    { View: Orders, status: 'paid', label: '주문 상태', existing: '요금제', basis: '결제', key: 'status' },
    { View: () => <PreflightView refreshVersion={0} />, status: 'restricted', label: 'Preflight 상태', existing: '유저 구분', basis: '입력', key: 'preflightStatus' },
])('opens $label and dates inside the existing filter panel', async ({ View, status, label, existing, basis, key }) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ rows: [], nextCursor: null }));
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    const root = createRoot(container);
    const filter = () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    const panel = () => container.querySelector('.ac-tools-filters');
    try {
        await act(async () => root.render(<View />));
        expect(filter().getAttribute('aria-expanded')).toBe('false');
        expect(panel()).toBeNull();

        await act(async () => filter().click());
        expect(panel()?.textContent).toContain(label);
        expect(panel()?.textContent).toContain(existing);
        expect(panel()?.textContent).toContain(`${basis} 시작일`);
        expect(panel()?.textContent).toContain(`${basis} 종료일`);
        await act(async () => {
            const select = panel()!.querySelector('select')!;
            select.value = status;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining(`${key}=${status}`), expect.anything());
        await act(async () => {
            const date = panel()!.querySelector<HTMLInputElement>('input[type="date"]')!;
            changeInput(date, '2026-12-03');
        });
        const request = new URL(String(fetch.mock.lastCall?.[0]), 'https://example.test');
        expect(request.searchParams.get(key)).toBe(status);
        expect(request.searchParams.get('from')).toBe('2026-12-02T15:00:00.000Z');

        await act(async () => filter().click());
        expect(panel()).toBeNull();
        expect(container.querySelectorAll('.ac-filter-chip')).toHaveLength(2);
        await act(async () => filter().click());
        expect(panel()?.querySelector('select')?.value).toBe(status);
        expect(panel()?.querySelector<HTMLInputElement>('input[type="date"]')?.value).toBe('2026-12-03');
        await act(async () => panel()?.querySelector<HTMLButtonElement>('.ac-tools-reset')?.click());
        expect(panel()?.querySelector('select')?.value).toBe('');
        expect(panel()?.querySelector<HTMLInputElement>('input[type="date"]')?.value).toBe('');
    } finally {
        await act(async () => root.unmount());
    }
});

it('shows a browser code under each recent signed-out Preflight row', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const recent = new Date(Date.now() - 60_000).toISOString();
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const row = (id: string, mappingStatus: string, userName: string | null, visitorKey: string | null, inputAt = recent) => ({
        inputAt, mappingStatus, userName,
        attributionLabel: null, attributionOrigin: null, visitorKey, targetInstagramId: `target_${id}`, excludedInstagramId: null,
        preflightId: null, preflightStatus: null, preflightStage: null, preflightErrorCode: null, preflightOutcomeAt: null,
        preflightFollowersCount: null, preflightFollowingCount: null, preflightIsPrivate: null,
        preflightRequiredPlanId: null, preflightScreenAvailable: false,
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => String(input).includes('/summary')
        ? Response.json({ error: 'unavailable' }, { status: 503 })
        : Response.json({ rows: [
            row('a', 'anonymous_device', null, '0a1b2c3d'),
            row('b', 'anonymous_device', null, '0a1b2c3d'),
            row('c', 'anonymous_device', null, null),
            row('d', 'authenticated_user', '김민연', null),
            row('e', 'anonymous_device', null, null, old),
        ], nextCursor: null }));
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<PreflightView refreshVersion={0} />));
        const users = [...container.querySelectorAll('tbody tr')].map(tr => tr.children[1]?.textContent);
        expect(users).toEqual([
            '비로그인브라우저 0a1b2c3d', '비로그인브라우저 0a1b2c3d', '비로그인브라우저 미상', '김민연로그인 사용자',
            '비로그인브라우저 코드 숨김 (7일 지남)',
        ]);
    } finally {
        await act(async () => root.unmount());
    }
});

it('shows the Preflight outcome split as one line of shares and folds the counts away', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => String(input).includes('/summary')
        ? Response.json({
            checked: [
                { status: 'completed', code: null, count: 60, inputs: 70 },
                { status: 'failed', code: 'TARGET_PRIVATE', count: 30, inputs: 31 },
                { status: 'failed', code: 'TARGET_NOT_FOUND', count: 8, inputs: 8 },
                { status: 'failed', code: 'ANALYSIS_FAILED', count: 2, inputs: 2 },
            ],
            excluded: [{ reason: 'notRequested', count: 5, inputs: 5 }],
        })
        : Response.json({ rows: [], nextCursor: null }));
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<PreflightView refreshVersion={0} />));
        const card = container.querySelector('.ac-pdist')!;
        expect(card.querySelector('.ac-pdist-total')?.textContent).toBe('점검 100건');
        expect([...card.querySelectorAll('.ac-pdist-row li')].map(li => li.textContent))
            .toEqual(['완료60.0%', '비공개 계정30.0%', '존재하지 않는 계정8.0%', '그 외 실패2.0%']);
        const toggle = card.querySelector<HTMLButtonElement>('.ac-pdist-toggle')!;
        const detail = card.querySelector<HTMLElement>('.ac-pdist-body')!;
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(detail.hidden).toBe(true);
        expect(card.querySelector('.ac-pdist-row')?.textContent).not.toContain('60건');

        await act(async () => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(detail.hidden).toBe(false);
        expect(detail.textContent).toContain('완료60건');
        expect(detail.textContent).toContain('점검하지 않은 입력 5건');
        expect(detail.textContent).toContain('중복 제외 전 입력 111건');
    } finally {
        await act(async () => root.unmount());
    }
});

it("opens the stored referrer origin from a Preflight row labelled '외부 참조: 기타'", async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const row = (id: string, attributionLabel: string, attributionOrigin: string | null) => ({
        inputAt: '2026-12-14T05:00:00.000+00:00', mappingStatus: 'anonymous_device', userName: null,
        attributionLabel, attributionOrigin, targetInstagramId: `target_${id}`, excludedInstagramId: null,
        preflightId: null, preflightStatus: null, preflightStage: null, preflightErrorCode: null, preflightOutcomeAt: null,
        preflightFollowersCount: null, preflightFollowingCount: null, preflightIsPrivate: null,
        preflightRequiredPlanId: null, preflightScreenAvailable: false,
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => String(input).includes('/summary')
        ? Response.json({ error: 'unavailable' }, { status: 503 })
        : Response.json({ rows: [
            row('a', '외부 참조: 기타', 'https://band.us/'),
            row('b', '외부 참조: 기타', null),
            row('c', '외부 참조: 구글', 'https://www.google.com/'),
            row('d', '외부 참조: 쓰레드', null),
        ], nextCursor: null }));
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    const root = createRoot(container);
    const openers = () => [...container.querySelectorAll<HTMLButtonElement>('tbody button[aria-haspopup="dialog"]')];
    try {
        await act(async () => root.render(<PreflightView refreshVersion={0} />));
        expect(openers().map(button => button.textContent)).toEqual(['외부 참조: 기타', '외부 참조: 기타']);
        expect(container.querySelector('tbody')?.textContent).toContain('외부 참조: 구글');
        expect(container.querySelector('tbody')?.textContent).toContain('외부 참조: 쓰레드');

        await act(async () => openers()[0].click());
        const dialog = container.querySelector('dialog.ac-origin-dialog');
        expect(dialog?.hasAttribute('open')).toBe(true);
        expect(dialog?.querySelector('.ac-origin-host')?.textContent).toBe('band.us');
        expect(dialog?.textContent).toContain('https://band.us/');
        await act(async () => dialog!.querySelector<HTMLButtonElement>('button[aria-label="원본 경로 닫기"]')!.click());
        expect(container.querySelector('dialog.ac-origin-dialog')).toBeNull();

        await act(async () => openers()[1].click());
        expect(container.querySelector('dialog.ac-origin-dialog')?.textContent).toContain('원본 경로가 저장되어 있지 않습니다');
    } finally {
        await act(async () => root.unmount());
    }
});

it('applies the withdrawn-account filter to pages and ID search and clears it from the toolbar', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const activeId = '30000000-0000-4000-8000-000000000031';
    const fetch = commonUsersFetch(async (url, init) => {
        if (init?.method === 'POST') return Response.json({ rows: [], nextCursor: null });
        if (url.searchParams.has('withdrawnOnly')) {
            return Response.json(url.searchParams.has('cursor')
                ? { rows: [commonRow({ id: '30000000-0000-4000-8000-000000000032', withdrawal_state: 'completed' })], nextCursor: null }
                : { rows: [commonRow({ id: '30000000-0000-4000-8000-000000000033', withdrawal_state: 'in_progress' })], nextCursor: 'withdrawn-next' });
        }
        return Response.json({ rows: [commonRow({ id: activeId, name: '가입 회원' })], nextCursor: 'all-next' });
    });
    vi.stubGlobal('fetch', fetch);
    const listCalls = () => fetch.mock.calls.filter(([input]) => String(input).startsWith('/api/admin/common-users') && !String(input).includes('/stats'));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CommonUsersView tab="table" onTabChange={() => {}} refreshVersion={0} onRefresh={() => {}} />));
        expect(listCalls()[0]?.[0]).toBe('/api/admin/common-users?scope=all&pageSize=25');
        expect(container.textContent).toContain('가입 회원');
        const filterButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
        await act(async () => filterButton.click());
        const status = container.querySelector<HTMLSelectElement>('.ac-tools-filters select')!;
        await act(async () => { status.value = 'withdrawn'; status.dispatchEvent(new Event('change', { bubbles: true })); });
        expect(listCalls().at(-1)?.[0]).toBe('/api/admin/common-users?scope=all&pageSize=25&withdrawnOnly=true');
        expect(container.textContent).not.toContain('가입 회원');

        const more = [...container.querySelectorAll('button')].find(button => button.textContent === '더 불러오기')!;
        await act(async () => more.click());
        expect(listCalls().at(-1)?.[0]).toBe('/api/admin/common-users?scope=all&pageSize=25&withdrawnOnly=true&cursor=withdrawn-next');
        expect(container.textContent).toContain('2명 불러옴');

        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="유저 검색"]')!.click());
        await act(async () => changeInput(container.querySelector<HTMLInputElement>('input[type="search"]')!, activeId));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 310)); });
        expect(listCalls().at(-1)).toEqual(['/api/admin/common-users', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ userId: activeId, scope: 'all', withdrawnOnly: true }),
        })]);
        await act(async () => filterButton.click());
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="탈퇴 계정만 필터 해제"]')!.click());
        expect(listCalls().at(-1)).toEqual(['/api/admin/common-users', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ userId: activeId, scope: 'all' }),
        })]);
    } finally {
        await act(async () => root.unmount());
    }
});

it('lists a person once in 전체 with a row per service, and opens the detail from the hover 열기 button', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const bothId = '30000000-0000-4000-8000-000000000041';
    const cherryOnlyId = '30000000-0000-4000-8000-000000000042';
    const subscriptionId = '30000000-0000-4000-8000-000000000043';
    const memoId = '30000000-0000-4000-8000-000000000044';
    const subscription = {
        id: subscriptionId, status: 'active', status_reason: null, target_username: 'boyfriend.example', price_krw: 9900,
        payment_provider: 'toss', cancel_at_period_end: true, current_period_end: '2026-12-25T05:00:00Z', ended_at: null,
        first_paid_at: '2026-11-25T05:00:00Z', payment_count: 1, refunded_krw: 0, refund_open_krw: 9900,
    };
    const both = commonRow({
        id: bothId, name: '두 서비스', nickname: '둘다', email: 'both@example.test', phone_number_normalized: '+821012345678',
        gender: 'female', birthyear: '1999',
        yeosachin: yeosachinPart({ paid_order_count: 2, refunded_order_count: 1, paid_amount_krw: 18800, lead_input_count: 4, signup_source: '인스타그램 광고' }),
        cherry: cherryPart({ lookup_count: 2, reserved: true, variant: 'bf', subscription }),
    });
    const cherryOnly = commonRow({ id: cherryOnlyId, name: '체리만', yeosachin: null, cherry: cherryPart({ signed_up_via_cherry: true }) });
    let memos: unknown[] = [];
    const fetch = commonUsersFetch(async (url, init) => {
        if (url.pathname === '/api/admin/common-users/memos') {
            if (init?.method === 'POST') {
                expect(JSON.parse(String(init.body))).toEqual({ userId: bothId, body: '해지 사유 확인함' });
                memos = [{ id: memoId, body: '해지 사유 확인함', createdAt: '2026-12-19T03:00:00Z', author: '운영자 A', mine: true }];
            }
            return Response.json({ memos });
        }
        if (url.pathname === '/api/admin/common-users/cherry') return Response.json({ subscriptions: [{
            ...subscription, created_at: '2026-11-25T04:59:00Z',
            payments: [{ cycle: 1, provider: 'toss', status: 'paid', amount_krw: 9900, refunded_krw: 0, paid_at: '2026-11-25T05:00:00Z', granted: true }],
            refunds: [{ amount_krw: 9900, reason: 'operator', status: 'pending', requested_at: '2026-12-19T02:00:00Z', done_at: null }],
        }] });
        const scope = url.searchParams.get('scope');
        return Response.json({ rows: scope === 'yeosachin' ? [both] : [both, cherryOnly], nextCursor: null });
    });
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CommonUsersView tab="table" onTabChange={() => {}} refreshVersion={0} onRefresh={() => {}} />));
        const headers = [...container.querySelectorAll('thead th')].map(cell => cell.textContent);
        expect(headers).toEqual(['유저', '서비스', '구독 · 결제 정보', 'ID 입력 횟수', '연락처', '성별 · 출생연도', '유입 경로', '가입일시', '최근 방문일자']);
        const groups = container.querySelectorAll('tbody.ac-cu-group');
        expect(groups).toHaveLength(2);
        const [bothRows, cherryRows] = [...groups].map(group => [...group.querySelectorAll('tr')]);
        expect(bothRows).toHaveLength(2);
        expect(bothRows[0]!.querySelector('td')!.rowSpan).toBe(2);
        expect(bothRows.map(row => row.querySelector('.ac-cu-tag')?.textContent)).toEqual(['위여', '체리']);
        expect(bothRows[0]!.textContent).toContain('결제 2건');
        expect(bothRows[0]!.textContent).toContain('환불 1건');
        expect(bothRows[0]!.textContent).toContain('010-1234-5678');
        expect(bothRows[1]!.textContent).toContain('해지 예정');
        expect(bothRows[1]!.textContent).toContain('환불 대기 9,900원');
        expect(bothRows[1]!.textContent).toContain('사전예약자');
        expect(cherryRows).toHaveLength(1);
        expect(cherryRows[0]!.textContent).toContain('구독 없음');
        // The name is plain text; the row's 열기 button (shown on hover) opens the detail.
        expect([...bothRows[0]!.querySelectorAll('button')].map(button => button.textContent)).toEqual(['열기']);

        const opener = container.querySelector<HTMLButtonElement>('button[aria-label="두 서비스 상세 열기"]')!;
        expect(opener.classList.contains('ac-cu-open')).toBe(true);
        opener.focus();
        await act(async () => opener.click());
        const drawer = container.querySelector('dialog[open]')!;
        expect(drawer.querySelector('h2')?.textContent).toBe('두 서비스');
        expect([...drawer.querySelectorAll('h3')].map(title => title.textContent)).toEqual([
            '계정 정보', '관리자 메모', '체리구독', '위여결제 주문 내역', '위여결과 피드백',
        ]);
        expect(drawer.textContent).toContain('해지 예약됨');
        expect(drawer.textContent).toContain('환불 대기');
        expect(drawer.querySelector('a[href="/cherry/reports/' + subscriptionId + '"]')).not.toBeNull();
        expect(drawer.textContent).toContain('아직 메모가 없습니다.');

        const memo = drawer.querySelector('textarea')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(memo, '해지 사유 확인함');
            memo.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => drawer.querySelector<HTMLFormElement>('.ac-cu-memo-form')!.requestSubmit());
        expect(drawer.textContent).toContain('해지 사유 확인함');
        expect(drawer.textContent).toContain('운영자 A');
        expect(container.querySelector('.ac-cu-memo-dot')?.textContent).toBe('메모 1');

        await act(async () => drawer.querySelector<HTMLButtonElement>('button[aria-label="유저 상세 닫기"]')!.click());
        expect(container.querySelector('dialog')).toBeNull();
        expect(document.activeElement).toBe(opener);

        const yeosachinView = [...container.querySelectorAll<HTMLButtonElement>('.ac-seg button')].find(button => button.textContent === '위여')!;
        await act(async () => yeosachinView.click());
        expect(fetch.mock.calls.some(([input]) => input === '/api/admin/common-users?scope=yeosachin&pageSize=25')).toBe(true);
        expect([...container.querySelectorAll('thead th')].map(cell => cell.textContent)).not.toContain('서비스');
        expect(container.querySelectorAll('tbody.ac-cu-group tr')).toHaveLength(1);
        expect(container.textContent).not.toContain('체리만');
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('keeps 유저 and Apify 계정 in the common menu above 서비스 전환 in both consoles', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', commonUsersFetch(async () => Response.json({ rows: [], nextCursor: null })));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CherryServiceConsole view="users" initialTab="stats" />));
        const common = container.querySelector('.ac-side-bottom nav[aria-label="공통 메뉴"]')!;
        expect(common.nextElementSibling?.getAttribute('aria-label')).toBe('운영 콘솔 서비스 전환');
        expect([...common.querySelectorAll('a')].map(link => [link.textContent, link.getAttribute('href'), link.getAttribute('aria-current')])).toEqual([
            ['Apify 계정', '/admin0min?workspace=namchin&view=accounts', null],
            ['유저', '/admin0min?workspace=namchin&view=users', 'page'],
        ]);
        expect(container.querySelector('nav[aria-label="콘솔 메뉴"]')?.textContent).not.toContain('유저');
        expect(container.querySelector('h1')?.textContent).toBe('유저');
        expect([...container.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual(['통계', 'DB']);

        await act(async () => root.render(<AdminConsole key="analyzer" initialRequestId="" />));
        const analyzerCommon = container.querySelector('.ac-side-bottom nav[aria-label="공통 메뉴"]')!;
        expect(container.querySelector('nav[aria-label="콘솔 메뉴"]')?.textContent).not.toMatch(/유저|Apify 계정/);
        const accounts = [...analyzerCommon.querySelectorAll('button')].find(button => button.textContent?.startsWith('Apify 계정'))!;
        await act(async () => accounts.click());
        expect(container.querySelector('h1')?.textContent).toBe('Apify 계정');
        expect(accounts.getAttribute('aria-current')).toBe('page');
        expect(new URL(window.location.href).searchParams.get('view')).toBe('accounts');
    } finally {
        await act(async () => root.unmount());
    }
});

it('lists a Pro order and filters the loaded orders under the pro plan option', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const base: AdminOrderRow = {
        orderId: '30000000-0000-4000-8000-000000000001', requestId: null, orderStatus: 'completed', preflightId: null,
        preflightScreenArchived: false, planId: 'basic', targetInstagramId: 'basic.example', excludedInstagramId: null,
        paidAt: '2026-12-03T08:00:00Z', completedAt: '2026-12-03T09:00:00Z', paidAmountKrw: 4900, userName: null, gender: null,
        birthyear: null, attributionLabel: null, deviceLabel: null, bundle: null, costSnapshot: null,
    };
    const proRow: AdminOrderRow = { ...base, orderId: '30000000-0000-4000-8000-000000000002', planId: 'pro', targetInstagramId: 'pro.example', paidAmountKrw: 14900 };
    function Loaded() {
        const [filters, setFilters] = useState<OrderFilters>({ status: '', from: '', to: '', sort: 'paidAt' });
        const [query, setQuery] = useState('');
        const filteredOrders = useFilteredOrders(filters, 0, orderSearchRequestId(query));
        return <OrdersView
            rows={[base, proRow]} loading={false} error={null} hasNext={false} onNext={() => {}} onRetry={() => {}} onOpen={() => {}} onOpenAudit={() => {}}
            orderFilters={filters} onOrderFiltersChange={setFilters} filteredOrders={filteredOrders} query={query} onQueryChange={setQuery}
        />;
    }
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<Loaded />));
        expect(adminOrdersSchema.safeParse({ rows: [proRow], nextCursor: null }).success).toBe(true);
        await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent?.startsWith('필터'))!.click());
        const select = [...container.querySelectorAll('select')].find(element => element.closest('label')?.textContent?.includes('요금제'))!;
        expect([...select.options].map(option => option.value)).toEqual(['all', 'basic', 'standard', 'plus', 'pro']);
        expect(container.querySelector('tbody')?.textContent).toContain('@basic.example');
        expect(container.querySelector('tbody')?.textContent).toContain('@pro.example');
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'pro');
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(container.querySelector('tbody')?.textContent).toContain('@pro.example');
        expect(container.querySelector('tbody')?.textContent).not.toContain('@basic.example');
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('shows a Pro payer series only when every overview bucket carries proPayers', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const day = {
        start: '2026-12-04', signups: 17, visitors: 20, payers: 6, basicPayers: 2, standardPayers: 4, standardOnlyPayers: 2, plusPayers: 1,
        knownCostUsd: 1, conservativeCostUsd: 2, preflightCostUsd: 0.5, analysisCostUsd: 0.3, aiCostUsd: 0.2,
        unsettledCalls: 0, preflightRequests: 10, revenueKrw: 12000,
    };
    const build = (bucket: Record<string, unknown>) => overviewSchema.parse({
        generatedAt: '2026-12-04T01:00:00Z', conversionSince: '2026-11-19T00:00:00+09:00',
        activeUsersNow: null, signups: { total: 81, today: 17, last7Days: 57 },
        conversion: { payers: 6, visitors: 20, ratePercent: 30 },
        today: bucket, daily: [bucket], weekly: [{ ...bucket, start: '2026-11-30' }],
        visitorSource: 'amplitude',
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const payersLegend = () => [...container.querySelectorAll('figure.ac-chart')]
        .find(figure => figure.querySelector('.ac-chart-t')?.textContent === '결제자')?.textContent ?? '';
    try {
        await act(async () => root.render(<OverviewTrends overview={build({ ...day, proPayers: 1 })} overviewError={null} />));
        expect(payersLegend()).toContain('Pro');
        expect(payersLegend()).toContain('Plus');
        await act(async () => root.render(<OverviewTrends key="no-pro" overview={build(day)} overviewError={null} />));
        expect(payersLegend()).not.toContain('Pro');
        expect(payersLegend()).toContain('Plus');
        // proPayers without the Standard/Plus split: the combined series stays alone, no Pro series.
        const { standardOnlyPayers: _standardOnly, plusPayers: _plus, ...unsplit } = day;
        await act(async () => root.render(<OverviewTrends key="no-split" overview={build({ ...unsplit, proPayers: 1 })} overviewError={null} />));
        expect(payersLegend()).toContain('Standard · Plus');
        expect(payersLegend()).not.toContain('Pro');
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('keeps the default trend order, reorders cards, and remembers each product layout', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const day = {
        start: '2026-12-04', signups: 17, visitors: 20, payers: 5, basicPayers: 2, standardPayers: 3,
        knownCostUsd: 1, conservativeCostUsd: 2, preflightCostUsd: 0.5, analysisCostUsd: 0.3, aiCostUsd: 0.2,
        unsettledCalls: 0, preflightRequests: 10, revenueKrw: 12000,
    };
    const overview = overviewSchema.parse({
        generatedAt: '2026-12-04T01:00:00Z', conversionSince: '2026-11-19T00:00:00+09:00',
        activeUsersNow: null, signups: { total: 81, today: 17, last7Days: 57 },
        conversion: { payers: 5, visitors: 20, ratePercent: 25 },
        today: day, daily: [day], weekly: [{ ...day, start: '2026-11-30', signups: 57 }],
        visitorSource: 'amplitude',
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const analyzerKey = 'admin-overview-chart-order:analyzer';
    const cherryKey = 'admin-overview-chart-order:cherry';
    window.localStorage.removeItem(analyzerKey);
    window.localStorage.removeItem(cherryKey);
    const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    const chartTitles = () => [...container.querySelectorAll('.ac-chart-t')].map(title => title.textContent);
    const pointer = (button: HTMLButtonElement, name: string, clientX: number) => {
        const event = new MouseEvent(name, { clientX, clientY: 140, bubbles: true, button: 0 });
        Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
        button.dispatchEvent(event);
    };
    try {
        await act(async () => root.render(<OverviewTrends overview={overview} overviewError={null} />));
        expect(chartTitles()).toEqual([
            '순방문자', '가입자', '결제자', '사전 분석 요청 건수', '매출', '지출된 원가',
        ]);
        const signupCard = () => container.querySelectorAll('figure.ac-chart')[1];
        expect(signupCard().textContent).toContain('17명');
        expect(signupCard().textContent).toContain('탈퇴 계정 포함');
        const weekly = [...container.querySelectorAll('button')].find(button => button.textContent === '주간')!;
        await act(async () => weekly.click());
        expect(signupCard().textContent).toContain('57명');

        const revenueHandle = container.querySelector<HTMLButtonElement>('button[aria-label="매출 위치 이동"]')!;
        const visitorTarget = container.querySelector<HTMLElement>('[data-overview-chart="visitors"]')!;
        Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => visitorTarget });
        await act(async () => {
            pointer(revenueHandle, 'pointerdown', 60);
            pointer(revenueHandle, 'pointermove', 110);
        });
        expect(visitorTarget.dataset.overviewChartState).toBe('target');
        await act(async () => pointer(revenueHandle, 'pointerup', 110));
        expect(chartTitles()).toEqual(['매출', '순방문자', '가입자', '결제자', '사전 분석 요청 건수', '지출된 원가']);

        const signupHandle = container.querySelector<HTMLButtonElement>('button[aria-label="가입자 위치 이동"]')!;
        await act(async () => signupHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
        expect(chartTitles()).toEqual(['매출', '순방문자', '결제자', '가입자', '사전 분석 요청 건수', '지출된 원가']);
        expect(container.querySelector('[role="status"]')?.textContent).toContain('가입자 차트를 4번째로 이동했습니다.');

        await act(async () => signupHandle.click());
        const controls = container.querySelector('[aria-label="가입자 차트 위치"]')!;
        const moveEarlier = [...controls.querySelectorAll('button')].find(button => button.textContent === '앞으로 이동')!;
        await act(async () => moveEarlier.click());
        const saved = ['매출', '순방문자', '가입자', '결제자', '사전 분석 요청 건수', '지출된 원가'];
        expect(chartTitles()).toEqual(saved);

        await act(async () => root.render(<OverviewTrends key="cherry" overview={overview} overviewError={null} cherry />));
        expect(chartTitles()).toEqual(['순방문자', '가입 유저', '결제자', '매출', '지출된 원가']);
        await act(async () => root.render(<OverviewTrends key="reloaded" overview={overview} overviewError={null} />));
        expect(chartTitles()).toEqual(saved);
    } finally {
        await act(async () => root.unmount());
        if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest);
        else Reflect.deleteProperty(document, 'elementFromPoint');
        window.localStorage.removeItem(analyzerKey);
        window.localStorage.removeItem(cherryKey);
        container.remove();
    }
});

it.each(['console', 'browser'] as const)('returns via %s navigation to the same filtered second-page order and scroll position', async navigation => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('scrollY', 120);
    const scrollTo = vi.fn();
    vi.stubGlobal('scrollTo', scrollTo);
    const firstOrder: AdminOrderRow = {
        orderId: '30000000-0000-4000-8000-000000000001', requestId: null, orderStatus: 'paid',
        targetInstagramId: 'first.example', excludedInstagramId: null, planId: 'basic',
        paidAt: '2026-12-03T08:00:00Z', paidAmountKrw: 14900, preflightId: null, preflightScreenArchived: false,
        userName: null, gender: null, birthyear: null, attributionLabel: null, deviceLabel: null,
        bundle: null, costSnapshot: null,
    };
    const secondOrder: AdminOrderRow = {
        ...firstOrder, orderId: '30000000-0000-4000-8000-000000000002', targetInstagramId: 'second.example',
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = new URL(String(input), 'https://example.test');
        if (url.pathname === '/api/admin/orders') {
            const detail = url.searchParams.has('orderId');
            const nextPage = url.searchParams.has('cursor');
            const filtered = url.searchParams.has('status');
            return Response.json({
                rows: [detail || nextPage ? secondOrder : firstOrder],
                nextCursor: filtered && !nextPage ? 'next-page' : null,
            });
        }
        if (url.pathname === '/api/admin/apify-accounts') return Response.json({ inventory: [] });
        return Response.json(null, { status: 503 });
    });
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    const root = createRoot(container);
    const button = (text: string) => [...container.querySelectorAll('button')].find(el => el.textContent === text)!;
    const panel = () => container.querySelector<HTMLElement>('.ac-tpanel')!;
    const table = () => panel().querySelector<HTMLDivElement>('.ac-tscroll')!;
    const start = () => panel().querySelectorAll<HTMLInputElement>('input[type="date"]')[0];
    const end = () => panel().querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    const status = () => panel().querySelector<HTMLSelectElement>('select')!;
    const originalLocation = window.location.href;
    try {
        await act(async () => root.render(<AdminConsole initialRequestId="" initialView="orders" />));
        await act(async () => button('필터').click());
        await act(async () => {
            status().value = 'paid';
            status().dispatchEvent(new Event('change', { bubbles: true }));
        });
        await act(async () => changeInput(start(), '2026-12-02'));
        await act(async () => changeInput(end(), '2026-12-03'));
        await act(async () => button('더 불러오기').click());

        table().scrollTop = 880;
        table().scrollLeft = 42;
        await act(async () => button('@second.example').click());
        expect(panel().hidden).toBe(true);
        expect(container.querySelector('h1')?.textContent).toBe('@second.example');
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 0 });
        fetch.mockClear();
        await act(async () => button('새로고침').click());
        const orderRequests = fetch.mock.calls.map(([input]) => String(input)).filter(url => url.startsWith('/api/admin/orders?'));
        expect(orderRequests).toEqual([`/api/admin/orders?orderId=${secondOrder.orderId}`]);
        // A hidden table may lose its scroll offsets during the layout change.
        table().scrollTop = 0;
        table().scrollLeft = 0;
        fetch.mockClear();

        async function traverseHistory(navigate: () => void) {
            await act(async () => {
                const popped = new Promise<void>(resolve => {
                    window.addEventListener('popstate', () => resolve(), { once: true });
                });
                navigate();
                await popped;
            });
        }

        await traverseHistory(() => {
            if (navigation === 'browser') window.history.back();
            else button('← 주문 감사').click();
        });
        expect(panel().hidden).toBe(false);
        expect(status().value).toBe('paid');
        expect(start().value).toBe('2026-12-02');
        expect(end().value).toBe('2026-12-03');
        expect(button('@second.example')).toBeDefined();
        expect(table().scrollTop).toBe(880);
        expect(table().scrollLeft).toBe(42);
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 120 });
        expect(fetch).not.toHaveBeenCalled();

        if (navigation === 'browser') {
            table().scrollTop = 940;
            await traverseHistory(() => window.history.forward());
            expect(panel().hidden).toBe(true);
            expect(container.querySelector('h1')?.textContent).toBe('@second.example');
            table().scrollTop = 0;
            table().scrollLeft = 0;
            await traverseHistory(() => window.history.back());
            expect(table().scrollTop).toBe(940);
            expect(table().scrollLeft).toBe(42);

            await act(async () => button('유저').click());
            await traverseHistory(() => window.history.back());
            expect(container.querySelector('h1')?.textContent).toBe('주문 감사');
            expect(button('@second.example')).toBeDefined();
            await traverseHistory(() => window.history.forward());
            expect(container.querySelector('h1')?.textContent).toBe('유저');
        }
    } finally {
        await act(async () => root.unmount());
        window.history.replaceState(null, '', originalLocation);
    }
});

it('finds an older paid order by exact request ID and links to its expanded customer', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const requestId = '30000000-0000-4000-8000-000000000004';
    const order: AdminOrderRow = {
        orderId: '30000000-0000-4000-8000-000000000005', requestId, orderStatus: 'completed',
        targetInstagramId: 'historical.example', excludedInstagramId: null, planId: 'basic',
        paidAt: '2026-12-01T08:00:00Z', paidAmountKrw: 14900, preflightId: null, preflightScreenArchived: false,
        userName: '고객 이름', gender: null, birthyear: null, attributionLabel: null, deviceLabel: null,
        bundle: null, costSnapshot: null,
    };
    const fetchedUrls: URL[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = new URL(String(input), 'https://example.test');
        fetchedUrls.push(url);
        if (url.pathname === '/api/admin/common-users' && url.searchParams.get('orderId') === order.orderId) {
            return Response.json({ rows: [commonRow({ id: '30000000-0000-4000-8000-000000000006', name: order.userName })], nextCursor: null });
        }
        return Response.json({ rows: url.searchParams.get('requestId') === requestId ? [order] : [], nextCursor: null });
    }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<Orders />));
        expect(container.textContent).not.toContain('historical.example');
        await act(async () => {
            container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
        });
        await act(async () => {
            const select = container.querySelector('select')!;
            select.value = 'paid';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="주문 검색"]')!.click());
        const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
        await act(async () => changeInput(search, requestId));
        const matchingLookup = fetchedUrls.at(-1);
        expect(matchingLookup?.searchParams.get('requestId')).toBe(requestId);
        expect(matchingLookup?.searchParams.has('status')).toBe(false);
        expect(container.textContent).toContain('@historical.example');
        const customer = [...container.querySelectorAll('a')].find(link => link.textContent === order.userName);
        expect(customer?.getAttribute('href')).toBe(`/admin0min?view=users&tab=table&customerOrderId=${order.orderId}`);

        await act(async () => root.render(<AdminConsole initialRequestId="" initialView="users" initialCustomerOrderId={order.orderId} />));
        expect(fetchedUrls.some(url => url.pathname === '/api/admin/common-users' && url.searchParams.get('orderId') === order.orderId)).toBe(true);
        expect(container.textContent).toContain('고객 상세');
        expect(container.textContent).toContain(order.userName);
        expect(container.querySelector('dialog[open] h2')?.textContent).toBe(order.userName);
    } finally {
        await act(async () => root.unmount());
    }
});

it('keeps the bookmarked order search current and offers the exact audit when no paid order matches', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ rows: [], nextCursor: null })));
    const firstRequest = '30000000-0000-4000-8000-000000000007';
    const nextRequest = '30000000-0000-4000-8000-000000000008';
    const originalLocation = window.location.href;
    window.history.replaceState(null, '', `/admin0min?view=orders&orderSearch=${firstRequest}`);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<AdminConsole initialRequestId="" initialOrderSearch={firstRequest} />));
        const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
        expect(search.value).toBe(firstRequest);
        await act(async () => changeInput(search, nextRequest));
        expect(new URLSearchParams(window.location.search).get('orderSearch')).toBe(nextRequest);
        const audit = [...container.querySelectorAll('a')].find(link => link.textContent === '분석 감사 상세 열기');
        expect(audit?.getAttribute('href')).toBe(`/admin0min?requestId=${nextRequest}`);
        await act(async () => audit!.click());
        const button = (label: string) => [...container.querySelectorAll('button')].find(el => el.textContent === label)!;
        const restored = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
        await act(async () => { button('← 주문 감사').click(); await restored; });
        await act(async () => button('개요').click());
        await act(async () => button('주문 감사').click());
        expect(new URLSearchParams(window.location.search).get('orderSearch')).toBe(nextRequest);
        window.history.pushState(window.history.state, '', window.location.href);
        await act(async () => changeInput(container.querySelector<HTMLInputElement>('input[type="search"]')!, firstRequest));
        await act(async () => {
            const back = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
            window.history.back();
            await back;
        });
        const restoredSearch = container.querySelector<HTMLInputElement>('input[type="search"]')!;
        expect(restoredSearch.value).toBe(nextRequest);
        await act(async () => changeInput(restoredSearch, ''));
        expect(new URLSearchParams(window.location.search).has('orderSearch')).toBe(false);
    } finally {
        await act(async () => root.unmount());
        window.history.replaceState(null, '', originalLocation);
    }
});

it('shows recorded waiting, precision review, and completion on exact paid order details', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const orderId = '30000000-0000-4000-8000-000000000046';
    const completedAt = '2026-12-03T08:12:43Z';
    const preflightAt = '2026-12-03T07:45:00Z';
    const createdAt = '2026-12-03T07:50:00Z';
    const paidAt = '2026-12-03T08:00:00Z';
    const waitingAt = '2026-12-03T08:00:05Z';
    const reviewAt = '2026-12-03T08:10:26Z';
    const order: AdminOrderRow = {
        orderId, requestId: null, orderStatus: 'completed', targetInstagramId: 'timeline.example',
        excludedInstagramId: null, planId: 'basic', paidAt, paidAmountKrw: 14900,
        preflightId: null, preflightScreenArchived: false, userName: null, gender: null, birthyear: null,
        timelineRequestId: '30000000-0000-4000-8000-000000000047',
        attributionLabel: null, deviceLabel: null, bundle: null, costSnapshot: null,
        extendedTimeline: [
            { kind: 'preflight_created', at: preflightAt },
            { kind: 'order_created', at: createdAt },
            { kind: 'payment_completed', at: paidAt },
            { kind: 'analysis_waiting', at: waitingAt },
            { kind: 'analysis_completed', at: completedAt },
            { kind: 'order_completed', at: '2026-12-03T08:13:00Z' },
        ],
    };
    let underReview = false;
    let legacyReview = false;
    let completedHistory = false;
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = new URL(String(input), 'https://example.test');
        const detail = underReview ? {
            ...order, orderStatus: 'analysis_in_progress', precisionReviewRequired: true,
            extendedTimeline: [...order.extendedTimeline!.slice(0, 4), { kind: 'precision_review', at: reviewAt }],
        } : completedHistory ? {
            ...order,
            precisionReviewHistory: [waitingAt, reviewAt],
            extendedTimeline: [...order.extendedTimeline!, { kind: 'precision_review', at: reviewAt }],
        } : { ...order, precisionReviewTimeUnknown: legacyReview };
        return Response.json({ rows: url.searchParams.get('orderId') === orderId ? [detail] : [], nextCursor: null });
    }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<AdminConsole initialRequestId="" initialOrderId={orderId} />));
        expect(container.textContent).toContain('주문 타임라인');
        expect(container.textContent).toContain('타임라인 분석 요청 30000000-0000-4000-8000-000000000047');
        const timeline = container.querySelector('ol.ac-order-timeline')!;
        expect([...timeline.querySelectorAll('time')].map(time => time.getAttribute('datetime')))
            .toEqual([preflightAt, createdAt, paidAt, waitingAt, completedAt, '2026-12-03T08:13:00Z']);
        expect(timeline.children[0].textContent).toContain('연결된 사전점검 생성');
        expect(timeline.children[1].textContent).toContain('결제 주문 생성');
        expect(timeline.children[3].textContent).toContain('분석 대기');
        expect(timeline.children[4].textContent).toContain('분석 완료');
        expect(timeline.children[4].textContent).toContain('17:12:43');

        underReview = true;
        await act(async () => root.render(<AdminConsole key="precision-review" initialRequestId="" initialOrderId={orderId} />));
        const review = container.querySelector('ol.ac-order-timeline li:last-child')!;
        expect(review.textContent).toContain('정밀 분석 필요');
        expect(review.textContent).toContain('17:10:26');
        expect(review.querySelector('time')?.getAttribute('datetime')).toBe(reviewAt);

        underReview = false;
        completedHistory = true;
        await act(async () => root.render(<AdminConsole key="completed-history" initialRequestId="" initialOrderId={orderId} />));
        const recorded = [...container.querySelectorAll('ol.ac-order-timeline li')]
            .filter(item => item.textContent?.includes('정밀 분석 필요'));
        expect(recorded.map(item => item.querySelector('time')?.dateTime)).toEqual([waitingAt, reviewAt]);

        completedHistory = false;
        legacyReview = true;
        await act(async () => root.render(<AdminConsole key="legacy-precision-review" initialRequestId="" initialOrderId={orderId} />));
        expect(container.textContent).toContain('정밀 분석 필요 판정 시각 기록 없음');
        expect(container.querySelector('ol.ac-order-timeline')?.textContent).not.toContain('정밀 분석 필요');
    } finally {
        await act(async () => root.unmount());
    }
});

it('shows reversed orders in the expanded user and opens an audit by order ID without an analysis request', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const userId = '30000000-0000-4000-8000-000000000011';
    const cancelledOrder: AdminOrderRow = {
        orderId: '30000000-0000-4000-8000-000000000012', requestId: null, orderStatus: 'cancelled',
        targetInstagramId: 'cancelled.example', excludedInstagramId: null, planId: 'standard',
        paidAt: '2026-12-03T08:00:00Z', paidAmountKrw: 49000, preflightId: null, preflightScreenArchived: false,
        userName: '고객', gender: null, birthyear: null, attributionLabel: null, deviceLabel: null,
        bundle: null, costSnapshot: null,
    };
    const refunded = { ...cancelledOrder, orderId: '30000000-0000-4000-8000-000000000013',
        orderStatus: 'refunded', targetInstagramId: 'refunded.example', partiallyRefunded: false };
    const partial = { ...cancelledOrder, orderId: '30000000-0000-4000-8000-000000000014',
        orderStatus: 'completed', targetInstagramId: 'partial.example', partiallyRefunded: true };
    let failFirstHistoryPage = false;
    let failAccountRefresh = false;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'https://example.test');
        if (url.pathname === '/api/admin/user-order-history') {
            expect(init?.method).toBe('POST');
            const request = JSON.parse(String(init?.body));
            expect(request.userId).toBe(userId);
            if (failFirstHistoryPage && !request.cursor) {
                failFirstHistoryPage = false;
                return Response.json({}, { status: 503 });
            }
            return Response.json(request.cursor
                ? { rows: [partial], nextCursor: 'later-history-page' }
                : { rows: [refunded, { ...cancelledOrder, partiallyRefunded: false }], nextCursor: 'next-page' });
        }
        if (url.pathname === '/api/admin/result-feedback') {
            expect(JSON.parse(String(init?.body))).toEqual({ userId });
            return Response.json({ rows: [{
                id: '30000000-0000-4000-8000-000000000017', request_id: '30000000-0000-4000-8000-000000000018',
                created_at: '2026-12-03T08:30:00Z', body: '이 고객이 남긴 피드백',
            }], nextCursor: null });
        }
        if (url.pathname === '/api/admin/common-users/memos') return Response.json({ memos: [] });
        if (url.pathname === '/api/admin/common-users') {
            if (failAccountRefresh) {
                failAccountRefresh = false;
                return Response.json({}, { status: 503 });
            }
            if (url.searchParams.has('cursor')) return Response.json({ rows: [
                commonRow({ id: userId, name: '고객', yeosachin: yeosachinPart({ paid_order_count: 3, refunded_order_count: 1, partially_refunded_order_count: 1, cancelled_order_count: 1 }) }),
            ], nextCursor: null });
            return Response.json({ rows: [
                commonRow({ id: '30000000-0000-4000-8000-000000000015', name: '환불 고객', yeosachin: yeosachinPart({ paid_order_count: 1, refunded_order_count: 1 }) }),
                commonRow({ id: '30000000-0000-4000-8000-000000000016', name: '취소 고객', yeosachin: yeosachinPart({ paid_order_count: 1, cancelled_order_count: 1 }) }),
            ], nextCursor: 'next-user-page' });
        }
        if (url.pathname === '/api/admin/orders' && url.searchParams.get('orderId') === cancelledOrder.orderId) {
            return Response.json({ rows: [cancelledOrder], nextCursor: null });
        }
        return Response.json({ rows: [], nextCursor: null });
    });
    vi.stubGlobal('fetch', fetch);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<AdminConsole initialRequestId="" initialView="users" initialTab="table" />));
        const button = (label: string) => [...container.querySelectorAll('button')].find(el => el.textContent === label)!;
        expect(fetch.mock.calls.some(([input]) => input === '/api/admin/user-order-history')).toBe(false);
        await act(async () => button('더 불러오기').click());
        const groupText = (name: string) => [...container.querySelectorAll('tbody.ac-cu-group')].find(group => group.querySelector('.ac-cu-name b')?.textContent === name)?.textContent;
        expect(groupText('고객')).toMatch(/결제 3건.*환불 1건부분 환불 1건취소 1건/);
        expect(groupText('환불 고객')).toContain('환불 1건');
        expect(groupText('취소 고객')).toContain('취소 1건');
        const customer = container.querySelector<HTMLButtonElement>('button[aria-label="고객 상세 열기"]')!;
        customer.focus();
        await act(async () => customer.click());
        const drawer = container.querySelector('dialog[open]')!;
        expect(drawer.querySelector('h2')?.textContent).toBe('고객');
        expect(drawer.textContent).toContain('계정 정보');
        expect(drawer.textContent).toContain('이 고객이 남긴 피드백');
        expect(drawer.textContent).toContain('환불 완료');
        expect(container.textContent).toContain('취소');
        await act(async () => button('주문 더 불러오기').click());
        expect(container.textContent).toContain('부분 환불');
        fetch.mockClear();
        failFirstHistoryPage = true;
        await act(async () => drawer.querySelector<HTMLButtonElement>('button[aria-label="유저 상세 새로고침"]')!.click());
        expect(fetch.mock.calls.some(([input]) => String(input).includes('cursor=next-user-page'))).toBe(true);
        const history = container.querySelector('.ac-user-order-history')!;
        const retry = [...history.querySelectorAll('button')].find(el => el.textContent === '다시 시도')!;
        await act(async () => retry.click());
        expect(fetch.mock.calls.filter(([input]) => input === '/api/admin/user-order-history')
            .map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ userId }, { userId }]);
        expect(container.textContent).toContain('환불 완료');
        const order = [...container.querySelectorAll('a')].find(link => link.textContent === '@cancelled.example');
        const href = new URL(order!.href);
        expect(href.searchParams.get('orderId')).toBe(cancelledOrder.orderId);
        failAccountRefresh = true;
        await act(async () => drawer.querySelector<HTMLButtonElement>('button[aria-label="유저 상세 새로고침"]')!.click());
        expect(drawer.querySelector('section[aria-labelledby="admin-user-account-title"] [role="alert"]')?.textContent).toContain('다시 시도');
        await act(async () => drawer.querySelector<HTMLButtonElement>('button[aria-label="유저 상세 닫기"]')!.click());
        expect(container.querySelector('dialog')).toBeNull();
        expect(document.activeElement).toBe(customer);

        await act(async () => root.render(<AdminConsole key="audit" initialRequestId="" initialOrderId={href.searchParams.get('orderId')!} />));
        expect(fetch.mock.calls.some(([input]) => input === `/api/admin/orders?orderId=${cancelledOrder.orderId}`)).toBe(true);
        expect(container.querySelector('h1')?.textContent).toBe('@cancelled.example');
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it.each([
    ['completed', '탈퇴한 유저', '2026-12-04T01:35:00Z'],
    ['database_purged', '탈퇴 처리 중인 유저', null],
])('finds a %s account by ID and opens retained orders without showing the scrubbed identity', async (withdrawalState, label, withdrawnAt) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const userId = '30000000-0000-4000-8000-000000000021';
    const orderId = '30000000-0000-4000-8000-000000000022';
    const requestId = '30000000-0000-4000-8000-000000000023';
    let removed = false;
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'https://example.test');
        if (url.pathname === '/api/admin/common-users/memos') return Response.json({ memos: [] });
        if (url.pathname === '/api/admin/common-users' && init?.method === 'POST') {
            expect(url.search).toBe('');
            expect(JSON.parse(String(init.body))).toEqual({ userId, scope: 'all' });
            return Response.json({ rows: [commonRow({
                id: userId, lifecycle: 'retired', withdrawal_state: withdrawalState as CommonUserRow['withdrawal_state'], withdrawn_at: withdrawnAt,
                email: 'retired+fixture@deleted.invalid', yeosachin: yeosachinPart({ paid_order_count: 1, refunded_order_count: 1, paid_amount_krw: 14900 }),
                ...(removed ? {} : { gender: 'female', birthyear: '1997', retained_demographics: true }),
            })], nextCursor: null });
        }
        if (url.pathname === '/api/admin/users/retained-demographics') {
            expect(init?.method).toBe('DELETE');
            expect(JSON.parse(String(init?.body))).toEqual({ userId });
            removed = true;
            return Response.json({ removed: true });
        }
        if (url.pathname === '/api/admin/result-feedback') return Response.json({ rows: [{
            id: '30000000-0000-4000-8000-000000000024', request_id: requestId,
            created_at: '2026-12-03T08:00:00Z', body: '결과 검토를 요청합니다.',
        }], nextCursor: null });
        if (url.pathname === '/api/admin/user-order-history') return Response.json({ rows: [{
            orderId, orderStatus: 'refunded', targetInstagramId: 'deleted', planId: 'basic',
            paidAt: '2026-12-03T08:00:00Z', paidAmountKrw: 14900, partiallyRefunded: false,
        }], nextCursor: null });
        return Response.json({ rows: [], nextCursor: null });
    }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<AdminConsole initialRequestId="" initialView="users" initialTab="table" />));
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="유저 검색"]')!.click());
        const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
        await act(async () => changeInput(search, userId));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 310)); });
        const opener = container.querySelector<HTMLButtonElement>(`button[aria-label="${label} 상세 열기"]`)!;
        expect(container.textContent).toContain('환불 1건');
        await act(async () => opener.click());
        const drawer = container.querySelector('dialog[open]')!;
        expect(drawer.textContent).toContain('탈퇴 시각');
        expect(drawer.textContent).toContain('탈퇴 사유—');
        expect(drawer.textContent).toContain('환불 완료');
        expect(drawer.textContent).not.toContain('retired+fixture@deleted.invalid');
        expect([...drawer.querySelectorAll('a')].find(link => link.textContent === '주문 감사 열기')?.getAttribute('href'))
            .toBe(`/admin0min?view=orders&orderId=${orderId}`);
        expect(drawer.textContent).toContain('1997');
        expect(drawer.textContent).toContain('결과 검토를 요청합니다.');
        expect([...drawer.querySelectorAll('a')].find(link => link.textContent === requestId)?.getAttribute('href'))
            .toBe(`/admin0min?view=orders&orderSearch=${requestId}`);
        const remove = [...drawer.querySelectorAll('button')].find(button => button.textContent === '보관된 성별·출생연도 삭제')!;
        await act(async () => remove.click());
        expect(removed).toBe(true);
        expect(drawer.textContent).not.toContain('1997');
        expect(drawer.textContent).toContain('결과 검토를 요청합니다.');
    } finally {
        await act(async () => root.unmount());
    }
});

it('shows a Cherry member who left by the contacts kept for open Groble or refund work, and nothing once they are dropped', () => {
    const left = commonRow({
        id: '30000000-0000-4000-8000-000000000031', lifecycle: 'retired', withdrawal_state: 'completed', withdrawn_at: '2026-12-19T10:00:00Z',
        name: null, email: 'retired+fixture@deleted.invalid', phone_number: null, phone_number_normalized: null, cherry: cherryPart(),
    });
    const kept = { ...left, withdrawn_contacts: { name: '김체리', email: 'me@example.com', phone_number_normalized: '+821011112222' } };
    expect([personLabel(kept), visibleEmail(kept), visiblePhone(kept)]).toEqual(['김체리', 'me@example.com', '010-1111-2222']);
    expect([personLabel(left), visibleEmail(left), visiblePhone(left)]).toEqual(['탈퇴한 유저', null, null]);
});

it('reads a free pass as 이용 중 until its end, not as a cancellation, while a paid plan set to stop is 해지 예정', () => {
    const base = { status: 'active', cancel_at_period_end: true, current_period_end: '2026-12-26T00:00:00Z', ended_at: null };
    expect(subscriptionStatus({ ...base, payment_provider: 'grant' }).label).toBe('이용 중');
    expect(subscriptionStatus({ ...base, payment_provider: 'groble' }).label).toBe('해지 예정');
});
