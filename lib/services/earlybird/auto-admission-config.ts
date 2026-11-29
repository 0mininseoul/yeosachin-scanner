import { createHash } from 'node:crypto';
import { z } from 'zod';

const autoAdmissionNotBeforeSchema = z.string().datetime({ offset: true });
const autoAdmissionPaidAtSchema = z.string().datetime({ offset: true });

export type EarlybirdAutoAdmissionConfig = Readonly<{
    enabled: boolean;
    notBeforeMs: number | null;
}>;

export function readEarlybirdAutoAdmissionConfig(
    environment: Readonly<Record<string, string | undefined>> = process.env
): EarlybirdAutoAdmissionConfig {
    const enabled = environment.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED;
    if (enabled === undefined || enabled === 'false') {
        return { enabled: false, notBeforeMs: null };
    }
    if (enabled !== 'true') {
        throw new Error('EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED_INVALID');
    }

    const parsedNotBefore = autoAdmissionNotBeforeSchema.safeParse(
        environment.EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE
    );
    if (!parsedNotBefore.success) {
        throw new Error('EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE_INVALID');
    }
    const notBeforeMs = Date.parse(parsedNotBefore.data);
    if (!Number.isFinite(notBeforeMs)) {
        throw new Error('EARLYBIRD_WEBHOOK_AUTO_ADMISSION_NOT_BEFORE_INVALID');
    }
    return { enabled: true, notBeforeMs };
}

export function isEarlybirdAutoAdmissionEligible(
    paidAt: string | null,
    config: EarlybirdAutoAdmissionConfig,
): boolean {
    if (!config.enabled || config.notBeforeMs === null || paidAt === null) {
        return false;
    }
    const parsedPaidAt = autoAdmissionPaidAtSchema.safeParse(paidAt);
    if (!parsedPaidAt.success) return false;
    const paidAtMs = Date.parse(parsedPaidAt.data);
    return Number.isFinite(paidAtMs) && paidAtMs >= config.notBeforeMs;
}

/** The signed checkout pilot can run while shared webhook admission is closed. */
export function readEarlybirdPilotAutoAdmissionConfig(
    input: { userId: string; preflightId: string; planId: string; confirmedPaymentReplay?: boolean },
    environment: Readonly<Record<string, string | undefined>> = process.env,
): EarlybirdAutoAdmissionConfig | null {
    const pilot = environment.EARLYBIRD_AUTO_CHECKOUT_PILOT_SHA256;
    if (environment.VERCEL_ENV !== 'production' || environment.NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT === 'true'
        || input.planId !== 'plus' || !pilot) return null;
    if (!input.confirmedPaymentReplay
        && createHash('sha256').update(`${input.userId}:${input.preflightId}`).digest('hex') !== pilot) return null;
    return readEarlybirdAutoAdmissionConfig({ ...environment, EARLYBIRD_WEBHOOK_AUTO_ADMISSION_ENABLED: 'true' });
}
