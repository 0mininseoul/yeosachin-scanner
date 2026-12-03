import type { PlanId } from '@/lib/domain/analysis/plan-catalog';

export const EARLYBIRD_PRICING_VERSION = 'earlybird-2026-11-v6' as const;
export const EARLYBIRD_PROMOTION_ENDS_AT_MS = Date.parse('2026-12-10T23:59:00+09:00');
export const EARLYBIRD_PROMOTION_DEADLINE_LABEL = '12월 10일 23:59';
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

export const PAID_EARLYBIRD_PLAN_IDS = ['basic', 'standard', 'plus'] as const;
export type PaidEarlybirdPlanId = (typeof PAID_EARLYBIRD_PLAN_IDS)[number];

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
} satisfies Readonly<Record<PlanId, PaidEarlybirdPlan>>);

export function isPaidEarlybirdPlanId(planId: PlanId): planId is PaidEarlybirdPlanId {
    return planId === 'basic' || planId === 'standard' || planId === 'plus';
}
