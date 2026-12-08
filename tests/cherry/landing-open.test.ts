// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderCherryLanding, type CherryVariant } from '@/lib/services/cherry/landing-variant';
import {
    AFTER_EARLYBIRD_COPY, CHERRY_EARLYBIRD_ENDS_AT, cherryLandingCacheControl, dropEarlybirdCopy, isCherryEarlybirdOver, withRegularShareImages,
} from '@/lib/services/cherry/landing-earlybird';

const landing = readFileSync('public/cherry/landing.html', 'utf8');
const EARLYBIRD = '12월 10일까지 얼리버드 최대 35% 할인';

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
            '<p class="demo-note">12월까지는 알림을 카카오톡 대신 문자로 보내드려요.</p>',
            'placeholder="남친 인스타그램 아이디"',
            '<button class="button button--dark check-submit" type="submit">지금 바로 확인하기</button>',
            '<a class="check-example" href="#example">알림 예시 보기</a>',
            '<a class="button button--dark" href="#check" data-check-cta>지금 분석하기</a>',
            '<h2 id="waitlist-title">지금 등록해야<br>얼리버드 할인을<br>받을 수 있어요.</h2>',
            '<p class="waitlist-lede">12월 10일까지 결제하면 얼리버드 할인으로 최대 35% 저렴하게 시작할 수 있어요.</p>',
            '<h2 id="missed-title">체리는 언제 닫힐지 몰라요<br><em>지금 등록해야 알 수 있어요</em></h2>',
            '<b>12월 10일까지는 얼리버드 할인으로 최대 35% 저렴하게</b>',
            '<p class="is-in"><b>지금 등록한 사람</b><span>누군지 바로 알아요.</span></p>',
            '<p class="overline">얼리버드 할인 중</p>',
            '<p class="dock-label"><span class="dock-when">12월 10일까지</span> <span class="dock-deal">얼리버드 최대 <b>35</b>% 할인</span></p>',
            '<a class="button button--dark" href="#check" data-check-cta>바로 확인하기</a>',
            '<summary>얼리버드 할인은 언제까지인가요?</summary>',
            '비공개 계정은 곧 지원될 예정이에요. 지금 비공개 계정을 입력하고 카카오로 로그인해 두면, 준비됐을 때 카카오톡으로 알려드려요.',
            '공개 계정이라면 괜찮아요.',
            '<span>카드 정보는 결제창에서만 입력하고, 체리에는 저장되지 않아요. 구독을 해지하면 다음 결제부터 청구되지 않아요.</span>',
            '<details class="footer-business"><summary>사업자 정보</summary><p lang="en">',
            '<a class="footer-report" href="/report">신고</a>',
        ]) expect(landing, copy).toContain(copy);
        expect(landing.match(new RegExp(`<span data-nosnippet>${EARLYBIRD}</span>`, 'g'))).toHaveLength(2);
        expect(landing.match(/data-check-cta/g)).toHaveLength(2);
        expect(landing.slice(landing.indexOf('<header'), landing.indexOf('</header>'))).not.toContain('지금 바로 확인하기');
    });

    it('counts down to the earlybird end in the hero and the floating bar', () => {
        const ends = [...landing.matchAll(/data-earlybird-ends-at="([^"]+)"/g)].map(([, at]) => Date.parse(at));
        expect(ends).toEqual([CHERRY_EARLYBIRD_ENDS_AT, CHERRY_EARLYBIRD_ENDS_AT]);
        expect(landing.match(/<!-- earlybird-countdown -->/g)).toHaveLength(2);
        expect(landing).toContain('<p class="countdown-caption"><span>얼리버드 할인 마감까지</span><span>12월 10일 자정</span></p>');
    });

    it('describes the early-bird offer in search and share tags', () => {
        const head = landing.slice(0, landing.indexOf('</head>'));
        expect(head).toContain(`<meta name="description" content="체리 · 남친 맞팔 알리미. 남자친구의 새 인스타그램 맞팔 소식을 카카오 알림톡으로 받아보세요. ${EARLYBIRD}.">`);
        for (const tag of ['og:title', 'twitter:title']) expect(head).toContain(`content="남친 맞팔 알리미 체리 · ${EARLYBIRD}"`.replace('content', `${tag.startsWith('og') ? 'property' : 'name'}="${tag}" content`));
        for (const tag of ['og:description', 'twitter:description']) {
            expect(head).toContain(`${tag.startsWith('og') ? 'property' : 'name'}="${tag}" content="남친이 맞팔하자마자 누군지 카톡으로 알려드려요. ${EARLYBIRD}."`);
        }
        expect(head).toContain(`property="og:image:alt" content="내 남친은 나 몰래 누구랑 맞팔하고 다닐까? 남친 맞팔 알리미 체리 캐릭터와 ${EARLYBIRD}"`);
    });
});

