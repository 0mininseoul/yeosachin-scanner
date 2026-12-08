import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const db = vi.hoisted(() => ({ insert: vi.fn(), from: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { from: db.from } }));
vi.mock('@/lib/services/admin/operator-route', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/services/admin/operator-route')>()),
    requireConsoleOperator: async () => ({ ok: true }),
}));

import { CRUSH_REPLACEMENTS, EX_REPLACEMENTS, parseCherryVariant, renderCherryLanding } from '@/lib/services/cherry/landing-variant';

import { cherryDomainResponse } from '@/lib/services/cherry/public-domain';
import { CHERRY_EARLYBIRD_ENDS_AT, CHERRY_EXTENDED_DEADLINE_AT } from '@/lib/services/cherry/landing-earlybird';

const landing = readFileSync(path.join(process.cwd(), 'public/cherry/landing.html'), 'utf8');

// The launch copy checked here is the deadline page: pin the clock before its 12/11 12:00 KST switch.
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(CHERRY_EARLYBIRD_ENDS_AT - 2 * 86_400_000);
});
afterEach(() => vi.useRealTimers());

describe('cherry landing routes after the first deadline', () => {
    const routes = {
        app: () => import('@/app/cherry/route'),
        public: () => import('@/app/cherry-public-landing/route'),
        ex: () => import('@/app/cherry-public-landing/ex/route'),
    };
    it.each([
        ['app', 'https://yeosachin.com/cherry', '남친', ''],
        ['app', 'https://yeosachin.com/cherry?v=crush&utm_source=meta', '짝남', '-crush'],
        ['public', 'https://cherry.yeosachin.com/cherry-public-landing', '남친', ''],
        ['ex', 'https://cherry.yeosachin.com/cherry-public-landing/ex', '전남친', '-ex'],
    ] as const)('%s %s serves the extended-registration page, then the plain one', async (route, url, target, arm) => {
        vi.setSystemTime(CHERRY_EARLYBIRD_ENDS_AT + 5_000);
        const { GET } = await routes[route]();
        const response = await GET(new NextRequest(url));
        const html = await response.text();
        expect(html).not.toMatch(/얼리버드|할인|12월 11일|35%|7,900|39,000|og-deadline/);
        expect(html).toContain(`property="og:title" content="${target} 맞팔 알리미 체리 · 12월 31일까지 신규 등록 특별 연장"`);
        expect(html).toContain(`https://yeosachin.com/cherry/og-extended${arm}.jpg`);
        expect(html).not.toMatch(/\/og(-crush|-ex)?\.jpg/);

        vi.setSystemTime(CHERRY_EXTENDED_DEADLINE_AT + 5_000);
        const later = await (await GET(new NextRequest(url))).text();
        expect(later).not.toMatch(/얼리버드|할인|마감|연장|offer-label|og-extended/);
        expect(later).toContain(`property="og:title" content="${target} 맞팔 알리미 체리"`);
        expect(later).toContain(`https://yeosachin.com/cherry/og${arm}-regular.jpg`);
        // The cherry host preview here is not indexable and never cached; the app route is.
        if (route === 'app') expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=300, stale-while-revalidate=3600');
    });

    it('caches the deadline page only up to the switch', async () => {
        vi.setSystemTime(CHERRY_EARLYBIRD_ENDS_AT - 90_000);
        const { GET } = await routes.app();
        const response = await GET(new NextRequest('https://yeosachin.com/cherry'));
        expect(await response.text()).toContain('12월 11일 오후 12시 신규 등록 마감');
        expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=90');
    });
});

