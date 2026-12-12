import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { request } from 'node:https';
import { z } from 'zod';

export interface NicepayConfig {
    clientId: string;
    secret: string;
    mode: 'sandbox' | 'live';
    merchant: string;
}
export interface NicepayOrder { id: string; order_ref: string; amount_krw: number }
type Payload = Record<string, unknown>;

function hash(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function readNicepayConfig(env = process.env): NicepayConfig | null {
    const mode = env.CHERRY_NICEPAY_MODE;
    const clientId = env.CHERRY_NICEPAY_CLIENT_ID?.trim();
    const secret = env.CHERRY_NICEPAY_SECRET_KEY?.trim();
    if (!clientId || !secret || Buffer.from(env.CHERRY_BILLING_KEY_SECRET ?? '', 'base64').length !== 32) return null;
    if (mode !== 'live' && mode !== 'sandbox') return null;
    const production = env.VERCEL_ENV === 'production' || (env.CHERRY_WORKER_ENABLED === 'true' && Boolean(env.K_SERVICE));
    if (mode === 'live' && (!production || !clientId.startsWith('R2_'))) return null;
    if (mode === 'sandbox' && (production || /^R[12]_/.test(clientId))) return null;
    return { clientId, secret, mode, merchant: hash(mode + ':' + clientId) };
}

function signed(signature: unknown, input: string, config: NicepayConfig): boolean {
    return typeof signature === 'string' && /^[\da-f]{64}$/i.test(signature)
        && timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(hash(input + config.secret), 'hex'));
}

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,30}$/);
const authentication = z.object({
    authResultCode: z.literal('0000'), clientId: z.string(), isBill: z.literal('Y'), amount: z.literal('0'),
    authToken: z.string().min(1).max(128), tid: identifier, orderId: z.string().regex(/^reg_[a-f0-9]{32}$/),
    signature: z.string(),
});

export function nicepayAuthentication(form: URLSearchParams, config: NicepayConfig) {
    const result = authentication.safeParse(Object.fromEntries(form));
    if (!result.success || Object.keys(result.data).some(key => form.getAll(key).length !== 1)) return null;
    const a = result.data;
    if (a.clientId !== config.clientId || !signed(a.signature, a.authToken + a.clientId + a.amount, config)) return null;
    return { tid: a.tid, registration: a.orderId };
}

// A BID appears in the API path. Keep it out of Next's fetch cache, request diagnostics and thrown errors.
// No redirects or transport retries, including on timeout.
function send(config: NicepayConfig, path: string, body?: Payload): Promise<Payload> {
    const origin = config.mode === 'live' ? 'https://api.nicepay.co.kr' : 'https://sandbox-api.nicepay.co.kr';
    return new Promise((resolve, reject) => {
        const fail = () => reject(new Error('NICEPAY_UNKNOWN'));
        const req = request(origin + '/v1/' + path, {
            method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(15_000),
            headers: {
                'Content-Type': 'application/json;charset=utf-8',
                Authorization: 'Basic ' + Buffer.from(config.clientId + ':' + config.secret).toString('base64'),
            },
        }, response => {
            let raw = '';
            response.setEncoding('utf8');
            response.on('error', fail);
            response.on('data', part => {
                raw += part;
                if (raw.length > 100_000) response.destroy(new Error('NICEPAY_SIZE'));
            });
            response.on('end', () => {
                if (response.statusCode !== 200) return fail();
                try { resolve(JSON.parse(raw)); } catch { fail(); }
            });
        });
        req.on('error', fail);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}

export async function issueNicepay(config: NicepayConfig, auth: { tid: string; registration: string }, mallUserId: string, call = send) {
    const ediDate = new Date().toISOString();
    const path = `subscribe/${auth.tid}/issue`;
    // The issue-status endpoint is read-only. Do not replay the original request on timeout.
    const reply = await call(config, path, {
        ediDate, amount: 0, signData: hash(auth.tid + '0' + ediDate + config.secret),
    }).catch(() => null);
    const result = !reply || reply.resultCode === 'U156' ? await call(config, path) : reply;
    const bid = identifier.safeParse(result.bid);
    if (!bid.success || result.resultCode !== '0000' || result.status !== 'issued' || result.tid !== auth.tid
        || result.orderId !== auth.registration || result.mallUserId !== mallUserId || typeof result.ediDate !== 'string'
        || !signed(result.signature, auth.tid + bid.data + result.ediDate, config)) throw new Error('NICEPAY_ISSUE');
    return bid.data;
}

export type NicepayResult = { state: 'paid'; tid: string; paidAt: string } | { state: 'failed' | 'unknown' };

function receipt(config: NicepayConfig, order: NicepayOrder, response: Payload): NicepayResult {
    const { tid, amount, orderId, signature, ediDate, status, paidAt, resultCode } = response;
    if (typeof tid !== 'string' || !identifier.safeParse(tid).success || orderId !== order.order_ref
        || amount !== order.amount_krw || typeof ediDate !== 'string'
        || !signed(signature, tid + amount + ediDate, config)) return { state: 'unknown' };
    if (status === 'failed') return { state: 'failed' };
    if (status !== 'paid' || resultCode !== '0000' || typeof paidAt !== 'string'
        || !Number.isFinite(Date.parse(paidAt))) return { state: 'unknown' };
    return { state: 'paid', tid, paidAt };
}

function bidRequest(config: NicepayConfig, bid: string, orderId: string) {
    const ediDate = new Date().toISOString();
    return { orderId, ediDate, signData: hash(orderId + bid + ediDate + config.secret) };
}

export async function chargeNicepay(config: NicepayConfig, bid: string, order: NicepayOrder, call = send) {
    const response = await call(config, `subscribe/${bid}/payments`, {
        ...bidRequest(config, bid, order.order_ref), amount: order.amount_krw,
        goodsName: '체리 월 정기구독', cardQuota: 0, useShopInterest: false,
    });
    return receipt(config, order, response);
}

export async function lookupNicepay(config: NicepayConfig, order: NicepayOrder, date: Date, call = send) {
    const kst = new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '');
    const response = await call(config, `payments/find/${order.order_ref}?orderDate=${kst}`);
    return receipt(config, order, response);
}

export async function expireNicepay(config: NicepayConfig, bid: string, call = send) {
    const orderId = 'end_' + randomUUID().replaceAll('-', '');
    const result = await call(config, `subscribe/${bid}/expire`, bidRequest(config, bid, orderId));
    return result.resultCode === '0000' && result.bid === bid && result.orderId === orderId;
}
