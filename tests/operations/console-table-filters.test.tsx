/** @vitest-environment jsdom */
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { OrdersView, useFilteredOrders, type OrderFilters } from '@/app/admin/console/orders-view';
import { PreflightView } from '@/app/admin/console/preflight-view';

function Orders() {
    const [filters, setFilters] = useState<OrderFilters>({ status: '', from: '', to: '' });
    const filteredOrders = useFilteredOrders(filters, 0);
    return <OrdersView
        rows={[]} loading={false} error={null} hasNext={false} onNext={() => {}} onRetry={() => {}} onOpen={() => {}}
        orderFilters={filters} onOrderFiltersChange={setFilters} filteredOrders={filteredOrders}
    />;
}

afterEach(() => vi.unstubAllGlobals());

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
            const date = panel()!.querySelector('input[type="date"]')!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(date, '2026-12-03');
            date.dispatchEvent(new Event('input', { bubbles: true }));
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
