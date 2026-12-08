import { normalizeAttributionSource } from './analytics-funnel';

/**
 * Where a Cherry landing visit came from, as one Amplitude `source` value: the link's utm_source
 * first (Meta ads say `meta`), then the referring site, then an in-app browser, else `direct`.
 * Only a channel name leaves the browser, never a referrer URL or the user agent.
 */
const REFERRER_SOURCES: readonly (readonly [string, string])[] = [
    ['threads.net', 'threads'], ['threads.com', 'threads'], ['instagram.com', 'ig'],
    ['facebook.com', 'facebook'], ['fb.com', 'facebook'], ['naver.com', 'naver'], ['daum.net', 'daum'],
    ['kakao.com', 'kakao'], ['x.com', 'x'], ['twitter.com', 'x'], ['t.co', 'x'], ['everytime.kr', 'everytime'],
    ['bing.com', 'bing'], ['chatgpt.com', 'chatgpt'],
];

// In-app browsers often send no referrer; their user agent still names the app.
const IN_APP_SOURCES: readonly (readonly [RegExp, string])[] = [
    [/KAKAOTALK/i, 'kakao'], [/Barcelona/, 'threads'], [/Instagram/, 'ig'], [/FBAN|FBAV/, 'facebook'], [/NAVER\(inapp/, 'naver'],
];

function referrerSource(referrer: string): string | undefined {
    let host: string;
    try {
        const url = new URL(referrer);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
        host = url.hostname.toLowerCase();
    } catch {
        return undefined;
    }
    const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`);
    // Moving between Cherry's own pages is not a new channel.
    if (matches('yeosachin.com')) return undefined;
    if (/(^|\.)google\.[a-z.]+$/.test(host)) return 'google';
    return REFERRER_SOURCES.find(([domain]) => matches(domain))?.[1] ?? 'referral';
}

export function cherryVisitSource(visit: { search: string; referrer: string; userAgent: string }): string {
    const tagged = normalizeAttributionSource(new URLSearchParams(visit.search).get('utm_source'));
    if (tagged) return tagged;
    const referred = visit.referrer ? referrerSource(visit.referrer) : undefined;
    if (referred) return referred;
    return IN_APP_SOURCES.find(([pattern]) => pattern.test(visit.userAgent))?.[1] ?? 'direct';
}
