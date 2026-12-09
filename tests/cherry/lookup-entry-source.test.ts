import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    classifyCherryEntry, cherryEntryCookieFor, cherryEntryFromVisit, cherryEntryLabel, cherryEntryTags, cherryEntryTagsText,
    decodeCherryEntry, encodeCherryEntry,
} from '@/public/cherry/entry-source.mjs';
import { cherryStartIsReturn } from '@/components/cherry/start-flow-state';

const AD = '?v=crush&utm_source=meta&utm_medium=paid_social&utm_campaign=cherry_ab_1124&utm_content=c1_crush_v2';
const cookieValue = (line: string | null) => line?.split(';')[0].split('=').slice(1).join('=');

describe('cherry lookup entry source', () => {
    it('keeps only the tags, the ad arm and the referrer host of a visit', () => {
        expect(cherryEntryFromVisit({ search: AD, referrer: 'https://l.instagram.com/?u=secret&e=abc', arm: 'crush' }))
            .toEqual({
                utmSource: 'meta', utmMedium: 'paid_social', utmCampaign: 'cherry_ab_1124', utmContent: 'c1_crush_v2', arm: 'crush',
                ref: 'l.instagram.com',
            });
        // Our own pages, odd schemes and junk tags say nothing.
        expect(cherryEntryFromVisit({ search: '?utm_source=<script>', referrer: 'https://cherry.yeosachin.com/ex', arm: 'nope' })).toEqual({});
        expect(cherryEntryFromVisit({ search: '', referrer: 'android-app://com.google.android.gm/', arm: null })).toEqual({});
    });

    it('lets a channel tag outrank the ad arm, as the landing does', () => {
        expect(cherryEntryFromVisit({ search: '?v=crush&utm_source=threads', referrer: '', arm: 'crush' })).toEqual({ utmSource: 'threads' });
        expect(classifyCherryEntry({ entry: cherryEntryFromVisit({ search: '?v=bf&utm_source=ig', referrer: '', arm: 'bf' }) }))
            .toEqual({ source: 'instagram', detail: null });
        // Any other utm_source keeps the arm, like the landing's own rule.
        expect(cherryEntryFromVisit({ search: '?v=ex&utm_source=meta', referrer: '', arm: 'ex' })).toEqual({ utmSource: 'meta', arm: 'ex' });
    });

    it('treats a sign-in or payment round trip as no information, so it cannot replace a direct first look', () => {
        for (const referrer of [
            'https://kauth.kakao.com/oauth/authorize', 'https://accounts.kakao.com/login', 'https://abcdefgh.supabase.co/auth/v1/callback',
            'https://groble.im/products/1', 'https://pay.toss.im/x', 'https://payment-gateway.tosspayments.com/x', 'https://accounts.google.com/o',
        ]) {
            const entry = cherryEntryFromVisit({ search: '', referrer, arm: null });
            expect(entry).toEqual({});
            expect(cherryEntryCookieFor('-', entry, 'yeosachin.com')).toBeNull();
        }
        // A KakaoTalk share link and a Google search still count.
        expect(cherryEntryFromVisit({ search: '', referrer: 'https://talk.kakao.com/x', arm: null })).toEqual({ ref: 'talk.kakao.com' });
        expect(cherryEntryFromVisit({ search: '', referrer: 'https://www.google.com/', arm: null })).toEqual({ ref: 'www.google.com' });
    });

    it('does not record the start screen when it is a return to an account card', () => {
        for (const search of ['?check=x&step=plan&v=crush', '?check=x&pay=failed', '?check=x', '?step=private']) {
            expect(cherryStartIsReturn(new URLSearchParams(search))).toBe(true);
        }
        for (const search of ['', '?username=a&v=crush', '?plan=monthly', '?utm_source=threads']) {
            expect(cherryStartIsReturn(new URLSearchParams(search))).toBe(false);
        }
    });

    it('lets the first visit that says something win, and never stores a full address', () => {
        const ad = cherryEntryFromVisit({ search: AD, referrer: '', arm: 'crush' });
        const first = cherryEntryCookieFor(undefined, ad, 'cherry.yeosachin.com');
        expect(first).toContain('; Domain=yeosachin.com; Secure');
        expect(first).toContain('Max-Age=86400');
        expect(decodeCherryEntry(cookieValue(first))).toEqual(ad);
        // A later Google visit does not replace the ad.
        expect(cherryEntryCookieFor(cookieValue(first), { ref: 'www.google.com' }, 'yeosachin.com')).toBeNull();
        // A direct first look is kept, but only until a visit with something to say.
        const direct = cherryEntryCookieFor(undefined, {}, 'localhost');
        expect(cookieValue(direct)).toBe('-');
        expect(direct).not.toContain('Domain=');
        expect(cherryEntryCookieFor('-', {}, 'yeosachin.com')).toBeNull();
        expect(cherryEntryCookieFor('-', { ref: 'search.naver.com' }, 'yeosachin.com')).toContain('cherry_entry=r%3Dsearch.naver.com');
        // An unreadable cookie counts as none.
        expect(decodeCherryEntry('%E0%A4%A')).toBeUndefined();
        expect(decodeCherryEntry(encodeURIComponent('r=https://evil.example/path?x=1'))).toBeUndefined();
        expect(cherryEntryCookieFor('garbage', { ref: 'www.google.com' }, 'yeosachin.com')).not.toBeNull();
        expect(decodeCherryEntry(encodeCherryEntry({ utmSource: 'threads' }))).toEqual({ utmSource: 'threads' });
    });

    it('stores the utm tags, ad arm and referrer host for the console, and reads them back defensively', () => {
        const ad = cherryEntryFromVisit({ search: AD, referrer: 'https://l.instagram.com/x', arm: 'crush' });
        const tags = cherryEntryTags(decodeCherryEntry(encodeCherryEntry(ad)));
        expect(tags).toEqual({
            utm_source: 'meta', utm_medium: 'paid_social', utm_campaign: 'cherry_ab_1124', utm_content: 'c1_crush_v2', v: 'crush',
            ref: 'l.instagram.com',
        });
        expect(cherryEntryTagsText(tags)).toBe(
            'utm_source=meta · utm_medium=paid_social · utm_campaign=cherry_ab_1124 · utm_content=c1_crush_v2 · v=crush · ref=l.instagram.com');
        expect(cherryEntryTags({})).toBeNull();
        expect(cherryEntryTags(undefined)).toBeNull();
        expect(cherryEntryTagsText({ utm_source: 'threads' })).toBe('utm_source=threads');
        expect(cherryEntryTagsText({ utm_source: '<b>', v: 'zz', ref: 'https://x.com/a', other: 'y' })).toBeNull();
        expect(cherryEntryTagsText(null)).toBeNull();
        expect(cherryEntryTagsText(['utm_source'])).toBeNull();
    });

    it.each([
        [{ entry: { utmSource: 'meta', utmContent: 'c1_crush_v2', arm: 'crush' as const } }, 'meta_ad', 'crush:c1_crush_v2'],
        [{ entry: { arm: 'ex' as const }, userAgent: 'Instagram 300.0' }, 'meta_ad', 'ex'],
        [{ entry: { utmMedium: 'paid_social' } }, 'meta_ad', null],
        [{ entry: { utmSource: 'threads', utmContent: 'post1' } }, 'threads', 'post1'],
        [{ entry: { utmSource: 'ig' } }, 'instagram', null],
        [{ entry: { utmSource: 'kakao' } }, 'kakao', null],
        [{ entry: { utmSource: 'newsletter' } }, 'other_referrer', 'utm:newsletter'],
        [{ entry: { utmSource: 'constructor' } }, 'other_referrer', 'utm:constructor'],
        [{ attribution: { source: 'constructor' } }, 'direct', null],
        [{ entry: { ref: 'www.google.co.kr' } }, 'google', null],
        [{ entry: { ref: 'm.search.naver.com' } }, 'naver', null],
        [{ entry: { ref: 'search.daum.net' } }, 'daum', null],
        [{ entry: { ref: 'www.threads.com' } }, 'threads', null],
        [{ entry: { ref: 't.co' } }, 'x', null],
        [{ entry: { ref: 'lm.facebook.com' } }, 'facebook', null],
        [{ entry: { ref: 'www.bing.com' } }, 'other_referrer', 'www.bing.com'],
        [{ userAgent: 'Mozilla/5.0 (iPhone) Instagram 309.0 Barcelona 300.0' }, 'threads', null],
        [{ userAgent: 'Mozilla/5.0 (iPhone) Instagram 309.0.2.18.106' }, 'instagram', null],
        [{ userAgent: 'Mozilla/5.0 (Linux; Android 14) KAKAOTALK/10.4.5' }, 'kakao', null],
        [{ userAgent: 'Mozilla/5.0 [FBAN/FBIOS;FBAV/450.0]' }, 'facebook', null],
        [{ userAgent: 'Mozilla/5.0 NAVER(inapp; search; 2000; 12.5.3)' }, 'naver', null],
        [{ userAgent: 'Mozilla/5.0 (iPhone) GSA/300.0.1' }, 'google', null],
        [{ attribution: { source: 'threads' } }, 'threads', null],
        [{ attribution: { variant: 'ex' } }, 'meta_ad', 'ex'],
        [{ entry: {}, userAgent: 'Mozilla/5.0 (Macintosh) Safari/605.1.15' }, 'direct', null],
        [{}, 'direct', null],
    ])('classifies %j as %s', (input, source, detail) => {
        expect(classifyCherryEntry(input)).toEqual({ source, detail });
    });

    it('labels the console column', () => {
        expect(cherryEntryLabel('meta_ad', 'crush:c1_crush_v2')).toBe('메타 광고 · 짝남 (c1_crush_v2)');
        expect(cherryEntryLabel('meta_ad', 'ex')).toBe('메타 광고 · 전남친');
        expect(cherryEntryLabel('meta_ad', null)).toBe('메타 광고');
        expect(cherryEntryLabel('threads', 'post1')).toBe('스레드 (post1)');
        expect(cherryEntryLabel('other_referrer', 'www.bing.com')).toBe('기타 · www.bing.com');
        expect(cherryEntryLabel('direct', null)).toBe('직접 방문');
        expect(cherryEntryLabel(null, null)).toBe('기록 없음');
        expect(cherryEntryLabel('unknown', 'x')).toBe('기록 없음');
    });
});

