import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { type NicepayConfig, chargeNicepay, expireNicepay, issueNicepay, lookupNicepay, nicepayAuthentication, readNicepayConfig } from '@/lib/services/cherry/nicepay';

type Send = (shop: NicepayConfig, path: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>;
const config = { clientId: 'testshop', secret: 'test-key', mode: 'sandbox' as const, merchant: 'shop' };
const sha = (input: string) => createHash('sha256').update(input + config.secret).digest('hex');
const registration = 'reg_' + 'a'.repeat(32);
const auth = { tid: 'testTransaction', registration };
const ediDate = '2026-12-10T02:40:11.000+09:00';
const order = { id: 'mock', order_ref: 'chr_' + 'b'.repeat(32), amount_krw: 7130 };
const receipt = {
    status: 'paid', resultCode: '0000', amount: 7130, orderId: order.order_ref, tid: 'payment', ediDate, paidAt: ediDate,
    signature: sha('payment7130' + ediDate),
};

describe('NICEPAY server approval (simulated responses)', () => {
    it('keeps payments off unless explicitly configured for the right environment', () => {
        const env = {
            NODE_ENV: 'test' as const, CHERRY_NICEPAY_CLIENT_ID: 'R2_mock', CHERRY_NICEPAY_SECRET_KEY: 'test',
            CHERRY_BILLING_KEY_SECRET: Buffer.alloc(32).toString('base64'),
        };
        expect(readNicepayConfig(env)).toBeNull();
        expect(readNicepayConfig({ ...env, CHERRY_NICEPAY_MODE: 'live' })).toBeNull();
        expect(readNicepayConfig({ ...env, CHERRY_NICEPAY_MODE: 'live', K_SERVICE: 'worker', CHERRY_WORKER_ENABLED: 'true' })).toBeTruthy();
        expect(readNicepayConfig({ ...env, CHERRY_NICEPAY_MODE: 'sandbox', VERCEL_ENV: 'production' })).toBeNull();
    });
    it('requires zero-value signed billing authentication with unique fields', () => {
        const fields = new URLSearchParams({ authResultCode: '0000', clientId: config.clientId, authToken: 'demo',
            orderId: registration, tid: auth.tid, amount: '0', isBill: 'Y', signature: sha('demotestshop0') });
        expect(nicepayAuthentication(fields, config)).toEqual(auth);
        for (const [key, value] of Object.entries({ isBill: 'N', amount: '1', clientId: 'other', signature: '0'.repeat(64) })) {
            const bad = new URLSearchParams(fields);
            bad.set(key, value);
            expect(nicepayAuthentication(bad, config)).toBeNull();
        }
        fields.append('orderId', registration);
        expect(nicepayAuthentication(fields, config)).toBeNull();
    });
    it('binds the issue response to the registration, transaction and pseudonymous buyer', async () => {
        const issued = { resultCode: '0000', status: 'issued', tid: auth.tid, orderId: registration, bid: 'demo',
            mallUserId: 'testbuyer', ediDate, signature: sha(auth.tid + 'demo' + ediDate) };
        const send = vi.fn<Send>(async () => issued);
        expect(await issueNicepay(config, auth, 'testbuyer', send)).toBe('demo');
        expect(send.mock.calls[0][1]).toBe('subscribe/testTransaction/issue');
        const recover = vi.fn<Send>().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(issued);
        expect(await issueNicepay(config, auth, 'testbuyer', recover)).toBe('demo');
        expect(recover.mock.calls[1]).toEqual([config, 'subscribe/testTransaction/issue']);
        const body = send.mock.calls[0][2]!;
        expect(body).toMatchObject({ amount: 0, signData: sha(auth.tid + '0' + body.ediDate) });
        await expect(issueNicepay(config, auth, 'different', send)).rejects.toThrow('NICEPAY_ISSUE');
        await expect(issueNicepay(config, { ...auth, registration: 'other' }, 'testbuyer', send)).rejects.toThrow('NICEPAY_ISSUE');
    });
    it('checks the charge amount, order and signed receipt, never resending an unknown payment', async () => {
        const send = vi.fn<Send>(async () => receipt);
        expect(await chargeNicepay(config, 'demo', order, send)).toMatchObject({ state: 'paid', tid: 'payment' });
        const body = send.mock.calls[0][2]!;
        expect(body).toMatchObject({ orderId: order.order_ref, amount: 7130, signData: sha(order.order_ref + 'demo' + body.ediDate) });
        for (const change of [{ signature: '0'.repeat(64) }, { amount: 25 }, { orderId: 'other' }, { status: 'ready' }]) {
            expect(await chargeNicepay(config, 'demo', order, async () => ({ ...receipt, ...change }))).toEqual({ state: 'unknown' });
        }
        const timeout = vi.fn(async () => { throw new Error('timeout'); });
        await expect(chargeNicepay(config, 'demo', order, timeout)).rejects.toThrow('timeout');
        expect(timeout).toHaveBeenCalledOnce();
        expect(await lookupNicepay(config, order, new Date('2026-12-09T16:00:00Z'), send)).toMatchObject({ state: 'paid' });
        expect(send.mock.calls[1][1]).toBe('payments/find/' + order.order_ref + '?orderDate=20261210');
    });
    it('checks the provider returned the expired key and the exact expiry order', async () => {
        expect(await expireNicepay(config, 'demo', async (_, path, body) => {
            expect(path).toBe('subscribe/demo/expire');
            return { resultCode: '0000', bid: 'demo', orderId: body?.orderId };
        })).toBe(true);
        expect(await expireNicepay(config, 'demo', async () => ({ resultCode: '0000', bid: 'other' }))).toBe(false);
    });
});
