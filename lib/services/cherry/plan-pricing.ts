import { CHERRY_LIST_PRICE_KRW } from './contracts';

/** The plans the subscription card sells. Pure, so the card can compute its numbers in the browser. */
export const CHERRY_PLAN_CODES = ['reservation', 'reservation_6m', 'earlybird_monthly', 'earlybird_6m', 'regular_monthly', 'regular_6m'] as const;
export type CherryPlanCode = typeof CHERRY_PLAN_CODES[number];
export type CherryPlanTerm = '1m' | '6m';

export interface CherryPlanOption {
    code: CherryPlanCode;
    term: CherryPlanTerm;
    priceKrw: number;
    kakaoPay?: import('./contracts').NicepayTerms;
    monthlyKrw: number;
    discountPct: number;
    perDayKrw: number;
}

export interface CherryPlanOffers { audience: 'reservation' | 'earlybird'; options: Record<CherryPlanTerm, CherryPlanOption> }

export function planTermMonths(term: CherryPlanTerm): 1 | 6 {
    return term === '6m' ? 6 : 1;
}

/** Card figures: the monthly price, its discount from the list price, and about how much a day. */
export function planPricing(priceKrw: number, months: 1 | 6): Pick<CherryPlanOption, 'monthlyKrw' | 'discountPct' | 'perDayKrw'> {
    const monthlyKrw = Math.round(priceKrw / months);
    return {
        monthlyKrw,
        discountPct: Math.round((1 - monthlyKrw / CHERRY_LIST_PRICE_KRW) * 100),
        perDayKrw: Math.round(monthlyKrw * 12 / 365),
    };
}
