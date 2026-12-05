import { NextResponse } from 'next/server';
import { isJsonRequest, isSameOriginMutation } from '@/lib/services/earlybird/contracts';
import { issueOAuthCheckoutIntent, OAUTH_CHECKOUT_COOKIE, OAUTH_CHECKOUT_TTL_SECONDS } from '@/lib/services/earlybird/oauth-checkout-intent';
import { devUiRequestBoundary } from '@/lib/services/dev-ui/deployment';

const headers = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
    if (devUiRequestBoundary(request) !== 'production' || !isSameOriginMutation(request) || !isJsonRequest(request)) {
        return NextResponse.json({ error: 'Invalid checkout intent' }, { status: 403, headers });
    }
    try {
        const intent = issueOAuthCheckoutIntent(await request.json().catch(() => null));
        if (!intent) return NextResponse.json({ error: 'Invalid checkout intent' }, { status: 400, headers });
        const response = NextResponse.json({ attemptId: intent.attemptId }, { headers });
        response.cookies.set(OAUTH_CHECKOUT_COOKIE, intent.cookie, {
            path: '/', httpOnly: true, sameSite: 'lax',
            secure: new URL(request.url).protocol === 'https:', maxAge: OAUTH_CHECKOUT_TTL_SECONDS,
        });
        return response;
    } catch {
        return NextResponse.json({ error: 'Checkout intent unavailable' }, { status: 503, headers });
    }
}