const route = vi.hoisted(() => ({
    request: vi.fn(), record: vi.fn(), browser: vi.fn(), kick: vi.fn(), open: vi.fn(), user: vi.fn(),
}));
/** Work the route hands to after(), run only once the answer is out. */
const deferred = vi.hoisted(() => [] as Array<() => unknown>);
async function runDeferred() {
    for (const task of deferred.splice(0)) await task();
}
vi.mock('@/lib/services/cherry/target-checks', () => ({
    requestTargetCheck: route.request, recordTargetCheckEntry: route.record, recordTargetCheckBrowser: route.browser,
}));
vi.mock('@/lib/services/cherry/worker-kick', () => ({ kickCherryWorker: route.kick }));
vi.mock('@/lib/services/cherry/checkout', () => ({ cherrySalesOpenFor: route.open }));
vi.mock('@/lib/services/cherry/ip-hash', () => ({ cherryIpHash: () => 'ip-hash' }));
vi.mock('@/lib/services/cherry/session', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/services/cherry/session')>()),
    cherryUser: route.user,
}));
vi.mock('next/server', async (importOriginal) => ({
    ...(await importOriginal<typeof import('next/server')>()),
    after: (task: () => unknown) => { deferred.push(task); },
}));

async function lookup(headers: Record<string, string> = {}) {
    const { POST } = await import('@/app/api/cherry/target-checks/route');
    return POST(new Request('https://yeosachin.com/api/cherry/target-checks', {
        method: 'POST', headers: { origin: 'https://yeosachin.com', 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ username: 'maru.onair_' }),
    }));
}

