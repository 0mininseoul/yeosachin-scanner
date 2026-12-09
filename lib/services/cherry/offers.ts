import {
    CHERRY_PLAN_CODES, planPricing, type CherryPlanCode, type CherryPlanOffers, type CherryPlanOption, type CherryPlanTerm,
} from './plan-pricing';
import { cherryRpc } from './rpc';

export {
    CHERRY_PLAN_CODES, planPricing, planTermMonths, type CherryPlanCode, type CherryPlanOffers, type CherryPlanOption,
    type CherryPlanTerm,
} from './plan-pricing';

interface PlanOfferRow { code: string; price_krw: number; billing_months: number; audience: string }

/** The member's card: one plan per term, reservation prices for a reservation holder. Null when nothing can be sold. */
/** `userId` null: a signed-out visitor, who sees the plans sold to everyone. */
export async function resolveCherryPlanOffers(userId: string | null): Promise<CherryPlanOffers | null> {
    const rows = await cherryRpc<PlanOfferRow[] | null>('cherry_resolve_plan_offers', { p_user: userId });
    const options: Partial<Record<CherryPlanTerm, CherryPlanOption>> = {};
    for (const row of rows ?? []) {
        const term: CherryPlanTerm | null = row.billing_months === 6 ? '6m' : row.billing_months === 1 ? '1m' : null;
        if (!term || !(CHERRY_PLAN_CODES as readonly string[]).includes(row.code)) continue;
        options[term] = { code: row.code as CherryPlanCode, term, priceKrw: row.price_krw, ...planPricing(row.price_krw, term === '6m' ? 6 : 1) };
    }
    if (!options['1m'] || !options['6m']) return null;
    return { audience: rows?.[0]?.audience === 'reservation' ? 'reservation' : 'earlybird', options: { '1m': options['1m'], '6m': options['6m'] } };
}
