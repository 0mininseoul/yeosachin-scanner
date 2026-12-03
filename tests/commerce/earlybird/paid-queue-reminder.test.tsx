// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaidQueueReminder } from '@/components/paid-queue-reminder';

const orderId = '123e4567-e89b-42d3-a456-426614174001';
let container: HTMLDivElement;
let root: Root;

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const showModal = vi.fn(function(this: HTMLDialogElement) {
    this.open = true;
});

beforeEach(() => {
    sessionStorage.clear();
    showModal.mockClear();
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
        configurable: true, value: showModal,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

async function renderReminder(order: object | null) {
    const fetchStatus = vi.fn().mockResolvedValue(Response.json({ order }));
    vi.stubGlobal('fetch', fetchStatus);
    await act(async () => root.render(<PaidQueueReminder />));
    return fetchStatus;
}

describe('paid queue reminder', () => {
    it('opens a waiting order with its direct owner status link', async () => {
        const fetchStatus = await renderReminder({ orderId, planId: 'plus' });

        expect(fetchStatus).toHaveBeenCalledWith(
            '/api/earlybird/orders/latest?view=waiting',
            expect.objectContaining({ cache: 'no-store' }),
        );
        const dialog = container.querySelector('dialog[open]');
        expect(dialog?.textContent).toContain('아직 분석 대기 중이에요');
        expect(dialog?.querySelector('a')?.getAttribute('href'))
            .toBe(`/earlybird?plan=plus&orderId=${orderId}`);
    });

    it('does not show a popup without a waiting order', async () => {
        await renderReminder(null);

        expect(showModal).not.toHaveBeenCalled();
        expect(container.querySelector('dialog')).toBeNull();
    });

    it('does not reopen the same reminder in the same tab after dismissal', async () => {
        sessionStorage.setItem(`paid-queue-reminder:${orderId}`, 'dismissed');
        await renderReminder({ orderId, planId: 'plus' });

        expect(showModal).not.toHaveBeenCalled();
        expect(container.querySelector('dialog')).toBeNull();
    });
});