describe('cherry landing variant', () => {
    it('parses only the two exact variant values', () => {
        expect(parseCherryVariant('bf')).toBe('bf');
        expect(parseCherryVariant('crush')).toBe('crush');
        expect(parseCherryVariant('ex')).toBe('ex');
        for (const value of [null, '', 'CRUSH', 'crush ', 'EX', 'x']) expect(parseCherryVariant(value)).toBeNull();
    });

    it('every replacement source exists in the landing page', () => {
        for (const [from] of [...CRUSH_REPLACEMENTS, ...EX_REPLACEMENTS]) expect(landing.includes(from), from).toBe(true);
    });

    it('ex output names only 전남친 as the target', () => {
        expect(landing).not.toContain('전남친');
        const html = renderCherryLanding(landing, { variant: 'ex', pixelId: null });
        expect(html.replace('남자친구, 짝남', '').replaceAll('전남친', '')).not.toMatch(/남친|남자친구/);
        expect(html).not.toContain('전전남친');
        for (const text of [
            '<html lang="ko" data-variant="ex">',
            '<span>전남친은 나랑 헤어지고</span>',
            '인스타 아이디 하나면 돼요',
            'placeholder="전남친 인스타그램 아이디"',
            '/cherry/og-deadline-ex.jpg',
            'class="fallback-count">전남친 팔로잉',
        ]) expect(html).toContain(text);
    });

    it.each([
        ['?v=ex&utm_source=meta&fbclid=abc', 'ad'],
        ['', 'organic'],
        ['?v=bf', 'organic'],
        ['?v=ex&utm_source=threads', 'organic'],
    ])('serves the 전남친 page at /ex%s as %s', async (query, arm) => {
        const { GET } = await import('@/app/cherry-public-landing/ex/route');
        const response = await GET(new NextRequest('https://cherry.yeosachin.com/cherry-public-landing/ex' + query));
        const html = await response.text();
        expect(html).toContain('data-variant="ex"');
        expect(html.includes('data-organic-concept')).toBe(arm === 'organic');
        expect(html).toContain('<title>체리 · 인스타 전남친 맞팔 알리미</title>');
        expect(html).toContain('<link rel="canonical" href="https://cherry.yeosachin.com/ex">');
        expect(html).toContain('<meta property="og:url" content="https://cherry.yeosachin.com/ex">');
        expect(html).not.toContain('"https://yeosachin.com/cherry"');
    });

    it('crush output has no boyfriend wording', () => {
        const html = renderCherryLanding(landing, { variant: 'crush', pixelId: null });
        expect(html.replace('남자친구, 썸남', '')).not.toMatch(/남친|남자친구/);
        for (const text of [
            '<html lang="ko" data-variant="crush">',
            '내 짝남은 내가 모르는 사이',
            '인스타 아이디 하나면 돼요',
            'placeholder="짝남 인스타그램 아이디"',
            '/cherry/og-deadline-crush.jpg',
            'class="fallback-count">짝남 팔로잉',
        ]) expect(html).toContain(text);
    });

    it('default output is untouched', () => {
        expect(renderCherryLanding(landing, { variant: null, pixelId: null })).toBe(landing);
        expect(renderCherryLanding(landing, { variant: 'bf', pixelId: null }))
            .toBe(landing.replace('<html lang="ko">', '<html lang="ko" data-variant="bf">'));
    });

    it.each(['', '?v=bf&utm_source=meta', '?v=crush', '?utm_source=chatgpt.com'])(
        'serves the launch copy and search metadata in the initial HTML: %s',
        async (query) => {
            const { GET } = await import('@/app/cherry/route');
            const url = 'https://yeosachin.com/cherry';
            const html = await (await GET(new NextRequest(url + query))).text();

            expect(html).not.toMatch(/noindex/i);
            expect(html).toContain(`<link rel="canonical" href="${url}">`);
            const schema = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? '');
            expect(schema.mainEntity).toMatchObject({ '@type': 'Service', name: '체리', url });
            const target = query === '?v=crush' ? '짝남' : '남친';
            expect(html).toContain(`<title>체리 · ${target} 맞팔 알리미</title>`);
            expect(html).toContain(`${target}이 맞팔하자마자 누군지 카톡으로 알려드려요.`);
            expect(html).toContain(`property="og:title" content="${target} 맞팔 알리미 체리 · 12월 11일 오후 12시 신규 등록 마감"`);
            expect(html.match(/<details>/g)).toHaveLength(5);
            expect(html).not.toContain('<details open>');
        },
    );

    it.each(['', '?v=crush&utm_source=meta&fbclid=abc'])('updates only the approved search and FAQ copy on the new host: %s', async (query) => {
        const { GET } = await import('@/app/cherry/route');
        const { createRequire } = await import('node:module');
        const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
            JSDOM: new (html: string) => { window: { document: Document } };
        };
        const { GET: getPublicLanding } = await import('@/app/cherry-public-landing/route');
        const oldDocument = new JSDOM(await (await GET(new NextRequest('https://yeosachin.com/cherry' + query))).text()).window.document;
        const response = await getPublicLanding(new NextRequest('https://cherry.yeosachin.com/cherry-public-landing' + query));
        const newDocument = new JSDOM(await response.text()).window.document;

        expect(newDocument.title).toBe('체리 · 인스타 남친맞팔알리미, 짝남맞팔알리미, 전남친맞팔알리미');
        expect(newDocument.querySelector('meta[name="description"]')?.getAttribute('content')).toContain('남친, 짝남, 전남친');
        expect(newDocument.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe('https://cherry.yeosachin.com/');
        expect(newDocument.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe('/cherry/logo.png');
        const shareCard = (doc: Document) => [...doc.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]')].map(tag => tag.outerHTML);
        expect(shareCard(newDocument)).toEqual(shareCard(oldDocument));
        const oldQuestion = [...oldDocument.querySelectorAll('summary')].find(item => item.textContent?.endsWith('말고 다른 사람도 되나요?'));
        expect(oldQuestion).toBeDefined();
        oldQuestion!.textContent = '전남친, 짝남, 썸남도 맞팔 알림을 받을 수 있나요?';
        expect(newDocument.body.innerHTML).toBe(oldDocument.body.innerHTML);
    });

    it('publishes a valid Naver verification marker only on the Cherry host', async () => {
        const { GET: getPublicLanding } = await import('@/app/cherry-public-landing/route');
        const { GET: getLegacyLanding } = await import('@/app/cherry/route');
        const marker = 'a'.repeat(40);
        try {
            vi.stubEnv('CHERRY_NAVER_SITE_VERIFICATION', marker);
            const publicRequest = new NextRequest('https://cherry.yeosachin.com/cherry-public-landing');
            const publicHtml = await (await getPublicLanding(publicRequest)).text();
            expect(publicHtml.split('</head>')[0]).toContain(`<meta name="naver-site-verification" content="${marker}">`);

            const legacyHtml = await (await getLegacyLanding(new NextRequest('https://yeosachin.com/cherry'))).text();
            expect(legacyHtml).not.toContain('naver-site-verification');

            vi.stubEnv('CHERRY_NAVER_SITE_VERIFICATION', 'malformed"');
            expect(await (await getPublicLanding(publicRequest)).text()).not.toContain('naver-site-verification');
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('keeps crush with ad params', async () => {
        const { GET } = await import('@/app/cherry/route');
        const response = await GET(new NextRequest('https://yeosachin.com/cherry?v=crush&utm_source=meta&fbclid=abc'));
        const html = await response.text();
        expect(html).toContain('data-variant="crush"');
        expect(html).not.toContain('data-organic-concept');
        expect(html).toContain('<span>내 짝남은 내가 모르는 사이</span>');
        expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    });

    it.each(['concept=crush', 'v=crush'])('renders %s with a recognized UTM as an organic crush landing', async (concept) => {
        const { GET } = await import('@/app/cherry/route');
        const response = await GET(new NextRequest(`https://yeosachin.com/cherry?${concept}&utm_source=threads`));
        const html = await response.text();
        expect(html).toContain('data-variant="crush"');
        expect(html).toContain('<span>내 짝남은 내가 모르는 사이</span>');
        expect(html).toContain('data-organic-concept');
    });

    it('injects pixel with autoConfig off', () => {
        const html = renderCherryLanding(landing, { variant: null, pixelId: '1234567890' });
        expect(html).toContain('connect.facebook.net/en_US/fbevents.js');
        const autoConfig = html.indexOf("fbq('set','autoConfig',false,'1234567890')");
        expect(autoConfig).toBeGreaterThan(-1);
        expect(autoConfig).toBeLessThan(html.indexOf("fbq('init','1234567890')"));
        expect(html).toContain("fbq('track','PageView')");
        expect(html.indexOf('fbevents.js')).toBeLessThan(html.indexOf('<title>'));
    });

    it('ignores unsafe pixel ids', () => {
        for (const pixelId of ['123 456', "1');alert(1);//", '', '12ab', '1234']) {
            expect(renderCherryLanding(landing, { variant: 'crush', pixelId })).not.toContain('fbevents');
        }
    });

    it('ships the crush and ex share images', () => {
        expect(readFileSync(path.join(process.cwd(), 'public/cherry/og-deadline-crush.jpg')).length).toBeGreaterThan(10_000);
        expect(readFileSync(path.join(process.cwd(), 'public/cherry/og-deadline-ex.jpg')).length).toBeGreaterThan(10_000);
    });
});

describe('cherry 3d scenes', () => {
    const source = (name: string) => readFileSync(path.join(process.cwd(), 'design/namchin-demand/three', name), 'utf8');

    it('3d sources take the target word from the variant', () => {
        for (const name of ['hero.js', 'trust.js']) expect(source(name), name).not.toMatch(/남친|남자친구/);
        expect(source('shared.js')).toContain("'짝남'");
        expect(source('shared.js')).toContain("'남자친구'");
        const bundleDir = path.join(process.cwd(), 'public/cherry/3d');
        const bundles = readdirSync(bundleDir).map((name) => readFileSync(path.join(bundleDir, name), 'utf8')).join('\n');
        expect(bundles.includes('짝남') || bundles.includes('\\uC9DD\\uB0A8')).toBe(true);
    });
});

describe('cherry reservation variant', () => {
    beforeEach(() => {
        db.insert.mockReset();
        db.from.mockReset().mockReturnValue({ insert: db.insert });
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-25T12:00:00+09:00'));
    });
    afterEach(() => vi.restoreAllMocks());

    const reserve = async (extra: Record<string, unknown>) => {
        const { POST } = await import('@/app/api/namchin/reservations/route');
        return POST(new Request('https://yeosachin.com/api/cherry/reservations', {
            method: 'POST',
            headers: { origin: 'https://yeosachin.com', 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'Me@Example.com', phone: '010-1234-5678', consent: true, privateAck: true, ...extra }),
        }));
    };

    it.each([
        ['cherry.yeosachin.com', 'https://cherry.yeosachin.com', 400],
        ['cherry.yeosachin.com', 'https://external.example', 403],
        ['yeosachin.com', 'https://cherry.yeosachin.com', 403],
    ])('checks the browser origin for %s with %s before any reservation write', async (host, origin, status) => {
        const { POST } = await import('@/app/api/cherry/reservations/route');
        const response = await POST(new Request('http://localhost:3148/api/cherry/reservations', {
            method: 'POST',
            headers: { host, origin, 'content-type': 'application/json' },
            body: '{}',
        }));
        expect(response.status).toBe(status);
        expect(db.insert).not.toHaveBeenCalled();
    });

    it('stores the variant', async () => {
        db.insert.mockResolvedValue({ error: null });
        const response = await reserve({ variant: 'crush' });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ received: true });
        expect(db.insert).toHaveBeenCalledWith({ email: 'me@example.com', phone: '+821012345678', variant: 'crush' });
    });

    it('omits variant when absent', async () => {
        db.insert.mockResolvedValue({ error: null });
        expect((await reserve({})).status).toBe(200);
        expect(db.insert).toHaveBeenCalledWith({ email: 'me@example.com', phone: '+821012345678' });
    });

    it.each(['threads', 'everytime', 'x', 'ig'])('stores %s as the reservation source', async (source) => {
        db.insert.mockResolvedValue({ error: null });
        expect((await reserve({ source })).status).toBe(200);
        expect(db.insert).toHaveBeenCalledWith({ email: 'me@example.com', phone: '+821012345678', source });
    });

    it('ignores unknown attribution without rejecting the reservation', async () => {
        db.insert.mockResolvedValue({ error: null });
        expect((await reserve({ source: 'https://example.com/private' })).status).toBe(200);
        expect(db.insert).toHaveBeenCalledWith({ email: 'me@example.com', phone: '+821012345678' });
    });

    it('still accepts a tagged reservation when the source column is missing', async () => {
        db.insert.mockResolvedValueOnce({ error: { code: 'PGRST204' } }).mockResolvedValueOnce({ error: null });
        expect((await reserve({ source: 'threads' })).status).toBe(200);
        expect(db.insert).toHaveBeenLastCalledWith({ email: 'me@example.com', phone: '+821012345678' });
    });

    it('rejects unknown variant', async () => {
        expect((await reserve({ variant: 'x' })).status).toBe(400);
        expect(db.insert).not.toHaveBeenCalled();
    });

    it('retries without variant when the column is missing', async () => {
        db.insert.mockResolvedValueOnce({ error: { code: 'PGRST204' } }).mockResolvedValueOnce({ error: null });
        const response = await reserve({ variant: 'bf' });
        expect(response.status).toBe(200);
        expect(db.insert).toHaveBeenCalledTimes(2);
        expect(db.insert).toHaveBeenLastCalledWith({ email: 'me@example.com', phone: '+821012345678' });
    });

    it('keeps an ex reservation when the database does not allow the arm yet', async () => {
        db.insert.mockResolvedValueOnce({ error: { code: '23514' } }).mockResolvedValueOnce({ error: null });
        expect((await reserve({ variant: 'ex' })).status).toBe(200);
        expect(db.insert).toHaveBeenNthCalledWith(1, { email: 'me@example.com', phone: '+821012345678', variant: 'ex' });
        expect(db.insert).toHaveBeenLastCalledWith({ email: 'me@example.com', phone: '+821012345678' });
    });

    it('keeps the first reservation on duplicate', async () => {
        db.insert.mockResolvedValue({ error: { code: '23505' } });
        const response = await reserve({ variant: 'crush' });
        expect(response.status).toBe(200);
        expect(db.insert).toHaveBeenCalledTimes(1);
    });
});

