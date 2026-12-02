import {
    isEarlybirdAutoAdmissionEligible,
    readEarlybirdAutoAdmissionConfig,
    readEarlybirdPilotAutoAdmissionConfig,
} from './auto-admission-config';
import { paidResultEmailEnabled, readResultEmailKey } from './result-email-recipient';

export function isEarlybirdAutomaticCheckoutEnabled(
    now: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
    pilotOrder?: { userId: string; preflightId: string; planId: string },
): boolean {
    if (env.VERCEL_ENV !== 'production' || !paidResultEmailEnabled(env)) return false;
    try {
        const config = env.NEXT_PUBLIC_EARLYBIRD_AUTOMATIC_CHECKOUT === 'true'
            ? readEarlybirdAutoAdmissionConfig(env)
            : pilotOrder && readEarlybirdPilotAutoAdmissionConfig(pilotOrder, env);
        if (!config) return false;
        readResultEmailKey(env);
        return isEarlybirdAutoAdmissionEligible(now, config);
    } catch {
        return false;
    }
}
