// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
    EarlybirdPlanCountdown,
    useEarlybirdPromotionActive,
} from '@/components/earlybird-plan-countdown';
import { useEarlybirdPromotionDeadline } from '@/hooks/useEarlybirdPromotionDeadline';
import {
    earlybirdPromotionDeadlineMs,
    formatEarlybirdPromotionDeadline,
} from '@/lib/domain/earlybird/catalog';

function PromotionFixture() {
    return useEarlybirdPromotionActive() ? createElement(EarlybirdPlanCountdown) : null;
}

function DeadlineFixture() {
    const deadline = useEarlybirdPromotionDeadline();
    return createElement('p', null, deadline === null ? 'none' : formatEarlybirdPromotionDeadline(deadline));
}

async function withFakeClock(iso: string, run: (container: HTMLDivElement) => Promise<void>, fixture: () => unknown) {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.setSystemTime(new Date(iso));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(createElement(fixture as () => null)));
        await run(container);
    } finally {
        await act(async () => root.unmount());
        vi.useRealTimers();
        vi.unstubAllGlobals();
    }
}

it('rolls the deadline over every three days from 12월 10일 23:59 KST', () => {
    const at = (iso: string) => formatEarlybirdPromotionDeadline(earlybirdPromotionDeadlineMs(Date.parse(iso)));
    expect(at('2026-12-09T12:00:00+09:00')).toBe('12월 10일 23:59');
    expect(at('2026-12-10T23:58:59.999+09:00')).toBe('12월 10일 23:59');
    expect(at('2026-12-10T23:59:00+09:00')).toBe('12월 13일 23:59');
    expect(at('2026-12-11T01:00:00+09:00')).toBe('12월 13일 23:59');
    expect(at('2026-12-13T23:59:00+09:00')).toBe('12월 16일 23:59');
    expect(at('2026-12-31T23:59:00+09:00')).toBe('1월 3일 23:59');
});

it('shows three changing digits after the seconds label and starts a new three days at the deadline', async () => {
    await withFakeClock('2026-12-13T23:58:58.650+09:00', async (container) => {
        const timer = () => container.querySelector('[role="timer"]')?.textContent;
        expect(timer()).toBe('0일 0시간 0분 01초 350');

        await act(async () => vi.advanceTimersByTimeAsync(50));
        expect(timer()).toBe('0일 0시간 0분 01초 300');

        await act(async () => vi.advanceTimersByTimeAsync(1_300));
        expect(timer()).toBe('3일 0시간 0분 00초 000');

        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(timer()).toBe('2일 23시간 59분 59초 000');
    }, PromotionFixture);
});

it('moves the shown deadline to the next cycle when the current one passes', async () => {
    await withFakeClock('2026-12-16T23:58:59.000+09:00', async (container) => {
        expect(container.textContent).toBe('12월 16일 23:59');
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(container.textContent).toBe('12월 19일 23:59');
    }, DeadlineFixture);
});
