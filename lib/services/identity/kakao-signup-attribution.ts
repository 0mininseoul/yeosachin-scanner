export const KAKAO_ATTRIBUTION_COOKIE = 'kakao_signup_attribution';
export const SIGNUP_ATTRIBUTION_LABELS = ['직접 방문', 'UTM: 카카오', 'UTM: 카카오톡', 'UTM: 구글', 'UTM: 인스타그램', 'UTM: 네이버', 'UTM: X', 'UTM: 쓰레드', 'UTM: 기타', '외부 참조: 카카오', '외부 참조: 구글', '외부 참조: 인스타그램', '외부 참조: 네이버', '외부 참조: 기타'] as const;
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
        return host ? '외부 참조: 기타' : '직접 방문';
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
    const firstTouch = label === '외부 참조: 기타' && safeOrigin && isNaverHostname(new URL(safeOrigin).hostname)
        ? '외부 참조: 네이버' : label;
    return { label: validKakaoSignupAttribution(firstTouch), origin: safeOrigin };
}
