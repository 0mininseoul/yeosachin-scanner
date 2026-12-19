// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderCherryLanding, type CherryVariant } from '@/lib/services/cherry/landing-variant';
import {
    AFTER_DEADLINE_COPY, CHERRY_LAST_DEADLINE, SHARE_TAG_COPY, SOURCE_DEADLINE, cherryDeadlineLabel, cherryLandingCacheControl, cherryRegistrationDeadline, landingCopyFor,
    shareImagesFor,
} from '@/lib/services/cherry/landing-earlybird';

const landing = readFileSync('public/cherry/landing.html', 'utf8');
const DEADLINE = '12월 11일 오후 2시 신규 등록 마감';
const DISCOUNT = /얼리버드|할인|35%|21%|7,900|39,000/;
/** The deadline public/cherry/landing.html is written for. */
const FIRST_DEADLINE = Date.parse('2026-12-11T14:00:00+09:00');

function servedPage(now: number, variant: CherryVariant | null) {
    return shareImagesFor(renderCherryLanding(landingCopyFor(landing, now), { variant, pixelId: null }));
}

describe('landing copy for the 12/1 open', () => {
    it.each([null, 'crush', 'ex'] as const)('has no reservation-era copy left (%s)', (variant) => {
        const html = renderCherryLanding(landing, { variant, pixelId: null });
        for (const left of ['300명', '11월 30일', '그로블', 'Groble', '사전 예약하기', '사전 예약 마감', 'interest-form',
            'data-countdown', 'data-reservation', 'data-pass', 'href="#waitlist"', '프라이빗 오픈']) {
            expect(html, left).not.toContain(left);
        }
    });

    it('carries the approved launch copy from the mockup build', () => {
        for (const copy of [
            '<title>체리 · 남친 맞팔 알리미</title>',
            'placeholder="남친 인스타그램 아이디"',
            '<button class="button button--dark check-submit" type="submit">지금 바로 확인하기</button>',
            '<a class="check-example" href="#example">알림 예시 보기</a>',
            '<a class="button wl-cta" href="#check" data-check-cta>지금 분석하기<svg',
            '<h2 id="waitlist-title">지금 등록해야<br>새 맞팔 알림을<br>받을 수 있어요.</h2>',
            '<p class="waitlist-lede">12월 11일 오후 2시가 지나면 당분간 신규 등록을 받지 않아요.</p>',
            '<h2 id="missed-title">12월 11일 오후 2시,<br>신규 등록이 닫혀요<br><em>지금 등록해야 알 수 있어요</em></h2>',
            '<b>12월 11일 오후 2시에 신규 등록을 마감</b>하고, 그 뒤로는 당분간 새로 등록할 수 없어요.',
            '<p class="is-in"><b>지금 등록한 사람</b><span>누군지 바로 알아요.</span></p>',
            '<p class="overline">신규 등록 마감 임박</p>',
            '<p class="dock-label"><span class="dock-when">12월 11일 오후 2시</span> <span class="dock-deal">신규 등록이 곧 마감돼요</span></p>',
            '<a class="button button--dark" href="#check" data-check-cta>바로 확인하기</a>',
            '<summary>얼리버드 할인은 언제까지인가요?</summary><p>12월 11일 오후 2시까지 결제하면',
            '비공개 계정은 곧 지원될 예정이에요. 지금 비공개 계정을 입력하고 카카오로 로그인해 두면, 준비됐을 때 카카오톡으로 알려드려요.',
            '공개 계정이라면 괜찮아요.',
            '<span>카드 정보는 결제창에서만 입력하고, 체리에는 저장되지 않아요. 구독을 해지하면 다음 결제부터 청구되지 않아요.</span>',
            // The seller details 전자상거래법 asks for on the first screen: in English, always unfolded.
            '<address class="footer-business" lang="en">',
            '<span>Company: Ascentum · Representative: Youngmin Park</span>',
            '<span>Mail-order Sales Registration No.: <span lang="ko">2026-서울송파-1634</span></span>',
            '<a class="footer-report" href="/report">신고</a>',
        ]) expect(landing, copy).toContain(copy);
        // The hero pill says it closes soon (owner decision 2026-12-09); the waitlist pill keeps the date.
        const hero = landing.slice(landing.indexOf('<section class="hero shell"'), landing.indexOf('<h1 id="hero-title">'));
        expect(hero).toContain('<span data-nosnippet>신규 등록이 곧 마감돼요</span>');
        expect(landing.match(new RegExp(`<span data-nosnippet>${DEADLINE}</span>`, 'g'))).toHaveLength(1);
        expect(landing.match(/신규 등록이 곧 마감돼요/g)).toHaveLength(2);
        expect(landing.match(/data-check-cta/g)).toHaveLength(2);
        expect(landing.slice(landing.indexOf('<header'), landing.indexOf('</header>'))).not.toContain('지금 바로 확인하기');
        // Notices are Alimtalk from the start (owner, 2026-12-10): no "texts until December" line.
        expect(landing).not.toContain('문자로 보내드려요');
    });

    it('names the discount only in the FAQ, where the 2,000 registration limit is stated', () => {
        const faq = /<section class="faq shell"[\s\S]*?<\/section>/;
        expect(landing).toMatch(faq);
        expect(landing.match(faq)?.[0]).toMatch(DISCOUNT);
        expect(landing.replace(faq, '')).not.toMatch(DISCOUNT);
        expect(landing).not.toContain('12월 10일');
        expect(landing.match(faq)?.[0]).toContain('팔로워와 팔로잉 합계가 2,000명 이하인 계정 1개를 등록할 수 있어요.');
    });

    it('counts down to the registration deadline in the hero, the closing section and the floating bar', () => {
        const ends = [...landing.matchAll(/data-deadline-at="([^"]+)"/g)].map(([, at]) => Date.parse(at));
        // The closing section's board (owner pick A, 2026-12-13) stands in for the bar, which hides there.
        expect(ends).toEqual([FIRST_DEADLINE, FIRST_DEADLINE, FIRST_DEADLINE]);
        expect(landing.match(/<!-- until-deadline -->/g)).toHaveLength(7);
        expect(landing.match(/<!-- \/until-deadline -->/g)).toHaveLength(7);
        expect(landing).toContain('<p class="countdown-caption"><span>신규 등록 마감까지</span><span>12월 11일 오후 2시</span></p>');
    });

    it('names the deadline, not a discount, in search and share tags', () => {
        const head = landing.slice(0, landing.indexOf('</head>'));
        expect(head).not.toMatch(DISCOUNT);
        expect(head).toContain(`<meta name="description" content="체리 · 남친 맞팔 알리미. 남자친구의 새 인스타그램 맞팔 소식을 카카오 알림톡으로 받아보세요. ${DEADLINE}.">`);
        for (const tag of ['og:title', 'twitter:title']) expect(head).toContain(`content="남친 맞팔 알리미 체리 · ${DEADLINE}"`.replace('content', `${tag.startsWith('og') ? 'property' : 'name'}="${tag}" content`));
        for (const tag of ['og:description', 'twitter:description']) {
            expect(head).toContain(`${tag.startsWith('og') ? 'property' : 'name'}="${tag}" content="남친이 맞팔하자마자 누군지 카톡으로 알려드려요. ${DEADLINE}."`);
        }
        expect(head).toContain(`property="og:image:alt" content="내 남친은 나 몰래 누구랑 맞팔하고 다닐까? 남친 맞팔 알리미 체리 캐릭터와 ${DEADLINE}"`);
        expect(head.match(/https:\/\/yeosachin\.com\/cherry\/og-closing\.jpg/g)).toHaveLength(2);
    });
});

