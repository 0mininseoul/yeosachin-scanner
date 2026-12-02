import { ensureCustomerKey } from './billing';
import { CHERRY_TERMS_VERSION, type CherryCheckoutOutcome } from './contracts';
import { resolveCherryPlanOffers } from './offers';
import type { CherryPlanCode } from './plan-pricing';
import { cherryRpc } from './rpc';
import { loadCherrySettings } from './store';
import { readTossConfig } from './toss';

export interface CherryOffer { code: string; name: string; priceKrw: number; lockMonths: number | null }

/** @deprecated The start page moves to resolveCherryPlanOffers (offers.ts); kept until it does. */
export async function resolveCherryOffer(userId: string): Promise<CherryOffer | null> {
    const rows = await cherryRpc<{ code: string; name: string; price_krw: number; lock_months: number | null }[]>('cherry_resolve_offer', { p_user: userId });
    const row = rows[0];
    return row ? { code: row.code, name: row.name, priceKrw: row.price_krw, lockMonths: row.lock_months } : null;
}

export async function cherrySalesOpenFor(userId: string | null): Promise<boolean> {
    const settings = await loadCherrySettings();
    return settings.sales_enabled || (userId !== null && settings.tester_user_ids.includes(userId));
}

interface CheckoutRow {
    outcome: CherryCheckoutOutcome; orderRef?: string; amountKrw?: number; provider?: 'groble' | 'toss'; grobleAddress?: string | null;
}
export type CherryCheckout =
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
    userId: string, plan: { targetCheckId: string; offerCode?: CherryPlanCode; expectedAmountKrw: number },
    attribution: { variant?: string; source?: string } = {},
): Promise<CherryCheckout> {
    const offerCode = plan.offerCode ?? (await resolveCherryPlanOffers(userId))?.options['1m'].code;
    if (!offerCode) return { outcome: 'offer_unavailable' };
    return toCheckout(await cherryRpc<CheckoutRow>('cherry_begin_plan_checkout', {
        p_user: userId, p_target_check: plan.targetCheckId, p_terms_version: CHERRY_TERMS_VERSION,
        p_offer_code: offerCode, p_expected_amount: plan.expectedAmountKrw,
        p_variant: attribution.variant ?? null, p_source: attribution.source ?? null,
    }), userId);
}

export async function beginCherryRenewal(userId: string, expectedAmountKrw: number): Promise<CherryCheckout> {
    return toCheckout(await cherryRpc<CheckoutRow>('cherry_begin_renewal', { p_user: userId, p_expected_amount: expectedAmountKrw }), userId);
}
