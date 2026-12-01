import { createHmac } from 'node:crypto';
import { requestClientIp } from '@/lib/services/analysis/anonymous-preflight-claim';

/** A keyed hash of the caller's IP for daily limits; the address itself is never stored. */
export function cherryIpHash(request: Request, env: Record<string, string | undefined> = process.env): string {
    const secret = env.ANONYMOUS_PREFLIGHT_CLAIM_SECRET?.trim() || env.IMAGE_PROXY_SIGNING_SECRET?.trim();
    if (!secret) throw new Error('CHERRY_RATE_LIMIT_SECRET_MISSING');
    return createHmac('sha256', secret).update(`cherry-ip:v1:${requestClientIp(request)}`).digest('hex');
}