describe('landing after the earlybird (12/11 00:00 KST)', () => {
    it('switches exactly at midnight KST and keeps the CDN from holding the earlybird page past it', () => {
        expect(CHERRY_EARLYBIRD_ENDS_AT).toBe(Date.parse('2026-12-10T15:00:00Z'));
        expect(isCherryEarlybirdOver(CHERRY_EARLYBIRD_ENDS_AT - 1)).toBe(false);
        expect(isCherryEarlybirdOver(CHERRY_EARLYBIRD_ENDS_AT)).toBe(true);
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 2 * 86_400_000)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 120_000)).toBe('public, s-maxage=120');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 1_800_000)).toBe('public, s-maxage=300');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 1_500)).toBe('public, s-maxage=1');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 500)).toBe('private, no-store');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 3_900_000)).toBe('public, s-maxage=300, stale-while-revalidate=3600');
        expect(cherryLandingCacheControl(CHERRY_EARLYBIRD_ENDS_AT - 3_899_999)).toBe('public, s-maxage=300');
    });

    it('finds every discount line it replaces', () => {
        for (const [from] of AFTER_EARLYBIRD_COPY) expect(landing, from).toContain(from);
    });

    it.each([null, 'crush', 'ex'] as const)('has no discount copy left and uses share cards without it (%s)', (variant) => {
        const html = withRegularShareImages(renderCherryLanding(dropEarlybirdCopy(landing), { variant, pixelId: null }));
        for (const left of ['얼리버드', '할인', '12월 10일', '35%', '7,900', '39,000', 'offer-label', 'earlybird-countdown', 'data-earlybird-ends-at', 'led-line']) {
            expect(html, left).not.toContain(left);
        }
        const card = `https://yeosachin.com/cherry/og${variant ? `-${variant}` : ''}-regular.jpg`;
        expect(html.match(new RegExp(card.replace(/[.\/]/g, '\\$&'), 'g'))).toHaveLength(2);
        const target = variant === 'crush' ? '짝남이' : variant === 'ex' ? '전남친이' : '남친이';
        expect(html).toContain(`<p class="dock-label"><span class="dock-when">${target} 맞팔하자마자</span> <span class="dock-deal">누군지 알려드려요</span></p>`);
        expect(html).toContain(`<p class="waitlist-lede">${target} 맞팔하자마자 누군지 카톡으로 알려드려요.</p>`);
        expect(html).toContain('<h2 id="waitlist-title">지금 등록해야<br>새 맞팔을<br>바로 알 수 있어요.</h2>');
        expect(html).toContain('<summary>요금은 얼마인가요?</summary><p>1개월 구독은 월 10,000원, 6개월 구독은 60,000원이에요.');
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

    it('shows the time left to the earlybird end on both boards, down to the millisecond', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(CHERRY_EARLYBIRD_ENDS_AT - (((1 * 24 + 2) * 60 + 3) * 60 + 4) * 1000 - 5);
            await openPage('');
            const boards = [...document.querySelectorAll<HTMLElement>('[data-earlybird-ends-at]')];
            expect(boards).toHaveLength(2);
            for (const board of boards) {
                expect(board.hidden).toBe(false);
                expect([...board.querySelectorAll('.led strong')].map((digit) => digit.textContent)).toEqual(['01', '02', '03', '04', '005']);
            }
            expect(document.querySelector('[role="timer"]')?.getAttribute('aria-label')).toBe('얼리버드 할인 마감까지 1일 2시간 3분 4초');

            vi.setSystemTime(CHERRY_EARLYBIRD_ENDS_AT);
            await openPage('');
            for (const board of document.querySelectorAll<HTMLElement>('[data-earlybird-ends-at]')) expect(board.hidden).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
