import { NextResponse } from 'next/server';
import { CHERRY_PUBLIC_URL } from '@/lib/constants/cherry-public-url';
import { cherryUser } from '@/lib/services/cherry/session';

const LANDING_ORIGIN = new URL(CHERRY_PUBLIC_URL).origin;
// Supabase keeps the session in sb-<project>-auth-token cookies (split into .0, .1 when large).
const AUTH_COOKIE = /(?:^|;\s*)sb-[a-z0-9]+-auth-token(?:\.\d+)?=/;

/**
 * Whether this browser is signed in, for the landing on the Cherry host: that host cannot read the main host's
 * session cookie, but the two are the same site, so a credentialed request from it carries the cookie here.
 * Visitors without a session cookie, most of the ad traffic, never reach the auth server.
 */
export async function GET(request: Request) {
    const signedIn = AUTH_COOKIE.test(request.headers.get('cookie') ?? '')
        ? await cherryUser().then(user => user !== null, () => false)
        : false;
    const origin = request.headers.get('origin');
    return NextResponse.json({ signedIn }, {
        headers: {
            'Cache-Control': 'private, no-store', Vary: 'Origin, Cookie',
            ...(origin === LANDING_ORIGIN && { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' }),
        },
    });
}
