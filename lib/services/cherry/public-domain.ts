import { NextResponse, type NextRequest } from 'next/server';
import { CANONICAL_APP_ORIGIN } from '@/lib/constants/app-url';

import { CHERRY_LANDING_PATH, CHERRY_PUBLIC_HOST, CHERRY_PUBLIC_URL, CHERRY_REVIEW_CHECKOUT_PATH, CHERRY_REVIEW_CHECKOUT_URL } from '@/lib/constants/cherry-public-url';
export const CHERRY_LEGACY_URL = `${CANONICAL_APP_ORIGIN}/cherry`;

export function isCherryDomainLive(): boolean {
    return process.env.CHERRY_DOMAIN_LIVE === '1';
}

// Next may use its internal listener in nextUrl during proxy routing.
export function cherryRequestHostname(request: NextRequest): string {
    return request.headers.get('host')?.split(':')[0]?.toLowerCase() || request.nextUrl.hostname;
}

const PUBLIC_ASSET = /^\/cherry\/(?:(?:assets|3d)\/(?:[\w.-]+\/)*[\w.-]+|landing\.(?:css|js)|intro\.js|analytics\.js|campaign\.mjs|reservation-source\.mjs|attribution\.mjs|entry-source\.mjs|logo\.png)$/;
const MAIN_PAGE = /^\/(?:privacy|cherry\/(?:start|home|login|refund|terms|privacy|reports\/[^/]+))$/;
const RESERVATIONS = '/api/cherry/reservations';
const TARGET_REPORTS = '/api/cherry/target-reports';
export const CHERRY_REPORT_PUBLIC_PATH = '/report';
export const CHERRY_REPORT_PAGE_PATH = '/cherry/report';

export function cherryDomainResponse(request: NextRequest): NextResponse | undefined {
    const { pathname, search } = request.nextUrl;
    const hostname = cherryRequestHostname(request);
    const reads = request.method === 'GET' || request.method === 'HEAD';
    const decoded = pathname.replace(/%[\da-f]{2}/gi, (escape) => String.fromCharCode(parseInt(escape.slice(1), 16)));
    if (decoded === CHERRY_LANDING_PATH || decoded.startsWith(`${CHERRY_LANDING_PATH}/`)) {
        return new NextResponse(null, { status: 404 });
    }
    const live = isCherryDomainLive();
    if (hostname === new URL(CANONICAL_APP_ORIGIN).hostname && reads && pathname === '/cherry' && live) {
        return NextResponse.redirect(CHERRY_PUBLIC_URL + search, {
            status: 308,
            headers: { 'Cache-Control': 'no-store' },
        });
    }
    const checkout = decoded === CHERRY_REVIEW_CHECKOUT_PATH;
    const checkoutReturn = decoded === `${CHERRY_REVIEW_CHECKOUT_PATH}/return`;
    if (checkout || checkoutReturn) {
        if (pathname !== decoded) return new NextResponse(null, { status: 404 });
        const local = process.env.NODE_ENV === 'development' && (hostname === 'localhost' || hostname === '127.0.0.1');
        if (hostname !== CHERRY_PUBLIC_HOST && !local) {
            return reads && checkout
                ? NextResponse.redirect(CHERRY_REVIEW_CHECKOUT_URL, 307)
                : new NextResponse(null, { status: 404 });
        }
        if (reads || (checkout && request.method === 'POST')) {
            return NextResponse.next({ headers: { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow' } });
        }
    }
    if (hostname !== CHERRY_PUBLIC_HOST) return;
    if (reads && /^\/_next\/static\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:js|css|woff2?|svg|png|ico|webp|jpg)$/.test(pathname)) return NextResponse.next();
    if (reads && (pathname === '/' || pathname === '/ex' || pathname === '/cherry')) {
        if (pathname === '/cherry') return NextResponse.redirect(CHERRY_PUBLIC_URL + search, 308);
        return NextResponse.next();
    }
    if (pathname === RESERVATIONS && (reads || request.method === 'POST')) return NextResponse.next();
    // The report screen for the monitored account: no sign-in, served at the short public address.
    if (reads && pathname === CHERRY_REPORT_PUBLIC_PATH) {
        return NextResponse.rewrite(new URL(CHERRY_REPORT_PAGE_PATH, request.url), { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (pathname === TARGET_REPORTS && request.method === 'POST') return NextResponse.next();
    if (reads && PUBLIC_ASSET.test(pathname)) return NextResponse.next();
    if ((reads && pathname === '/_vercel/insights/script.js')
        || (request.method === 'POST' && /^\/_vercel\/insights\/(?:view|event)$/.test(pathname))) return NextResponse.next();
    if (reads && pathname === '/favicon.ico') return NextResponse.redirect(new URL('/cherry/logo.png', CHERRY_PUBLIC_URL), 308);
    if (reads && MAIN_PAGE.test(pathname)) {
        return NextResponse.redirect(CANONICAL_APP_ORIGIN + pathname + search, 308);
    }
    if (reads && pathname === '/robots.txt') {
        return new NextResponse(live
            ? `User-agent: *\nAllow: /$\nAllow: /?\nAllow: /ex$\nAllow: /ex?\nAllow: /cherry/\nAllow: /sitemap.xml$\nDisallow: /\nSitemap: ${CHERRY_PUBLIC_URL}sitemap.xml\n`
            : 'User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (reads && pathname === '/sitemap.xml' && live) {
        return new NextResponse(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${CHERRY_PUBLIC_URL}</loc></url><url><loc>${CHERRY_PUBLIC_URL}ex</loc></url></urlset>`, {
            headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        });
    }
    return new NextResponse(null, { status: 404 });
}
