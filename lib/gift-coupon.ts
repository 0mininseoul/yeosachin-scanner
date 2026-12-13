import { useSyncExternalStore } from 'react';

/**
 * A once-per-browser gift coupon with a clock (Cherry and the 판독기, owner 2026-12-13). The first plan screen of a
 * browser gives it; its start time stays in localStorage, so a reload, a login round trip and a later account all
 * find the same clock running (or run out). The coupon only frames prices the screen already sells.
 */
export type GiftCouponState = 'none' | 'active' | 'expired';

export interface GiftCoupon {
    readonly windowMs: number;
    /** When this browser was given the coupon; null if it never was. */
    readStart(): number | null;
    /** Gives the coupon now, unless this browser already has one: that one stands, so the gift comes only once. */
    start(now?: number): { endsAt: number; fresh: boolean };
    /** When this browser's coupon ends (running or over), or null if it never got one. Null on the server. */
    useEndsAt(): number | null;
}

function startFrom(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function createGiftCoupon(storageKey: string, windowMs: number): GiftCoupon {
    // Where storage refuses the coupon it still holds for this page.
    let unsaved: number | null = null;

    function readStart(): number | null {
        try {
            const saved = window.localStorage.getItem(storageKey);
            if (saved) return startFrom((JSON.parse(saved) as { startedAt?: unknown }).startedAt) ?? unsaved;
        } catch {
            // Unreadable storage: fall back to this page's coupon.
        }
        return unsaved;
    }

    function start(now = Date.now()) {
        const existing = readStart();
        if (existing !== null) return { endsAt: existing + windowMs, fresh: false };
        try {
            window.localStorage.setItem(storageKey, JSON.stringify({ startedAt: now }));
        } catch {
            // Kept for this page only.
            unsaved = now;
        }
        window.dispatchEvent(new Event(storageKey));
        return { endsAt: now + windowMs, fresh: true };
    }

    function subscribe(onChange: () => void): () => void {
        window.addEventListener(storageKey, onChange);
        // Another tab of this browser may give it first.
        window.addEventListener('storage', onChange);
        return () => {
            window.removeEventListener(storageKey, onChange);
            window.removeEventListener('storage', onChange);
        };
    }

    function useEndsAt(): number | null {
        const startedAt = useSyncExternalStore(subscribe, readStart, () => null);
        return startedAt === null ? null : startedAt + windowMs;
    }

    return { windowMs, readStart, start, useEndsAt };
}

/** "14:32": the whole minutes and seconds left of a coupon. */
export function giftClock(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/** "14:32.384": a coupon's clock down to the millisecond. */
export function giftClockFine(ms: number): string {
    const left = Math.max(0, ms);
    return `${giftClock(left)}.${String(Math.floor(left % 1000)).padStart(3, '0')}`;
}
