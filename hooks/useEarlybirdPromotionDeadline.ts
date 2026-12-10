'use client';

import { useSyncExternalStore } from 'react';
import { earlybirdPromotionDeadlineMs } from '@/lib/domain/earlybird/catalog';

const MAX_TIMEOUT_MS = 2_147_483_647;

function currentDeadline() {
    return earlybirdPromotionDeadlineMs(Date.now());
}

// Wakes React at each deadline so the next three-day cycle replaces it on screen.
function subscribeToDeadlineRollover(onChange: () => void) {
    let timeout: number | undefined;
    function schedule() {
        window.clearTimeout(timeout);
        onChange();
        const remaining = currentDeadline() - Date.now();
        timeout = window.setTimeout(schedule, Math.min(Math.max(remaining, 0), MAX_TIMEOUT_MS));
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

/** The plan screen's next earlybird deadline, or null while server rendering: the clock is the visitor's. */
export function useEarlybirdPromotionDeadline(): number | null {
    return useSyncExternalStore(subscribeToDeadlineRollover, currentDeadline, () => null);
}
