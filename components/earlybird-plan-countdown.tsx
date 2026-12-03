'use client';

import { Clock3 } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { EARLYBIRD_PROMOTION_ENDS_AT_MS } from '@/lib/domain/earlybird/catalog';

const SECOND_MS = 1_000;
const TIMER_REFRESH_MS = 50;
const MAX_TIMEOUT_MS = 2_147_483_647;

function isEarlybirdPromotionActive() {
    return Date.now() < EARLYBIRD_PROMOTION_ENDS_AT_MS;
}

function subscribeToEarlybirdDeadline(onChange: () => void) {
    let timeout: number | undefined;
    function schedule() {
        window.clearTimeout(timeout);
        onChange();
        const remaining = EARLYBIRD_PROMOTION_ENDS_AT_MS - Date.now();
        if (remaining > 0) {
            timeout = window.setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
        }
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('pageshow', schedule);
    return () => {
        window.clearTimeout(timeout);
        document.removeEventListener('visibilitychange', schedule);
        window.removeEventListener('pageshow', schedule);
    };
}

export function useEarlybirdPromotionActive() {
    return useSyncExternalStore(subscribeToEarlybirdDeadline, isEarlybirdPromotionActive, () => false);
}

function remainingMilliseconds() {
    return Math.max(0, EARLYBIRD_PROMOTION_ENDS_AT_MS - Date.now());
}

export function EarlybirdPlanCountdown() {
    const [remainingMs, setRemainingMs] = useState(remainingMilliseconds);

    useEffect(() => {
        const tick = () => setRemainingMs(remainingMilliseconds());
        const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
        let interval: number;
        const updateInterval = () => {
            window.clearInterval(interval);
            interval = window.setInterval(tick, motion?.matches ? SECOND_MS : TIMER_REFRESH_MS);
        };
        updateInterval();
        motion?.addEventListener?.('change', updateInterval);
        document.addEventListener('visibilitychange', tick);
        return () => {
            window.clearInterval(interval);
            motion?.removeEventListener?.('change', updateInterval);
            document.removeEventListener('visibilitychange', tick);
        };
    }, []);

    const totalSeconds = Math.floor(remainingMs / SECOND_MS);
    const days = Math.floor(totalSeconds / 86_400);
    const hours = Math.floor(totalSeconds / 3_600) % 24;
    const minutes = Math.floor(totalSeconds / 60) % 60;
    const seconds = String(totalSeconds % 60).padStart(2, '0');
    const milliseconds = String(remainingMs % SECOND_MS).padStart(3, '0');

    return (
        <div className="mx-auto max-w-[500px] border-b border-[#513131] bg-[#371d1e]">
            <div className="flex min-h-12 flex-wrap items-center justify-center gap-x-2 gap-y-1 px-3 py-2.5 text-[12px] min-[380px]:text-[14px]">
                <span className="whitespace-nowrap font-semibold text-fg">얼리버드 할인 종료까지</span>
                <span className="flex items-center gap-1.5 whitespace-nowrap font-extrabold tabular-nums text-[#ff777b]">
                    <Clock3 size={16} aria-hidden="true" className="shrink-0" />
                    <span role="timer" aria-live="off">
                        {days}일 {hours}시간 {minutes}분 {seconds}
                        <span aria-hidden="true">.{milliseconds}</span>
                        초
                    </span>
                </span>
            </div>
        </div>
    );
}