describe('POST /api/cherry/target-checks entry source', () => {
    beforeEach(() => {
        for (const mock of Object.values(route)) mock.mockReset();
        deferred.length = 0;
        route.open.mockResolvedValue(true);
        route.user.mockResolvedValue(null);
        route.record.mockResolvedValue(undefined);
        route.browser.mockResolvedValue(undefined);
    });

    it('records where a new lookup came from', async () => {
        route.request.mockResolvedValue({ id: 'check-1', created: true });
        const entry = encodeCherryEntry(cherryEntryFromVisit({ search: AD, referrer: '', arm: 'crush' }));
        const response = await lookup({ cookie: `other=1; cherry_entry=${entry}; cherry_attr=s-threads`, 'user-agent': 'Instagram 309' });
        expect(response.status).toBe(200);
        // The write never holds the answer back.
        expect(route.record).not.toHaveBeenCalled();
        await runDeferred();
        expect(route.record).toHaveBeenCalledWith('check-1', {
            source: 'meta_ad', detail: 'crush:c1_crush_v2',
            tags: { utm_source: 'meta', utm_medium: 'paid_social', utm_campaign: 'cherry_ab_1124', utm_content: 'c1_crush_v2', v: 'crush' },
        });
        expect(route.kick).toHaveBeenCalledWith({ kind: 'target_check', id: 'check-1' });
    });

    it('reads a browser ID only when it is a well-formed random ID', async () => {
        const { readCherryBrowserId } = await import('@/lib/services/cherry/browser-id');
        expect(readCherryBrowserId(' 7F0C2F4E-1B2A-4C3D-8E9F-0A1B2C3D4E5F ')).toBe('7f0c2f4e-1b2a-4c3d-8e9f-0a1b2c3d4e5f');
        for (const value of [undefined, null, '', 'x', '7f0c2f4e-1b2a-1c3d-8e9f-0a1b2c3d4e5f', '7f0c2f4e-1b2a-4c3d-8e9f-0a1b2c3d4e5f,browser_id.is.null']) {
            expect(readCherryBrowserId(value)).toBeNull();
        }
    });

    it('gives a new browser its ID once and records the same ID on each of its lookups', async () => {
        route.request.mockResolvedValue({ id: 'check-1', created: true });
        const first = await lookup();
        const cookie = first.headers.get('set-cookie') ?? '';
        expect(cookie).toMatch(/^cherry_bid=[0-9a-f-]{36}; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
        const id = cookie.split(';')[0].split('=')[1];
        await runDeferred();
        expect(route.browser).toHaveBeenCalledWith('check-1', id);

        route.request.mockResolvedValue({ id: 'check-2', created: true });
        const again = await lookup({ cookie: `cherry_entry=-; cherry_bid=${id.toUpperCase()}` });
        expect(again.headers.get('set-cookie')).toBeNull();
        await runDeferred();
        expect(route.browser).toHaveBeenLastCalledWith('check-2', id);

        // A reused lookup keeps the browser it was first recorded with.
        route.request.mockResolvedValue({ id: 'check-2', created: false });
        route.browser.mockClear();
        await lookup({ cookie: `cherry_bid=${id}` });
        await runDeferred();
        expect(route.browser).not.toHaveBeenCalled();
    });

    it('keeps the first entry of a reused lookup', async () => {
        route.request.mockResolvedValue({ id: 'check-1', created: false });
        expect((await lookup({ cookie: 'cherry_entry=r%3Dwww.google.com' })).status).toBe(200);
        await runDeferred();
        expect(route.record).not.toHaveBeenCalled();
    });

    it('never fails a lookup over an unreadable entry', async () => {
        route.request.mockResolvedValue({ id: 'check-2', created: true });
        const response = await lookup({ cookie: 'cherry_entry=%E0%A4%A; cherry_attr=zzz' });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ id: 'check-2' });
        await runDeferred();
        expect(route.record).toHaveBeenCalledWith('check-2', { source: 'direct', detail: null, tags: null });
    });
});
