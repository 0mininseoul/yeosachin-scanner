import { CHERRY_PUBLIC_HOST } from '@/lib/constants/cherry-public-url';

export const KAKAO_ATTRIBUTION_COOKIE = 'kakao_signup_attribution';
export const SIGNUP_ATTRIBUTION_LABELS = [
    '직접 방문', 'UTM: 카카오', 'UTM: 카카오톡', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버', 'UTM: X', 'UTM: 쓰레드', 'UTM: 기타',
    '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버',
    '외부 참조: 쓰레드', '외부 참조: X', '외부 참조: 에브리타임', '외부 참조: 기타', '내부 참조: 체리',
] as const;
/** The one referrer label that names no source; the console shows its stored origin instead. */
export const UNRESOLVED_REFERRER_LABEL = '외부 참조: 기타';
const LABELS = new Set<string>(SIGNUP_ATTRIBUTION_LABELS);
/** An unrecognised utm_source is shown as-is; the database check uses the same shape. */
const RAW_UTM_SOURCE = /^[0-9a-z가-힣._-]{1,40}$/;
const RAW_UTM_LABEL = /^UTM: [0-9a-z가-힣._-]{1,40}$/;
const UTM_SOURCE_NAMES: Readonly<Record<string, string>> = {
    kakao: '카카오',
    kakaotalk: '카카오톡',
    google: '구글',
    instagram: '인스타그램',
    insta: '인스타그램',
    ig: '인스타그램',
    naver: '네이버',
    x: 'X',
    twitter: 'X',
    threads: '쓰레드',
};

function isNaverHostname(host: string): boolean {
    return /(^|\.)(naver\.com|naver\.me)$/.test(host);
}

function hostMatches(host: string, domain: string): boolean {
    return host === domain || host.endsWith(`.${domain}`);
}

/** The service's own production hosts (every *.yeosachin.com and the legacy Vercel aliases). */
const OWN_HOSTNAMES = new Set(['yeosachin.vercel.app', 'ai-yeosachinscanner.vercel.app']);

function isOwnHostname(host: string): boolean {
    return hostMatches(host, 'yeosachin.com') || OWN_HOSTNAMES.has(host);
}

/** Referrer hosts with their own label; a subdomain counts as its site (l.threads.com, mobile.twitter.com). */
const REFERRER_HOST_LABELS: readonly (readonly [string, string])[] = [
    ['threads.net', '외부 참조: 쓰레드'], ['threads.com', '외부 참조: 쓰레드'],
    ['x.com', '외부 참조: X'], ['twitter.com', '외부 참조: X'], ['t.co', '외부 참조: X'],
    ['everytime.kr', '외부 참조: 에브리타임'],
];

function utmSourceLabel(value: string | null): string | null {
    const source = value?.normalize('NFC').trim().toLowerCase();
    if (!source || !RAW_UTM_SOURCE.test(source)) return null;
    return `UTM: ${Object.hasOwn(UTM_SOURCE_NAMES, source) ? UTM_SOURCE_NAMES[source] : source}`;
}

/** Produces a short label; only utm_source is kept, never the rest of the query or referrer. */
export function classifyKakaoSignupAttribution(search: string, referrer: string): string {
    const utm = utmSourceLabel(new URLSearchParams(search).get('utm_source'));
    if (utm) return utm;
    try {
        const host = new URL(referrer).hostname.toLowerCase();
        if (/(^|\.)kakao\.com$/.test(host)) return '외부 참조: 카카오';
        if (/(^|\.)google\.[a-z.]+$/.test(host)) return '외부 참조: 구글';
        if (/(^|\.)instagram\.com$/.test(host)) return '외부 참조: 인스타그램';
        if (isNaverHostname(host)) return '외부 참조: 네이버';
        const named = REFERRER_HOST_LABELS.find(([domain]) => hostMatches(host, domain));
        if (named) return named[1];
        // The Cherry landing sets no first-touch cookie of its own, so its hand-off to the main
        // site is the only trace that a visitor came through it.
        if (host === CHERRY_PUBLIC_HOST) return '내부 참조: 체리';
        // Any other move between the service's own pages (a new page after the 30-minute cookie
        // ended) is not a new channel.
        if (isOwnHostname(host)) return '직접 방문';
        return host ? UNRESOLVED_REFERRER_LABEL : '직접 방문';
    } catch { return '직접 방문'; }
}

export function isSignupAttributionLabel(value: string): boolean {
    return LABELS.has(value) || RAW_UTM_LABEL.test(value);
}

export function validKakaoSignupAttribution(value: string | undefined): string | null {
    return value && isSignupAttributionLabel(value) ? value : null;
}

/** Only a public HTTP(S) origin survives; paths, query, fragments and credentials never do. */
export function normalizeKakaoReferrerOrigin(value: string): string | null {
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase();
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.port
            || !/^[a-z0-9][a-z0-9.-]{0,251}$/.test(host) || !host.includes('.')
            || /\.(?:localhost|local|internal|test|example|invalid|home|lan|localdomain|corp)$/.test(host)
            || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || /^10\.|^127\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return null;
        return `${url.protocol}//${host}/`;
    } catch { return null; }
}

export function encodeKakaoSignupAttribution(label: string, origin: string | null): string {
    return origin ? `${label}|${origin}` : label;
}

export function readKakaoSignupAttribution(value: string | undefined): { label: string | null; origin: string | null } {
    const [label, origin, extra] = value?.split('|') ?? [];
    if (extra) return { label: null, origin: null };
    const safeOrigin = normalizeKakaoReferrerOrigin(origin ?? '');
    return { label: validKakaoSignupAttribution(refineUnresolvedReferrerLabel(label ?? null, safeOrigin) ?? undefined), origin: safeOrigin };
}

/**
 * Names the source of an '외부 참조: 기타' label from its stored origin when a host rule now
 * covers it: a cookie set before the rule shipped, or a record saved before it.
 * Any other label, or one without a usable origin, is returned unchanged.
 */
export function refineUnresolvedReferrerLabel(label: string | null, origin: string | null | undefined): string | null {
    if (label !== UNRESOLVED_REFERRER_LABEL || !origin) return label;
    const safeOrigin = normalizeKakaoReferrerOrigin(origin);
    return safeOrigin ? classifyKakaoSignupAttribution('', safeOrigin) : label;
}
