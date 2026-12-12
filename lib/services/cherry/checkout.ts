import { ensureCustomerKey } from './billing';
import { CHERRY_TERMS_VERSION, type CherryAcceptedTermsVersion, type CherryCheckoutOutcome } from './contracts';
import type { NicepayTerms } from './contracts';
import { readNicepayConfig } from './nicepay';
import { kakaoPayTerms, resolveCherryPlanOffers } from './offers';
import type { CherryPlanCode } from './plan-pricing';
import { cherryRpc } from './rpc';
import { loadCherrySettings } from './store';
import { readTossConfig } from './toss';

export async function cherrySalesOpenFor(userId: string | null): Promise<boolean> {
    const settings = await loadCherrySettings();
    return settings.sales_enabled || (userId !== null && settings.tester_user_ids.includes(userId));
}

interface CheckoutRow {
    outcome: CherryCheckoutOutcome; orderRef?: string; amountKrw?: number; provider?: 'groble' | 'toss'; grobleAddress?: string | null;
}
export type CherryCheckout =
    | { outcome: 'ready'; provider: 'nicepay'; amountKrw: number; registration: string; mallUserId: string; clientId: string }
    | { outcome: 'ready'; provider: 'groble'; amountKrw: number; redirectUrl: string }
    | { outcome: 'ready'; provider: 'toss'; amountKrw: number; clientKey: string; customerKey: string }
    | { outcome: Exclude<CherryCheckoutOutcome, 'ready'> };

export function cherryGrobleUrl(address: string, orderRef: string): string {
    const url = new URL(`https://groble.im/payment/${encodeURIComponent(address)}`);
    url.searchParams.set('ref', orderRef);
    return url.toString();
}

async function toCheckout(row: CheckoutRow, userId: string): Promise<CherryCheckout> {
    if (row.outcome !== 'ready') return { outcome: row.outcome };
    if (row.provider === 'groble' && row.grobleAddress && row.orderRef) {
        return { outcome: 'ready', provider: 'groble', amountKrw: row.amountKrw ?? 0, redirectUrl: cherryGrobleUrl(row.grobleAddress, row.orderRef) };
    }
    const toss = readTossConfig();
    if (row.provider !== 'toss' || !toss) return { outcome: 'payment_unavailable' };
    return { outcome: 'ready', provider: 'toss', amountKrw: row.amountKrw ?? 0, clientKey: toss.clientKey, customerKey: await ensureCustomerKey(userId) };
}

/** Opens the order for the plan picked on the card; the database decides whether this member may buy it. */
export async function beginCherryCheckout(
    userId: string, plan: { targetCheckId: string; offerCode?: CherryPlanCode; expectedAmountKrw: number; termsVersion?: CherryAcceptedTermsVersion; kakaoPay?: NicepayTerms },
    attribution: { variant?: string; source?: string } = {},
): Promise<CherryCheckout> {
    if (plan.kakaoPay) {
        const config = readNicepayConfig();
        if (!config || (plan.offerCode !== 'regular_monthly' && plan.offerCode !== 'earlybird_monthly') || plan.termsVersion !== CHERRY_TERMS_VERSION) {
            return { outcome: 'payment_unavailable' };
        }
        const quote = await kakaoPayTerms(userId, plan.expectedAmountKrw);
        const accepted = plan.kakaoPay;
        if (!quote || quote.baseKrw !== accepted.baseKrw || quote.firstKrw !== accepted.firstKrw || quote.included !== accepted.included
            || quote.unitKrw !== accepted.unitKrw || quote.capKrw !== accepted.capKrw) return { outcome: 'price_changed' };
        const row = await cherryRpc<Exclude<CherryCheckout, { provider: 'groble' | 'toss' }>>('cherry_begin_nicepay', {
            p_user: userId, p_target_check: plan.targetCheckId, p_terms_version: plan.termsVersion,
            p_expected_amount: plan.expectedAmountKrw, p_variant: attribution.variant ?? null, p_source: attribution.source ?? null,
            p_offer_code: plan.offerCode, p_base: quote.baseKrw,
            p_merchant: config.merchant, p_first: quote.firstKrw, p_unit: quote.unitKrw, p_included: quote.included, p_cap: quote.capKrw,
        });
        return row.outcome === 'ready' ? { ...row, clientId: config.clientId } : row;
    }
    const offerCode = plan.offerCode ?? (await resolveCherryPlanOffers(userId))?.options['1m'].code;
    if (!offerCode) return { outcome: 'offer_unavailable' };
    return toCheckout(await cherryRpc<CheckoutRow>('cherry_begin_plan_checkout', {
        p_user: userId, p_target_check: plan.targetCheckId, p_terms_version: plan.termsVersion ?? CHERRY_TERMS_VERSION,
        p_offer_code: offerCode, p_expected_amount: plan.expectedAmountKrw,
        p_variant: attribution.variant ?? null, p_source: attribution.source ?? null,
    }), userId);
}

export async function beginCherryRenewal(userId: string, expectedAmountKrw: number): Promise<CherryCheckout> {
    return toCheckout(await cherryRpc<CheckoutRow>('cherry_begin_renewal', { p_user: userId, p_expected_amount: expectedAmountKrw }), userId);
}
