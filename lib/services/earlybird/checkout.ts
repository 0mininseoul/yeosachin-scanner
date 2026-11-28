import { createHash } from 'node:crypto';
import type { EarlybirdCheckoutDisclosureVersion, PaidEarlybirdPlanId } from '@/lib/domain/earlybird/catalog';
import {
    EARLYBIRD_AUTOMATIC_DISCLOSURE_TEXT,
    EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
    EARLYBIRD_CHECKOUT_DISCLOSURES,
    EARLYBIRD_DISCLOSURE_TEXT,
    EARLYBIRD_DISCLOSURE_VERSION,
    EARLYBIRD_PLAN_CATALOG,
    EARLYBIRD_PRICING_VERSION,
    isPaidEarlybirdPlanId,
} from '@/lib/domain/earlybird/catalog';
import { isEarlybirdAutoAdmissionEligible, readEarlybirdAutoAdmissionConfig } from './auto-admission-config';
import { paidResultEmailEnabled, readResultEmailKey } from './result-email-recipient';
import type { PlanId } from '@/lib/domain/analysis/plan-catalog';
import { readGrobleConfig } from '@/lib/services/groble/config';
import { normalizeKoreanMobileNumber } from '@/lib/services/identity/phone-number';
import {
    earlybirdStore,
    EarlybirdPersistenceError,
    type EarlybirdCheckoutRecoveryRecord,
} from './store';
import { isEarlybirdCheckoutRecoverableAt } from './recovery-window';

export class EarlybirdWaitlistRequiredError extends Error {
    constructor() {
        super('EARLYBIRD_WAITLIST_REQUIRED');
        this.name = 'EarlybirdWaitlistRequiredError';
    }
}

export class EarlybirdSoldOutError extends Error {
    constructor() {
        super('EARLYBIRD_SOLD_OUT');
        this.name = 'EarlybirdSoldOutError';
    }
}

export class EarlybirdCheckoutRecoveryError extends Error {
    readonly code:
        | 'EARLYBIRD_CHECKOUT_RECOVERY_NOT_FOUND'
        | 'EARLYBIRD_CHECKOUT_NOT_RECOVERABLE';

    constructor(code: EarlybirdCheckoutRecoveryError['code']) {
        super(code);
        this.name = 'EarlybirdCheckoutRecoveryError';
        this.code = code;
    }
}

const LEGACY_EARLYBIRD_DISCLOSURE_VERSION = 'earlybird-24h-v1';
const LEGACY_EARLYBIRD_DISCLOSURE_TEXT =
    '현재 얼리버드 기간에는 즉시 자동 판독이 아닌, 결제 완료 후 24시간 이내 판독 결과를 제공합니다.';
const PREVIOUS_AUTOMATIC_DISCLOSURE_TEXT = '결제 확인 후 판독이 자동으로 시작됩니다.';

export class EarlybirdCheckoutDisclosureChangedError extends Error {
    constructor(readonly version: EarlybirdCheckoutDisclosureVersion) {
        super('EARLYBIRD_DISCLOSURE_REFRESH_REQUIRED');
    }
}
const HISTORICAL_EARLYBIRD_AMOUNTS: Readonly<Record<string, Readonly<Partial<Record<PaidEarlybirdPlanId, number>>>>> = Object.freeze({
    'earlybird-2026-07-v1': Object.freeze({ basic: 14_900, standard: 19_900 }),
    'earlybird-2026-07-v2': Object.freeze({ basic: 6_900, standard: 9_900 }),
    'earlybird-2026-08-v3': Object.freeze({ basic: 990, standard: 1_990 }),
    'earlybird-2026-08-v4': Object.freeze({ basic: 1_990, standard: 2_990 }),
    'earlybird-2026-08-v5': Object.freeze({ basic: 9_900, standard: 19_900 }),
});

