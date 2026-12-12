import { supabaseAdmin } from '@/lib/supabase/admin';
import { decryptBillingKey, encryptBillingKey } from './billing';
import {
    chargeNicepay, expireNicepay, issueNicepay, lookupNicepay, nicepayAuthentication, readNicepayConfig,
    type NicepayOrder, type NicepayResult,
} from './nicepay';
import { assertNoDatabaseError, cherryRpc } from './rpc';

type Mandate = { first_order: string; ciphertext: string };
const aad = (merchant: string, order: string) => `nicepay:${merchant}:${order}`;

async function settle(order: NicepayOrder, result: NicepayResult) {
    if (result.state === 'failed') {
        await cherryRpc('cherry_fail_payment', { p_payment: order.id, p_code: 'NICEPAY_FAILED' });
        return 'failed';
    }
    if (result.state !== 'paid') return 'checking';
    const { disposition } = await cherryRpc<{ disposition: string }>('cherry_record_payment', {
        p_event_id: 'nicepay:' + result.tid, p_provider: 'nicepay', p_order_ref: order.order_ref,
        p_provider_payment_id: result.tid, p_amount_krw: order.amount_krw, p_product_id: null, p_paid_at: result.paidAt,
    });
    return ['activated', 'renewed'].includes(disposition) ? 'done' : 'checking';
}

/** The browser may POST without a session. Only a verified issue matching this exact pending registration can claim it. */
export async function completeNicepay(form: URLSearchParams) {
    const config = readNicepayConfig();
    if (!config) return 'failed';
    const auth = nicepayAuthentication(form, config);
    if (!auth) return 'failed';
    const { data, error } = await supabaseAdmin.from('cherry_nicepay_agreements')
        .select('first_order,mall_user,expired_at,cherry_payments!inner(status)')
        .eq('merchant', config.merchant).eq('registration', auth.registration)
        .gt('accepted_at', new Date(Date.now() - 30 * 60_000).toISOString()).maybeSingle();
    assertNoDatabaseError('nicepay_registration', error);
    if (!data || data.expired_at) return 'failed';
    const { status } = data.cherry_payments as unknown as { status: string };
    if (status !== 'ready') return status === 'paid' ? 'done' : status === 'processing' ? 'checking' : 'failed';
    const bid = await issueNicepay(config, auth, data.mall_user);
    const order = await cherryRpc<NicepayOrder | null>('cherry_accept_nicepay', {
        p_registration: auth.registration, p_merchant: config.merchant,
        p_ciphertext: encryptBillingKey(bid, aad(config.merchant, data.first_order)),
    });
    if (!order) return 'checking';
    return settle(order, await chargeNicepay(config, bid, order));
}

export async function processNicepay(deadline: number) {
    const config = readNicepayConfig();
    if (!config) return 0;
    const params = { p_merchant: config.merchant };
    const decrypt = (a: Mandate) => decryptBillingKey(a.ciphertext, aad(config.merchant, a.first_order));
    const room = () => Date.now() + 20_000 < deadline;
    let processed = 0;
    // Claim only one at a time. A timeout leaves a processing row that can only be settled by lookup.
    for (let i = 0; i < 5 && room(); i++) {
        const [order] = await cherryRpc<(NicepayOrder & Mandate)[]>('cherry_claim_nicepay', { ...params, p_limit: 1 });
        if (!order) break;
        await settle(order, await chargeNicepay(config, decrypt(order), order));
        processed++;
    }
    return processed;
}

export async function reconcileNicepay(deadline: number) {
    const config = readNicepayConfig();
    if (!config) return 0;
    const { data, error } = await supabaseAdmin.from('cherry_payments')
        .select('id,order_ref,amount_krw,updated_at').eq('provider', 'nicepay').eq('status', 'processing')
        .eq('nicepay_merchant', config.merchant).order('nicepay_lookup_at', { nullsFirst: true })
        .lt('updated_at', new Date(Date.now() - 120_000).toISOString()).order('updated_at').limit(10);
    assertNoDatabaseError('nicepay_processing', error);
    let resolved = 0;
    for (const order of data ?? []) {
        if (Date.now() + 20_000 >= deadline) break;
        // Rotate unresolved orders rather than letting ten old disputes starve the queue.
        const { error: lookupError } = await supabaseAdmin.from('cherry_payments')
            .update({ nicepay_lookup_at: new Date().toISOString() }).eq('id', order.id).eq('status', 'processing');
        assertNoDatabaseError('nicepay_lookup', lookupError);
        const result = await lookupNicepay(config, order, new Date(order.updated_at));
        // Missing, unsigned or disputed answers require investigation, never resubmit the charge.
        if (result.state === 'unknown') continue;
        await settle(order, result);
        resolved++;
    }
    return resolved;
}

export async function expireNicepayKeys(deadline: number) {
    const config = readNicepayConfig();
    if (!config) return 0;
    const rows = await cherryRpc<Mandate[]>('cherry_nicepay_expirations', { p_merchant: config.merchant });
    let expired = 0;
    for (const row of rows) {
        if (Date.now() + 20_000 >= deadline) break;
        const bid = decryptBillingKey(row.ciphertext, aad(config.merchant, row.first_order));
        if (!await expireNicepay(config, bid)) continue;
        const { error } = await supabaseAdmin.from('cherry_nicepay_agreements')
            .update({ ciphertext: null, expired_at: new Date().toISOString() }).eq('first_order', row.first_order);
        assertNoDatabaseError('nicepay_expire', error);
        expired++;
    }
    return expired;
}
