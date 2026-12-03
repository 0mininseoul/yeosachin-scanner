// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
    EarlybirdPlanCountdown,
    useEarlybirdPromotionActive,
} from '@/components/earlybird-plan-countdown';

function PromotionFixture() {
    return useEarlybirdPromotionActive() ? createElement(EarlybirdPlanCountdown) : null;
}

it('shows three changing digits after the seconds label and disappears at the Seoul deadline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.setSystemTime(new Date('2026-12-10T23:58:58.650+09:00'));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(createElement(PromotionFixture)));
        expect(container.querySelector('[role="timer"]')?.textContent).toBe('0일 0시간 0분 01초 350');

        await act(async () => vi.advanceTimersByTimeAsync(50));
        expect(container.querySelector('[role="timer"]')?.textContent).toBe('0일 0시간 0분 01초 300');

        await act(async () => vi.advanceTimersByTimeAsync(1_300));
        expect(container.querySelector('[role="timer"]')).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        await act(async () => root.unmount());
        vi.useRealTimers();
        vi.unstubAllGlobals();
    }
});