function recoverableAmount(
    pricingVersion: string,
    planId: PaidEarlybirdPlanId
): number | null {
    if (pricingVersion === EARLYBIRD_PRICING_VERSION) {
        return EARLYBIRD_PLAN_CATALOG[planId].earlybirdAmountKrw;
    }
    return HISTORICAL_EARLYBIRD_AMOUNTS[
        pricingVersion as keyof typeof HISTORICAL_EARLYBIRD_AMOUNTS
    ]?.[planId] ?? null;
}

function isRecoverableDisclosure(record: {
    disclosureVersion: string;
    disclosureText: string;
}): boolean {
    return (
        record.disclosureVersion === EARLYBIRD_DISCLOSURE_VERSION
        && record.disclosureText === EARLYBIRD_DISCLOSURE_TEXT
    ) || (
        record.disclosureVersion === LEGACY_EARLYBIRD_DISCLOSURE_VERSION
        && record.disclosureText === LEGACY_EARLYBIRD_DISCLOSURE_TEXT
    ) || (
        record.disclosureVersion === 'earlybird-auto-start-v2'
        && record.disclosureText === PREVIOUS_AUTOMATIC_DISCLOSURE_TEXT
    ) || (
        record.disclosureVersion === EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION
        && record.disclosureText === EARLYBIRD_AUTOMATIC_DISCLOSURE_TEXT
    );
}

function isAutomaticCheckoutEnabled(input: { userId: string; preflightId: string; planId: PlanId }, now: string): boolean {
    if (process.env.VERCEL_ENV !== 'production' || !paidResultEmailEnabled(process.env)) return false;
    const publicEnabled = process.env.NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT === 'true';
    if (!publicEnabled) {
        const pilot = process.env.EARLYBIRD_AUTO_CHECKOUT_PILOT_SHA256;
        if (input.planId !== 'plus' || !pilot
            || createHash('sha256').update(`${input.userId}:${input.preflightId}`).digest('hex') !== pilot) return false;
    }
    try {
        readResultEmailKey(process.env);
        return isEarlybirdAutoAdmissionEligible(now, readEarlybirdAutoAdmissionConfig());
    } catch {
        return false;
    }
}

export function isEarlybirdCheckoutRecordRecoverable(
    record: EarlybirdCheckoutRecoveryRecord,
    input: {
        userId: string;
        planId: PaidEarlybirdPlanId;
        targetInstagramId: string | null;
        currentPhone: CurrentEarlybirdCheckoutPhone;
        now?: Date;
    },
): boolean {
    if (
        record.userId !== input.userId
        || record.status !== 'payment_pending'
        || record.planId !== input.planId
        || (
            input.targetInstagramId !== null
            && record.targetInstagramId !== input.targetInstagramId
        )
        || record.checkoutBlockedAt !== null
        || record.checkoutBlockedReason !== null
        || !isEarlybirdCheckoutRecoverableAt(
            record.createdAt,
            (input.now ?? new Date()).getTime(),
        )
    ) return false;

    const config = readGrobleConfig();
    const amountKrw = recoverableAmount(record.pricingVersion, record.planId);
    const currentAmountKrw =
        EARLYBIRD_PLAN_CATALOG[record.planId].earlybirdAmountKrw;
    return (
        amountKrw !== null
        && record.expectedAmountKrw === amountKrw
        && record.expectedAmountKrw === currentAmountKrw
        && record.expectedProductId === config.productIds[record.planId]
        && record.buyerMatchPolicy === 'verified_kakao_phone'
        && Boolean(record.expectedBuyerPhoneNumberNormalized)
        && record.expectedBuyerPhoneVerificationSource === 'kakao_rest_api'
        && record.expectedBuyerPhoneNumberNormalized
            === input.currentPhone.normalizedPhone
        && record.expectedBuyerPhoneVerificationSource
            === input.currentPhone.verificationSource
        && isRecoverableDisclosure(record)
        && Boolean(record.disclosureAcceptedAt)
        && Boolean(record.sellerReference)
        && record.sellerReferenceConfirmedAt === null
        && record.paymentId === null
        && record.actualGrobleProductId === null
        && record.actualAmountKrw === null
        && record.paidAt === null
    );
}

export interface CurrentEarlybirdCheckoutPhone {
    normalizedPhone: string;
    verificationSource: 'kakao_rest_api';
}