describe('cherry admin roster schema compatibility', () => {
    const builder = (columns: string, schema: 'initial' | 'variant' | 'source') => {
        let touchesVariant = columns.includes('variant');
        const touchesSource = columns.includes('source');
        const result = () => (touchesVariant && schema === 'initial') || (touchesSource && schema !== 'source')
            ? { data: null, count: null, error: { code: '42703' } }
            : { data: [{
                email: 'a@b.co', phone: '+821012345678', consented_at: '2026-11-24T00:00:00Z',
                ...(touchesVariant && { variant: schema === 'variant' ? 'bf' : null }),
                ...(touchesSource && { source: 'everytime' }),
            }], count: 1, error: null };
        const query: Record<string, unknown> = {
            eq: (column: string) => { touchesVariant ||= column === 'variant'; return query; },
            is: (column: string) => { touchesVariant ||= column === 'variant'; return query; },
            or: () => query, ilike: () => query, order: () => query, range: () => query,
            then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve),
        };
        return query;
    };

    const fetchRoster = async (schema: 'initial' | 'variant' | 'source') => {
        db.from.mockReset().mockReturnValue({ select: (columns: string) => builder(columns, schema) });
        const { POST } = await import('@/app/api/admin/namchin/reservations/route');
        return POST(new Request('https://yeosachin.com/api/admin/cherry/reservations', {
            method: 'POST',
            headers: { origin: 'https://yeosachin.com', 'content-type': 'application/json' },
            body: JSON.stringify({ query: '', page: 1 }),
        }));
    };

    it('returns the recorded channel on the reservation row', async () => {
        const response = await fetchRoster('source');
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ rows: [{ source: 'everytime', variant: null }] });
    });

    it('still returns ad variants when the source column is missing', async () => {
        const response = await fetchRoster('variant');
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ rows: [{ source: null, variant: 'bf' }] });
    });

    it('still lists reservations when the variant column is missing', async () => {
        const response = await fetchRoster('initial');
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            rows: [{ email: 'a@b.co', phone: '+821012345678', consentedAt: '2026-11-24T00:00:00Z', variant: null, source: null }],
            count: 1,
            hasNext: false,
            variantCounts: null,
        });
    });
});


