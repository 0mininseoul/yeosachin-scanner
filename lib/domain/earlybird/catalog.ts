import type { PlanId } from '@/lib/domain/analysis/plan-catalog';

export const EARLYBIRD_PRICING_VERSION = 'earlybird-2026-11-v6' as const;
// The earlybird price stays on (owner, 2026-12-11): the plan screen's deadline
// rolls over every three days from the first one, 12월 10일 23:59 KST, so every
// visitor sees the same next deadline (12월 13일, 16일, ... 23:59).
const EARLYBIRD_PROMOTION_FIRST_DEADLINE_MS = Date.parse('2026-12-10T23:59:00+09:00');
export const EARLYBIRD_PROMOTION_CYCLE_MS = 3 * 24 * 60 * 60 * 1_000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1_000;

/** The next deadline strictly after `nowMs`; at a deadline the next cycle starts. */
export function earlybirdPromotionDeadlineMs(nowMs: number): number {
    if (nowMs < EARLYBIRD_PROMOTION_FIRST_DEADLINE_MS) return EARLYBIRD_PROMOTION_FIRST_DEADLINE_MS;
    const cyclesPassed = Math.floor((nowMs - EARLYBIRD_PROMOTION_FIRST_DEADLINE_MS) / EARLYBIRD_PROMOTION_CYCLE_MS);
    return EARLYBIRD_PROMOTION_FIRST_DEADLINE_MS + (cyclesPassed + 1) * EARLYBIRD_PROMOTION_CYCLE_MS;
}

/** A deadline in Seoul time, e.g. '12월 13일 23:59'. */
export function formatEarlybirdPromotionDeadline(deadlineMs: number): string {
    const seoul = new Date(deadlineMs + KST_OFFSET_MS);
    const hours = String(seoul.getUTCHours()).padStart(2, '0');
    const minutes = String(seoul.getUTCMinutes()).padStart(2, '0');
    return `${seoul.getUTCMonth() + 1}월 ${seoul.getUTCDate()}일 ${hours}:${minutes}`;
}
export const EARLYBIRD_DISCLOSURE_VERSION = 'earlybird-manual-email-v3' as const;
export const EARLYBIRD_DISCLOSURE_TEXT =
    '결제 확인 후 1일 이내에 결제할 때 입력한 이메일로 판독 결과를 보내드려요.' as const;
export const EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION = 'earlybird-auto-email-v4' as const;
export const EARLYBIRD_AUTOMATIC_DISCLOSURE_TEXT =
    '결제 확인 후 순서대로 판독을 시작하고, 결과가 준비되면 결제할 때 입력한 이메일로 알려드려요.' as const;

export const EARLYBIRD_CHECKOUT_DISCLOSURES = {
    [EARLYBIRD_DISCLOSURE_VERSION]: EARLYBIRD_DISCLOSURE_TEXT,
    [EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION]: EARLYBIRD_AUTOMATIC_DISCLOSURE_TEXT,
} as const;
export type EarlybirdCheckoutDisclosureVersion = keyof typeof EARLYBIRD_CHECKOUT_DISCLOSURES;

export const PAID_EARLYBIRD_PLAN_IDS = ['basic', 'standard', 'plus', 'pro'] as const;
export type PaidEarlybirdPlanId = (typeof PAID_EARLYBIRD_PLAN_IDS)[number];

/** Customer-facing plan names for server-built messages. */
export const PLAN_NAMES = {
    basic: 'Basic',
    standard: 'Standard',
    plus: 'Plus',
    pro: 'Pro',
} as const satisfies Readonly<Record<PaidEarlybirdPlanId, string>>;

type PaidEarlybirdPlan = Readonly<{
    planId: PaidEarlybirdPlanId;
    referenceAmountKrw: number;
    earlybirdAmountKrw: number;
    displayDiscountPercent: number;
    serverLimit: 10;
    fulfillment: 'groble_payment';
}>;

export const EARLYBIRD_PLAN_CATALOG = Object.freeze({
    basic: Object.freeze({
        planId: 'basic',
        referenceAmountKrw: 10_900,
        earlybirdAmountKrw: 3_900,
        displayDiscountPercent: 64,
        serverLimit: 10,
        fulfillment: 'groble_payment',
    } satisfies PaidEarlybirdPlan),
    standard: Object.freeze({
        planId: 'standard',
        referenceAmountKrw: 20_900,
        earlybirdAmountKrw: 6_900,
        displayDiscountPercent: 67,
        serverLimit: 10,
        fulfillment: 'groble_payment',
    } satisfies PaidEarlybirdPlan),
    plus: Object.freeze({
        planId: 'plus',
        referenceAmountKrw: 34_900,
        earlybirdAmountKrw: 10_900,
        displayDiscountPercent: 69,
        serverLimit: 10,
        fulfillment: 'groble_payment',
    } satisfies PaidEarlybirdPlan),
    pro: Object.freeze({
        planId: 'pro',
        referenceAmountKrw: 49_900,
        earlybirdAmountKrw: 14_900,
        displayDiscountPercent: 70,
        serverLimit: 10,
        fulfillment: 'groble_payment',
    } satisfies PaidEarlybirdPlan),
} satisfies Readonly<Record<PlanId, PaidEarlybirdPlan>>);

export function isPaidEarlybirdPlanId(planId: string): planId is PaidEarlybirdPlanId {
    return (PAID_EARLYBIRD_PLAN_IDS as readonly string[]).includes(planId);
}
