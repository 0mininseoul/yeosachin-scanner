'use client';

import { Gift } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { OFFERED_PLAN_IDS } from '@/lib/domain/analysis/plan-catalog';
import { EARLYBIRD_PLAN_CATALOG } from '@/lib/domain/earlybird/catalog';
import { createGiftCoupon, giftClock, type GiftCouponState } from '@/lib/gift-coupon';
import './earlybird-gift.css';

/**
 * The 판독기 gift coupon (owner, 2026-12-13): the first plan screen of this browser comes with a gift box holding
 * the best early-bird discount ("최대 70%" since Pro), good for 10 minutes (owner, 2026-12-16; it was 20) (lib/gift-coupon.ts). The coupon only frames the early-bird prices the cards
 * already sell: while it runs a top bar counts it down, and once it is over the cards show the list prices with no
 * early-bird bar. The checkout charges the early-bird price either way; only the screen changes.
 */
export const EARLYBIRD_GIFT_WINDOW_MS = 10 * 60_000;
export const earlybirdGift = createGiftCoupon('earlybird-gift-coupon', EARLYBIRD_GIFT_WINDOW_MS);

/** The coupon's headline: the best early-bird discount of any plan ("최대 69%"). */
export const EARLYBIRD_GIFT_PERCENT = Math.max(
    ...OFFERED_PLAN_IDS.map(planId => EARLYBIRD_PLAN_CATALOG[planId].displayDiscountPercent),
);

export function earlybirdGiftStateAt(endsAt: number | null, now: number): GiftCouponState {
    if (endsAt === null) return 'none';
    return now < endsAt ? 'active' : 'expired';
}

/** This browser's coupon right now, for an analytics event fired outside render; 'none' while the gift UI is off. */
export function currentEarlybirdGiftState(giftUiOn: boolean): GiftCouponState {
    if (!giftUiOn) return 'none';
    const startedAt = earlybirdGift.readStart();
    return earlybirdGiftStateAt(startedAt === null ? null : startedAt + EARLYBIRD_GIFT_WINDOW_MS, Date.now());
}

/** This browser's coupon, flipping from active to expired the moment it runs out. */
export function useEarlybirdGift(): { endsAt: number | null; state: GiftCouponState } {
    const endsAt = earlybirdGift.useEndsAt();
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (endsAt === null) return;
        const timer = setTimeout(() => setNow(Date.now()), Math.max(0, endsAt - Date.now()) + 5);
        return () => clearTimeout(timer);
    }, [endsAt]);
    // `now` moves only at the end of the coupon: a coupon given later in this page's life is still in the future.
    return { endsAt, state: earlybirdGiftStateAt(endsAt, now) };
}

const CLOCK_FRAME_MS = 33;

/**
 * The plan screen's top bar while the coupon runs, in place of 얼리버드 할인 종료까지: the clock down to the
 * millisecond and a line draining with it. The gift box's clock flies into it (`data-gift-bar`). The digits are
 * written straight into the bar about 30 times a second, so the plan cards do not re-render; reduced motion moves
 * it once a second without milliseconds.
 */
export function EarlybirdGiftBar({ endsAt, percent }: { endsAt: number; percent: number }) {
    const bar = useRef<HTMLDivElement>(null);
    const whole = useRef<HTMLSpanElement>(null);
    const fraction = useRef<HTMLElement>(null);

    useEffect(() => {
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        let frame = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let drawn = 0;
        const draw = (left: number) => {
            if (whole.current) whole.current.textContent = giftClock(left);
            if (fraction.current) fraction.current.textContent = calm ? '' : `.${String(Math.floor(left % 1000)).padStart(3, '0')}`;
            bar.current?.style.setProperty('--left', String(left / EARLYBIRD_GIFT_WINDOW_MS));
            bar.current?.classList.toggle('is-last', left > 0 && left <= 60_000);
        };
        const tick = () => {
            const now = Date.now();
            const left = Math.max(0, endsAt - now);
            if (calm || now - drawn >= CLOCK_FRAME_MS || left === 0) {
                drawn = now;
                draw(left);
            }
            if (left === 0) return;
            if (calm) timer = setTimeout(tick, (left % 1000) + 5);
            else frame = requestAnimationFrame(tick);
        };
        tick();
        return () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
        };
    }, [endsAt]);

    return (
        <div ref={bar} data-gift-bar className="egb mx-auto max-w-[500px]">
            <span className="egb-label">
                <Gift size={17} aria-hidden="true" className="shrink-0" />
                <b>최대 {percent}%</b>
                <span>할인 혜택 종료까지</span>
            </span>
            <span className="egb-clock num" role="timer" aria-live="off">
                <span ref={whole}>--:--</span><small ref={fraction} aria-hidden="true" />
            </span>
            <i className="egb-drain" aria-hidden="true" />
        </div>
    );
}
