import { CHERRY_CONSENTS } from '@/lib/services/cherry/contracts';
import type { CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';

/**
 * A 체리 시작하기 tap made signed out, kept in this tab while Kakao login runs, so the start can go on after it.
 * The pay button only starts once every consent is ticked, so a saved start stands for all of them. It lives in
 * sessionStorage, not the address: a link can never carry someone's consent.
 */
export type CherryPendingPay = {
    checkId: string; term: CherryPlanTerm; code: string; priceKrw: number; termsVersion: string; at: number;
};

const KEY = 'cherry_pending_pay';
/** Kakao sign-up with phone verification can take a while; an older tap is not acted on. */
export const PENDING_PAY_MAX_AGE_MS = 30 * 60_000;

export function savePendingPay(pending: CherryPendingPay): void {
    try {
        window.sessionStorage.setItem(KEY, JSON.stringify(pending));
    } catch {
        // Without storage the member ticks the consents again after login.
    }
}

/** The visitor changed the card or closed the login: a saved start no longer says what they chose. */
export function clearPendingPay(): void {
    try {
        window.sessionStorage.removeItem(KEY);
    } catch {
        // Nothing saved, then.
    }
}

/** Reads and forgets the saved start, if it is for this lookup and recent. */
export function takePendingPay(checkId: string, now = Date.now()): CherryPendingPay | null {
    let raw: string | null = null;
    try {
        raw = window.sessionStorage.getItem(KEY);
        window.sessionStorage.removeItem(KEY);
    } catch {
        return null;
    }
    if (!raw) return null;
    try {
        const value = JSON.parse(raw) as Partial<CherryPendingPay>;
        if (value.checkId !== checkId || (value.term !== '1m' && value.term !== '6m') || typeof value.code !== 'string'
            || typeof value.priceKrw !== 'number' || typeof value.termsVersion !== 'string' || typeof value.at !== 'number') return null;
        if (now - value.at > PENDING_PAY_MAX_AGE_MS || value.at > now + 60_000) return null;
        return value as CherryPendingPay;
    } catch {
        return null;
    }
}

export const ALL_CHERRY_CONSENTS = CHERRY_CONSENTS.map(item => item.id);
