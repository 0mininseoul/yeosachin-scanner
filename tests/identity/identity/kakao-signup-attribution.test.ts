import { describe, expect, it } from 'vitest';
import { classifyKakaoSignupAttribution, normalizeKakaoReferrerOrigin, readKakaoSignupAttribution, refineUnresolvedReferrerLabel, validKakaoSignupAttribution } from '../../../lib/services/identity/kakao-signup-attribution';

describe('Kakao signup attribution', () => {
    it('uses only bounded labels for direct, UTM, and referrer sources', () => {
        expect(classifyKakaoSignupAttribution('', '')).toBe('직접 방문');
        expect(classifyKakaoSignupAttribution('?utm_source=instagram&utm_campaign=private', '')).toBe('UTM: 인스타그램');
        expect(classifyKakaoSignupAttribution('', 'https://www.google.com/search?q=person@example.test')).toBe('외부 참조: 구글');
    });
    it('keeps only a public normalized Everytime origin with no path or query', () => {
        expect(normalizeKakaoReferrerOrigin('https://Everytime.kr/board/free?email=person@example.test#private')).toBe('https://everytime.kr/');
        expect(normalizeKakaoReferrerOrigin('http://127.0.0.1/private')).toBeNull();
        expect(normalizeKakaoReferrerOrigin('https://intranet/')).toBeNull();
        expect(normalizeKakaoReferrerOrigin('https://corp.internal/')).toBeNull();
        expect(normalizeKakaoReferrerOrigin('https://portal.corp/')).toBeNull();
        expect(normalizeKakaoReferrerOrigin('https://user:pass@evil.test/path')).toBeNull();
        expect(readKakaoSignupAttribution('UTM: 카카오|https://everytime.kr/')).toEqual({ label: 'UTM: 카카오', origin: 'https://everytime.kr/' });
    });
    it('rejects arbitrary cookie values and does not preserve query/referrer data', () => {
        expect(validKakaoSignupAttribution('UTM: 카카오')).toBe('UTM: 카카오');
        expect(validKakaoSignupAttribution('https://evil.test/?token=secret')).toBeNull();
        expect(classifyKakaoSignupAttribution('?utm_source=person@example.test', 'not a url')).toBe('직접 방문');
    });
});


it('identifies Naver by tagged source and real referral hosts', () => {
    expect(classifyKakaoSignupAttribution('?utm_source=NAVER', 'https://example.test')).toBe('UTM: 네이버');
    expect(classifyKakaoSignupAttribution('', 'https://m.search.naver.com/search.naver')).toBe('외부 참조: 네이버');
    expect(classifyKakaoSignupAttribution('', 'https://naver.me/link')).toBe('외부 참조: 네이버');
    expect(classifyKakaoSignupAttribution('', 'https://naver.com.example.test')).toBe('외부 참조: 기타');
    expect(readKakaoSignupAttribution('외부 참조: 기타|https://blog.naver.com/').label).toBe('외부 참조: 네이버');
});

it("names Threads, X, Everytime and Cherry referrers and treats the service's other hosts as direct", () => {
    for (const referrer of ['https://www.threads.net/@someone', 'https://l.threads.com/?u=https%3A%2F%2Fyeosachin.com', 'https://threads.com/']) {
        expect(classifyKakaoSignupAttribution('', referrer)).toBe('외부 참조: 쓰레드');
    }
    for (const referrer of ['https://t.co/abc', 'https://x.com/home', 'https://mobile.twitter.com/', 'https://twitter.com/']) {
        expect(classifyKakaoSignupAttribution('', referrer)).toBe('외부 참조: X');
    }
    for (const referrer of ['https://everytime.kr/', 'https://m.everytime.kr/board']) {
        expect(classifyKakaoSignupAttribution('', referrer)).toBe('외부 참조: 에브리타임');
    }
    // The Cherry landing sets no cookie of its own; its hand-off is the only trace of it.
    expect(classifyKakaoSignupAttribution('', 'https://cherry.yeosachin.com/ex')).toBe('내부 참조: 체리');
    for (const referrer of ['https://yeosachin.com/analyze', 'https://www.yeosachin.com/', 'https://dev.yeosachin.com/', 'https://yeosachin.vercel.app/']) {
        expect(classifyKakaoSignupAttribution('', referrer)).toBe('직접 방문');
    }
    // Lookalike hosts stay unresolved.
    for (const referrer of ['https://notthreads.net/', 'https://t.co.example.test/', 'https://xx.com/', 'https://everytime.kr.example.test/', 'https://evilyeosachin.com/', 'https://yeosachin.com.example.test/']) {
        expect(classifyKakaoSignupAttribution('', referrer)).toBe('외부 참조: 기타');
    }
    // A tagged link still wins over the referrer.
    expect(classifyKakaoSignupAttribution('?utm_source=threads', 'https://cherry.yeosachin.com/')).toBe('UTM: 쓰레드');
    for (const label of ['외부 참조: 쓰레드', '외부 참조: X', '외부 참조: 에브리타임', '내부 참조: 체리']) {
        expect(validKakaoSignupAttribution(label)).toBe(label);
    }
});

