'use client';

import { Clock3 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useEarlybirdPromotionDeadline } from '@/hooks/useEarlybirdPromotionDeadline';
import { earlybirdPromotionDeadlineMs } from '@/lib/domain/earlybird/catalog';

const SECOND_MS = 1_000;
const TIMER_REFRESH_MS = 50;

/** The deadline rolls over every three days, so the promotion never ends; false only while server rendering. */
export function useEarlybirdPromotionActive() {
    return useEarlybirdPromotionDeadline() !== null;
}

function remainingMilliseconds() {
    const now = Date.now();
    return earlybirdPromotionDeadlineMs(now) - now;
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
                        {days}일 {hours}시간 {minutes}분 {seconds}초
                        <span aria-hidden="true"> {milliseconds}</span>
                    </span>
                </span>
            </div>
        </div>
    );
}