export async function loadCurrentEarlybirdCheckoutPhone(
    userId: string,
    now: Date = new Date()
): Promise<CurrentEarlybirdCheckoutPhone> {
    const current = await earlybirdStore.findCurrentCheckoutPhone(userId);
    const verifiedAtMs = current?.verifiedAt
        ? Date.parse(current.verifiedAt)
        : Number.NaN;
    if (
        !current
        || current.provider !== 'kakao'
        || !current.phoneNumber
        || !current.phoneNumberNormalized
        || normalizeKoreanMobileNumber(current.phoneNumber)
            !== current.phoneNumberNormalized
        || current.verificationSource !== 'kakao_rest_api'
        || !Number.isFinite(verifiedAtMs)
        || verifiedAtMs < now.getTime() - 24 * 60 * 60 * 1_000
    ) {
        throw new EarlybirdPersistenceError('CHECKOUT_PHONE_REQUIRED');
    }
    return Object.freeze({
        normalizedPhone: current.phoneNumberNormalized,
        verificationSource: 'kakao_rest_api',
    });
}

export async function createEarlybirdCheckout(input: {
    userId: string;
    preflightId: string;
    planId: PlanId;
    disclosureVersion?: EarlybirdCheckoutDisclosureVersion;
}) {
    if (!isPaidEarlybirdPlanId(input.planId)) {
        throw new EarlybirdWaitlistRequiredError();
    }
    const config = readGrobleConfig();
    const productId = config.productIds[input.planId];
    if (!productId) throw new EarlybirdWaitlistRequiredError();
    const plan = EARLYBIRD_PLAN_CATALOG[input.planId];
    const now = new Date().toISOString();
    const disclosureVersion = isAutomaticCheckoutEnabled(input, now)
        ? EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION : EARLYBIRD_DISCLOSURE_VERSION;
    if ((input.disclosureVersion ?? EARLYBIRD_DISCLOSURE_VERSION) !== disclosureVersion) {
        throw new EarlybirdCheckoutDisclosureChangedError(disclosureVersion);
    }
    const record = await earlybirdStore.createCheckout({
        userId: input.userId,
        preflightId: input.preflightId,
        planId: input.planId,
        productId,
        amountKrw: plan.earlybirdAmountKrw,
        pricingVersion: EARLYBIRD_PRICING_VERSION,
        disclosureVersion,
        disclosureText: EARLYBIRD_CHECKOUT_DISCLOSURES[disclosureVersion],
        disclosureAcceptedAt: now,
    });
    return Object.freeze({
        orderId: record.orderId,
        created: record.created,
    });
}

export async function recoverEarlybirdCheckout(input: {
    userId: string;
    preflightId: string;
    planId: PaidEarlybirdPlanId;
    targetInstagramId: string | null;
    currentPhone: CurrentEarlybirdCheckoutPhone;
    now?: Date;
}) {
    const record = await earlybirdStore.findCheckoutForRecovery(
        input.userId,
        input.preflightId,
        input.targetInstagramId,
        input.planId,
    );
    if (!record) {
        throw new EarlybirdCheckoutRecoveryError(
            'EARLYBIRD_CHECKOUT_RECOVERY_NOT_FOUND'
        );
    }
    if (await earlybirdStore.isCheckoutLineageSuperseded(record)) {
        throw new EarlybirdCheckoutRecoveryError(
            'EARLYBIRD_CHECKOUT_NOT_RECOVERABLE'
        );
    }
    if (!isEarlybirdCheckoutRecordRecoverable(record, input)) {
        throw new EarlybirdCheckoutRecoveryError(
            'EARLYBIRD_CHECKOUT_NOT_RECOVERABLE'
        );
    }

    return Object.freeze({
        orderId: record.orderId,
        planId: record.planId,
        expectedAmountKrw: record.expectedAmountKrw,
    });
}

export async function joinEarlybirdWaitlist(input: {
    userId: string;
    preflightId: string;
}) {
    return earlybirdStore.joinWaitlist(input.userId, input.preflightId);
}