it('names an unresolved label from its stored origin, for cookies and records saved before a host rule', () => {
    expect(readKakaoSignupAttribution('외부 참조: 기타|https://l.threads.com/')).toEqual({ label: '외부 참조: 쓰레드', origin: 'https://l.threads.com/' });
    expect(readKakaoSignupAttribution('외부 참조: 기타|https://cherry.yeosachin.com/')).toEqual({ label: '내부 참조: 체리', origin: 'https://cherry.yeosachin.com/' });
    expect(readKakaoSignupAttribution('외부 참조: 기타|https://band.us/')).toEqual({ label: '외부 참조: 기타', origin: 'https://band.us/' });
    expect(refineUnresolvedReferrerLabel('외부 참조: 기타', 'https://t.co/')).toBe('외부 참조: X');
    expect(refineUnresolvedReferrerLabel('외부 참조: 기타', 'https://everytime.kr/')).toBe('외부 참조: 에브리타임');
    expect(refineUnresolvedReferrerLabel('외부 참조: 기타', 'https://yeosachin.com/')).toBe('직접 방문');
    expect(refineUnresolvedReferrerLabel('외부 참조: 기타', null)).toBe('외부 참조: 기타');
    expect(refineUnresolvedReferrerLabel('외부 참조: 기타', 'http://127.0.0.1/')).toBe('외부 참조: 기타');
    // Only the unresolved label is refined; any other label keeps what it says.
    expect(refineUnresolvedReferrerLabel('외부 참조: 구글', 'https://l.threads.com/')).toBe('외부 참조: 구글');
    expect(refineUnresolvedReferrerLabel(null, 'https://l.threads.com/')).toBeNull();
});

it('names known utm_source values and shows any other utm_source as-is', () => {
    expect(classifyKakaoSignupAttribution('?utm_source=ig', '')).toBe('UTM: 인스타그램');
    expect(classifyKakaoSignupAttribution('?utm_source=KakaoTalk', '')).toBe('UTM: 카카오톡');
    expect(classifyKakaoSignupAttribution('?utm_source=twitter', '')).toBe('UTM: X');
    expect(classifyKakaoSignupAttribution('?utm_source=x', '')).toBe('UTM: X');
    expect(classifyKakaoSignupAttribution('?utm_source=threads', '')).toBe('UTM: 쓰레드');
    expect(classifyKakaoSignupAttribution('?utm_source=Everytime_2&utm_medium=post', '')).toBe('UTM: everytime_2');
    expect(classifyKakaoSignupAttribution('?utm_source=에브리타임', '')).toBe('UTM: 에브리타임');
    expect(classifyKakaoSignupAttribution('?utm_source=constructor', '')).toBe('UTM: constructor');
    expect(validKakaoSignupAttribution('UTM: everytime_2')).toBe('UTM: everytime_2');
    expect(readKakaoSignupAttribution('UTM: 에브리타임|https://everytime.kr/').label).toBe('UTM: 에브리타임');
    expect(validKakaoSignupAttribution('UTM: Everytime')).toBeNull();
    expect(validKakaoSignupAttribution(`UTM: ${'a'.repeat(41)}`)).toBeNull();
});