describe('Cherry review checkout host routing', () => {
    const routing = (hostname: string, pathname: string, method = 'GET') =>
        cherryDomainResponse(new NextRequest(`https://${hostname}${pathname}`, { method, headers: { host: hostname } }));

    it('serves checkout and sign-in on Cherry and redirects visits from the main host', () => {
        expect(routing('cherry.yeosachin.com', '/checkout')?.headers.get('Cache-Control')).toBe('private, no-store');
        expect(routing('cherry.yeosachin.com', '/checkout', 'POST')?.status).toBe(200);
        expect(routing('cherry.yeosachin.com', '/checkout/return')?.status).toBe(200);
        const result = routing('yeosachin.com', '/checkout?result=authorized');
        expect(result?.status).toBe(307);
        expect(result?.headers.get('location')).toBe('https://cherry.yeosachin.com/checkout');
        expect(routing('yeosachin.com', '/checkout', 'POST')?.status).toBe(404);
    });

    it('serves compiled assets without exposing unrelated routes or accepting encoded paths', () => {
        expect(routing('cherry.yeosachin.com', '/_next/static/chunks/app/checkout/page-a1.js')?.status).toBe(200);
        expect(routing('cherry.yeosachin.com', '/_next/static/%2e%2fsecret.js')?.status).toBe(404);
        expect(routing('cherry.yeosachin.com', '/check%6fut')?.status).toBe(404);
        expect(routing('cherry.yeosachin.com', '/checkout/return', 'POST')?.status).toBe(404);
        expect(routing('cherry.yeosachin.com', '/api/cherry/checkout', 'POST')?.status).toBe(404);
    });
});
