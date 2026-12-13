import { createGiftCoupon } from '@/lib/gift-coupon';
import type { CherryPlanOffers } from '@/lib/services/cherry/plan-pricing';

export { giftClock, giftClockFine } from '@/lib/gift-coupon';

/**
 * The gift coupon (owner, 2026-12-13): the first tap on 새 맞팔 알림 받기 in this browser opens a gift box with a
 * coupon of up to the card's best discount ("최대 35%"), good for 15 minutes. The coupon only frames the early-bird
 * prices the card already sells: while it runs the card shows them, and once it is over the card shows the list
 * price instead. The checkout charges the same either way; only the screen changes.
 *
 * It is given once per browser, not per lookup: the start time stays in localStorage, so a reload, the Kakao login
 * round trip and a later lookup of another account all find the same clock running (or run out).
 */
export const CHERRY_GIFT_WINDOW_MS = 15 * 60_000;

const coupon = createGiftCoupon('cherry-gift-coupon', CHERRY_GIFT_WINDOW_MS);

/** When this browser was given the coupon; null if it never was. */
export const readCherryGiftStart = coupon.readStart;
/** Gives the coupon now, unless this browser already has one: that one stands, so the box opens only once. */
export const startCherryGift = coupon.start;
/** When this browser's coupon ends (running or over), or null if it never got one. Null on the server. */
export const useCherryGiftEndsAt = coupon.useEndsAt;

/**
 * The coupon's headline discount ("최대 35%"): the best of the card's plans. Only the early-bird card carries a
 * coupon; a reservation price or the list price has none to give.
 */
export function cherryGiftPercent(offers: CherryPlanOffers | null): number | null {
    if (!offers || offers.audience !== 'earlybird') return null;
    const best = Math.max(offers.options['1m'].discountPct, offers.options['6m'].discountPct);
    return best > 0 ? best : null;
}

export type CherryGiftState = 'none' | 'active' | 'expired';

export function cherryGiftState(endsAt: number | null, percent: number | null, now: number): CherryGiftState {
    if (endsAt === null || percent === null) return 'none';
    return now < endsAt ? 'active' : 'expired';
}
