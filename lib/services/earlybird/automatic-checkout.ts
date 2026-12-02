import {
    isEarlybirdAutoAdmissionEligible,
    readEarlybirdAutoAdmissionConfig,
    readEarlybirdPilotAutoAdmissionConfig,
} from './auto-admission-config';
import { paidResultEmailEnabled, readResultEmailKey } from './result-email-recipient';

export function isEarlybirdAutomaticCheckoutEnabled(
    now: string,
    { env, pilotOrder }: {
        env?: Readonly<Record<string, string | undefined>>;
        pilotOrder?: { userId: string; preflightId: string; planId: string };
    } = {},
): boolean {
    const environment = env ?? process.env;
    if (environment.VERCEL_ENV !== 'production' || !paidResultEmailEnabled(environment)) return false;
    // Keep Next.js's build-time public flag for production callers of this gate.
    const publicFlag = env ? env.NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT : process.env.NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT;
    try {
        const config = publicFlag === 'true'
            ? readEarlybirdAutoAdmissionConfig(environment)
            : pilotOrder && readEarlybirdPilotAutoAdmissionConfig(pilotOrder, environment);
        if (!config) return false;
        readResultEmailKey(environment);
        return isEarlybirdAutoAdmissionEligible(now, config);
    } catch {
        return false;
    }
}
