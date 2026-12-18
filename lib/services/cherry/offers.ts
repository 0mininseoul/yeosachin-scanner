import {
    CHERRY_PLAN_CODES, planPricing, type CherryPlanCode, type CherryPlanOffers, type CherryPlanOption, type CherryPlanTerm,
} from './plan-pricing';
import { readNicepayConfig } from './nicepay';
import { CHERRY_LIST_PRICE_KRW, nicepayTermsSchema, type NicepayTerms } from './contracts';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { cherryRpc } from './rpc';

export {
    CHERRY_PLAN_CODES, planPricing, planTermMonths, type CherryPlanCode, type CherryPlanOffers, type CherryPlanOption,
    type CherryPlanTerm,
} from './plan-pricing';

// Issued mandates keep their tariff even if sales are later turned off or the promotion changes.
export async function kakaoPayTerms(userId: string, offerPrice: number): Promise<NicepayTerms | null> {
    if (process.env.CHERRY_NICEPAY_SALES !== 'true' || !readNicepayConfig()) return null;
    const base = CHERRY_LIST_PRICE_KRW;
    const terms = nicepayTermsSchema.safeParse({
        baseKrw: base, firstKrw: Number(process.env.CHERRY_NICEPAY_FIRST_KRW ?? offerPrice),
        included: Number(process.env.CHERRY_NICEPAY_INCLUDED ?? 0),
        unitKrw: Number(process.env.CHERRY_NICEPAY_UNIT_KRW ?? 0),
        capKrw: Number(process.env.CHERRY_NICEPAY_CAP_KRW ?? base),
    });
    if (!terms.success) return null;
    const quote = terms.data;
    if (quote.firstKrw > base || quote.capKrw < base || quote.capKrw > 2147483647
        || quote.unitKrw > 2147483647 || quote.included > 2147483647
        || (quote.unitKrw > 0) !== (quote.capKrw > base)) return null;
    if (quote.firstKrw < base) {
        const { data, error } = await supabaseAdmin.from('cherry_payments').select('id')
            .eq('user_id', userId).eq('granted', true).gt('amount_krw', 0).limit(1);
        if (error) return null;
        if (data?.length) quote.firstKrw = base;
    }
    return quote;
}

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
    if (userId && ['regular_monthly', 'earlybird_monthly'].includes(options['1m'].code)) {
        const terms = await kakaoPayTerms(userId, options['1m'].priceKrw);
        if (terms) options['1m'].kakaoPay = terms;
    }
    return { audience: rows?.[0]?.audience === 'reservation' ? 'reservation' : 'earlybird', options: { '1m': options['1m'], '6m': options['6m'] } };
}