describe('rolling registration deadline (every day at 14:00 KST)', () => {
    it('moves to the next day once 14:00 KST passes', () => {
        const kst = (iso: string) => Date.parse(`${iso}+09:00`);
        expect(cherryRegistrationDeadline(kst('2026-12-11T00:00:00'))).toBe(FIRST_DEADLINE);
        expect(cherryRegistrationDeadline(FIRST_DEADLINE - 1)).toBe(FIRST_DEADLINE);
        expect(cherryRegistrationDeadline(FIRST_DEADLINE)).toBe(kst('2026-12-12T14:00:00'));
        expect(cherryRegistrationDeadline(kst('2026-12-10T23:59:59'))).toBe(FIRST_DEADLINE);
        expect(cherryRegistrationDeadline(kst('2026-12-19T14:00:00'))).toBe(CHERRY_LAST_DEADLINE);
        expect(cherryRegistrationDeadline(CHERRY_LAST_DEADLINE - 1)).toBe(kst('2026-12-20T14:00:00'));
        expect(cherryRegistrationDeadline(CHERRY_LAST_DEADLINE)).toBeNull();
        expect(cherryDeadlineLabel(FIRST_DEADLINE)).toBe(SOURCE_DEADLINE);
        expect(cherryDeadlineLabel(kst('2027-01-01T14:00:00'))).toBe('1월 1일 오후 2시');
    });

    it('keeps the CDN from holding a page past the deadline it names', () => {
        const at = Date.parse('2026-12-12T14:00:00+09:00');
        expect(cherryLandingCacheControl(at - 20 * 3_600_000)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(cherryLandingCacheControl(at - 3_900_000)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(cherryLandingCacheControl(at - 3_899_999)).toBe('public, s-maxage=300');
        expect(cherryLandingCacheControl(at - 1_800_000)).toBe('public, s-maxage=300');
        expect(cherryLandingCacheControl(at - 120_000)).toBe('public, s-maxage=120');
        expect(cherryLandingCacheControl(at - 1_500)).toBe('public, s-maxage=1');
        expect(cherryLandingCacheControl(at - 500)).toBe('private, no-store');
        expect(cherryLandingCacheControl(at)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
    });

    it.each([null, 'crush', 'ex'] as const)('has no countdown and no closing copy from 12/20 14:00 on (%s)', (variant) => {
        for (const [from] of AFTER_DEADLINE_COPY) expect(landing, from).toContain(from);
        expect(servedPage(CHERRY_LAST_DEADLINE - 1, variant)).toContain('data-deadline-at="2026-12-20T14:00:00+09:00"');
        const html = servedPage(CHERRY_LAST_DEADLINE, variant);
        for (const left of ['마감', '오후 2시', 'until-deadline', 'data-deadline-at', 'role="timer"', 'class="led', 'offer-label',
            '신규 등록이', '당분간', 'og-closing']) expect(html, left).not.toContain(left);
        const target = variant === 'crush' ? '짝남' : variant === 'ex' ? '전남친' : '남친';
        expect(html).toContain(`property="og:title" content="${target} 맞팔 알리미 체리"`);
        expect(html).toContain('<h2 id="missed-title"><em>지금 등록해야 알 수 있어요</em></h2>');
        expect(html).toContain(`<p>등록하지 않으면 ${target}이 누구랑 맞팔하든 모르고 지나가요.</p>`);
        expect(html).toContain(`<span class="dock-when">${target}이 맞팔하면</span> <span class="dock-deal">바로 카톡으로</span>`);
        expect(html).toContain('<summary>할인 혜택이 있나요?</summary><p>지금 결제하면 1개월 구독은 월 7,900원');
        // Every way in stays: registration itself is open.
        expect(html).toContain('id="check"');
        expect(html.match(/data-check-cta/g)).toHaveLength(2);
        expect(html).toContain('<ul class="wl-perks">');
        expect(cherryLandingCacheControl(CHERRY_LAST_DEADLINE)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(cherryLandingCacheControl(CHERRY_LAST_DEADLINE - 60_000)).toBe('public, s-maxage=60');
    });

    it('finds every share tag it rewrites, and the date it moves', () => {
        for (const [from] of SHARE_TAG_COPY) expect(landing, from).toContain(from);
        expect(landing.match(new RegExp(SOURCE_DEADLINE, 'g'))?.length).toBeGreaterThanOrEqual(8);
    });

    it.each([null, 'crush', 'ex'] as const)('names the next day after 12/11 14:00, and no date in share tags (%s)', (variant) => {
        const html = servedPage(FIRST_DEADLINE + 5_000, variant);
        for (const left of ['12월 11일', 'og-closing', '2026-12-11T14:00:00+09:00', '특별 연장']) expect(html, left).not.toContain(left);
        const head = html.slice(0, html.indexOf('</head>'));
        expect(head).not.toContain('오후 2시');
        const target = variant === 'crush' ? '짝남' : variant === 'ex' ? '전남친' : '남친';
        expect(head).toContain(`property="og:title" content="${target} 맞팔 알리미 체리 · 신규 등록이 곧 마감돼요"`);
        expect(head).toContain('property="og:image:alt" content="');
        expect(head).toContain('체리 캐릭터와 새 맞팔이 생기면 바로 알려드려요"');
        expect(html.match(/data-deadline-at="2026-12-12T14:00:00\+09:00"/g)).toHaveLength(3);
        expect(html).toContain('<p class="countdown-caption"><span>신규 등록 마감까지</span><span>12월 12일 오후 2시</span></p>');
        expect(html).toContain('<p class="dock-label"><span class="dock-when">12월 12일 오후 2시</span> <span class="dock-deal">신규 등록이 곧 마감돼요</span></p>');
        expect(html).toContain('<span data-nosnippet>12월 12일 오후 2시 신규 등록 마감</span>');
        // The earlybird prices stay (owner, 2026-12-11), so the FAQ keeps them with the new date.
        expect(html).toContain('<summary>얼리버드 할인은 언제까지인가요?</summary><p>12월 12일 오후 2시까지 결제하면 1개월 구독은 월 7,900원');
        const card = `https://yeosachin.com/cherry/og${variant ? `-${variant}` : ''}-regular.jpg`;
        expect(html.match(new RegExp(card.replace(/[.\/]/g, '\\$&'), 'g'))).toHaveLength(2);
    });

    it('keeps the source page for the source deadline, apart from the share tags', () => {
        const html = servedPage(FIRST_DEADLINE - 60_000, null);
        expect(html.slice(html.indexOf('</head>'))).toBe(landing.slice(landing.indexOf('</head>')));
    });

    it('ships the dateless share card for every arm', () => {
        for (const name of ['', '-crush', '-ex'].map(arm => `og${arm}-regular`)) {
            expect(readFileSync(`public/cherry/${name}.jpg`).length, name).toBeGreaterThan(10_000);
        }
    });
});

describe('landing ID field', () => {
    beforeEach(() => {
        vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined }));
        vi.stubGlobal('requestAnimationFrame', () => 0);
        Reflect.deleteProperty(window, 'IntersectionObserver');
        Element.prototype.scrollIntoView = vi.fn();
        sessionStorage.clear();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    async function openPage(query: string, options: {
        variant?: CherryVariant | null; concept?: CherryVariant | null; referrer?: string; withoutForm?: boolean;
    } = {}) {
        window.history.replaceState(null, '', `/cherry${query}`);
        Object.defineProperty(document, 'referrer', { value: options.referrer ?? '', configurable: true });
        const html = renderCherryLanding(landing, { variant: options.variant ?? null, concept: options.concept ?? null, pixelId: null });
        const page = new DOMParser().parseFromString(html, 'text/html');
        for (const attribute of [...document.documentElement.attributes]) document.documentElement.removeAttribute(attribute.name);
        for (const attribute of [...page.documentElement.attributes]) document.documentElement.setAttribute(attribute.name, attribute.value);
        document.body.innerHTML = page.body.innerHTML;
        if (options.withoutForm) document.querySelector('#check')?.remove();
        for (const element of document.querySelectorAll<HTMLElement>('*')) element.getAnimations = () => [];
        vi.resetModules();
        await import('../../public/cherry/landing.js');
    }

    function clearAttribution() {
        document.cookie = 'cherry_attr=; Max-Age=0; Path=/';
    }

    function submit(value: string) {
        const form = document.querySelector<HTMLFormElement>('#check')!;
        form.querySelector<HTMLInputElement>('input[name="username"]')!.value = value;
        const event = new Event('submit', { cancelable: true, bubbles: true });
        form.dispatchEvent(event);
        const query = new URLSearchParams([...new FormData(form)].map(([key, item]) => [key, String(item)])).toString();
        return { prevented: event.defaultPrevented, query, action: form.getAttribute('action'), method: form.method };
    }

    it('sends the ID straight to the free check', async () => {
        await openPage('');
        expect(submit('  maru.onair_ ')).toEqual({ prevented: false, query: 'username=maru.onair_', action: '/cherry/start', method: 'get' });
    });

    it('keeps a Meta ad arm with the ID, and an organic concept only as the wording', async () => {
        await openPage('?v=ex', { variant: 'ex' });
        expect(submit('@maru.onair_').query).toBe('username=%40maru.onair_&v=ex');
        await openPage('?concept=crush&utm_source=threads', { concept: 'crush' });
        expect(submit('maru.onair_').query).toBe('username=maru.onair_&concept=crush');
        await openPage('?v=bf', { variant: 'bf' });
        expect(submit('maru.onair_').query).toBe('username=maru.onair_&v=bf');
    });

    it('stays on the page with the field focused when nothing was typed', async () => {
        await openPage('');
        expect(submit('   ').prevented).toBe(true);
        expect(document.activeElement?.id).toBe('check-id');
    });

    it('takes every call to action to the ID field', async () => {
        await openPage('');
        const links = document.querySelectorAll<HTMLAnchorElement>('[data-check-cta]');
        expect(links).toHaveLength(2);
        for (const link of links) {
            (document.activeElement as HTMLElement | null)?.blur();
            const event = new MouseEvent('click', { cancelable: true, bubbles: true });
            link.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true);
            expect(document.activeElement?.id).toBe('check-id');
        }
    });

    it('remembers where a visit came from for a later subscription, and keeps it when a later visit says nothing', async () => {
        clearAttribution();
        await openPage('?v=bf', { variant: 'bf' });
        await openPage('?utm_source=threads');
        expect(document.cookie).toContain('cherry_attr=s-threads');
        sessionStorage.clear();
        await openPage('');
        expect(document.cookie).toContain('cherry_attr=s-threads');
    });

    it('keeps the tagged source after a clean link in the same tab', async () => {
        clearAttribution();
        await openPage('?utm_source=threads', { referrer: 'https://x.com/' });
        clearAttribution();
        await openPage('?concept=crush', { concept: 'crush' });
        expect(document.cookie).toContain('cherry_attr=s-threads');
    });

    it.each([
        ['the Instagram link in bio', '?utm_source=ig&utm_medium=social&utm_content=link_in_bio&fbclid=abc', ''],
        ['an untagged link opened from Instagram', '', 'https://l.instagram.com/'],
    ])('records %s as the Instagram source', async (_case, query, referrer) => {
        clearAttribution();
        await openPage(query, { referrer });
        expect(document.cookie).toContain('cherry_attr=s-ig');
    });

    it('keeps a Meta ad visit on its ad arm even inside Instagram', async () => {
        clearAttribution();
        await openPage('?v=ex&utm_source=meta', { variant: 'ex', referrer: 'https://l.instagram.com/' });
        expect(document.cookie).toContain('cherry_attr=v-ex');
    });

    it('records where a visit came from even on a page without the ID field', async () => {
        clearAttribution();
        await openPage('?utm_source=threads', { withoutForm: true }).catch(() => undefined);
        expect(document.cookie).toContain('cherry_attr=s-threads');
    });

    it('hides the typed ID from session replay and names the field for screen readers', () => {
        expect(landing).toContain('<input id="check-id" name="username" aria-label="남친 인스타그램 아이디" data-amp-mask ');
        expect(renderCherryLanding(landing, { variant: 'crush', pixelId: null })).toContain('aria-label="짝남 인스타그램 아이디"');
    });

    it('waits for the submit event to be delivered before leaving the page', async () => {
        await openPage('');
        const leave = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
        let delivered = () => undefined as void;
        const hold = (event: Event) => (event as CustomEvent<{ waitUntil(promise: Promise<unknown>): void }>)
            .detail.waitUntil(new Promise<void>(resolve => { delivered = resolve; }));
        window.addEventListener('cherry-check-submitted', hold);
        try {
            expect(submit('maru.onair_').prevented).toBe(true);
            expect(submit('maru.onair_').prevented).toBe(true);
            await Promise.resolve();
            expect(leave).not.toHaveBeenCalled();
            delivered();
            await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
        } finally {
            window.removeEventListener('cherry-check-submitted', hold);
        }
    });

    it.each([
        ['?v=crush&utm_source=meta', { variant: 'crush' }, 'crush'],
        ['?v=ex&utm_source=meta', { variant: 'ex' }, 'ex'],
        ['?concept=crush&utm_source=threads', { concept: 'crush' }, 'none'],
        ['', {}, 'none'],
    ] as const)('tells the Meta pixel that a check started, as a Lead: %s', async (query, options, name) => {
        const fbq = vi.fn();
        Object.assign(window, { fbq });
        try {
            await openPage(query, options);
            const leave = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
            expect(submit('').prevented).toBe(true);
            expect(fbq).not.toHaveBeenCalled();
            expect(submit('maru.onair_').prevented).toBe(true);
            expect(fbq).toHaveBeenCalledTimes(1);
            expect(fbq).toHaveBeenCalledWith('track', 'Lead', { content_name: name });
            // The beacon gets a moment before the page leaves.
            await new Promise(resolve => setTimeout(resolve, 150));
            expect(leave).not.toHaveBeenCalled();
            await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(1), { timeout: 1500 });
        } finally {
            Reflect.deleteProperty(window, 'fbq');
        }
    });

    it('leaves after a short wait even when delivery never finishes', async () => {
        await openPage('');
        const leave = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
        const stall = (event: Event) => (event as CustomEvent<{ waitUntil(promise: Promise<unknown>): void }>)
            .detail.waitUntil(new Promise(() => undefined));
        window.addEventListener('cherry-check-submitted', stall);
        try {
            expect(submit('maru.onair_').prevented).toBe(true);
            await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(1), { timeout: 1500 });
        } finally {
            window.removeEventListener('cherry-check-submitted', stall);
        }
    });

    it('shows the time left to the registration deadline on every board, down to the millisecond', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(FIRST_DEADLINE - (((1 * 24 + 2) * 60 + 3) * 60 + 4) * 1000 - 5);
            await openPage('');
            const boards = [...document.querySelectorAll<HTMLElement>('[data-deadline-at]')];
            expect(boards).toHaveLength(3);
            for (const board of boards) {
                expect(board.hidden).toBe(false);
                expect([...board.querySelectorAll('.led strong')].map((digit) => digit.textContent)).toEqual(['01', '02', '03', '04', '005']);
            }
            expect(document.querySelector('[role="timer"]')?.getAttribute('aria-label')).toBe('신규 등록 마감까지 1일 2시간 3분 4초');

            vi.setSystemTime(FIRST_DEADLINE);
            await openPage('');
            for (const board of document.querySelectorAll<HTMLElement>('[data-deadline-at]')) expect(board.hidden).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('landing scripts on older in-app browsers', () => {
    // Object.hasOwn needs iOS 15.4; a TypeError at module load stops the whole landing script there.
    it('does not use Object.hasOwn in the modules the landing loads', () => {
        for (const file of ['landing.js', 'attribution.mjs', 'reservation-source.mjs', 'entry-source.mjs', 'campaign.mjs']) {
            expect(readFileSync(`public/cherry/${file}`, 'utf8'), file).not.toMatch(/Object\.hasOwn\(/);
        }
    });
});
