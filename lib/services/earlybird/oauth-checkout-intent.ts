import 'server-only';

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { anonymousRateLimitSecret, hashAnonymousPreflightClaim, readAnonymousPreflightClaim } from '@/lib/services/analysis/anonymous-preflight-claim';
import { earlybirdCheckoutRequestSchema } from './contracts';

export const OAUTH_CHECKOUT_COOKIE = 'earlybird_oauth_checkout';
export const OAUTH_CHECKOUT_TTL_SECONDS = 15 * 60;

const signedIntentSchema = earlybirdCheckoutRequestSchema.extend({
    attemptId: z.string().uuid(),
    claimHash: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAt: z.number().int(),
});

function signature(payload: string) {
    return createHmac('sha256', anonymousRateLimitSecret())
        .update('earlybird-oauth-checkout:v1:')
        .update(payload)
        .digest();
}

export function issueOAuthCheckoutIntent(body: unknown) {
    const parsed = earlybirdCheckoutRequestSchema.safeParse(body);
    if (!parsed.success || !parsed.data.disclosureVersion) return null;
    const claim = body && typeof body === 'object' ? Reflect.get(body, 'claim') : null;
    if (typeof claim !== 'string' || !readAnonymousPreflightClaim(claim)) return null;

    const attemptId = randomUUID();
    const payload = Buffer.from(JSON.stringify({
        ...parsed.data, attemptId, claimHash: hashAnonymousPreflightClaim(claim),
        expiresAt: Date.now() + OAUTH_CHECKOUT_TTL_SECONDS * 1000,
    })).toString('base64url');
    return { attemptId, cookie: `${payload}.${signature(payload).toString('base64url')}` };
}

export function verifiedOAuthCheckoutIntent(token: string | null, destination: URL) {
    if (!token || token.length > 1024 || destination.pathname !== '/analyze') return null;
    const [payload, proof, extra] = token.split('.');
    if (!payload || !proof || extra !== undefined) return null;
    try {
        const provided = Buffer.from(proof, 'base64url');
        const expected = signature(payload);
        if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
        const parsed = signedIntentSchema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
        if (!parsed.success || parsed.data.expiresAt <= Date.now()) return null;
        const query = destination.searchParams;
        if (['preflight', 'claim', 'plan', 'checkoutAttempt'].some(key => query.getAll(key).length !== 1)) return null;
        const claim = query.get('claim');
        if (!claim || hashAnonymousPreflightClaim(claim) !== parsed.data.claimHash
            || query.get('preflight') !== parsed.data.preflightId
            || query.get('plan') !== parsed.data.planId
            || query.get('checkoutAttempt') !== parsed.data.attemptId) return null;
        return parsed.data;
    } catch {
        return null;
    }
}
