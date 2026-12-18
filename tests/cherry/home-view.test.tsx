/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readdirSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { cherryCompletedView } from '@/components/cherry/after-pay';
import { CherryHomeView } from '@/components/cherry/home-view';
import { CHERRY_EVENTS } from '@/lib/services/analytics';
import type { CherrySubscription } from '@/lib/services/cherry/store';

const tracked = vi.hoisted(() => ({ event: vi.fn<(...args: unknown[]) => boolean>(() => true) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock('@/lib/services/analytics', async original => ({
    ...await original<typeof import('@/lib/services/analytics')>(), trackEvent: tracked.event,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse('2026-12-20T03:00:00Z');
const base = {
    id: 's1', user_id: 'u', status: 'active', status_reason: null, target_instagram_id: '9', target_username: 'maru.onair_',
    target_full_name: null, target_profile_pic_url: null, recipient_phone: '+821012345678', recipient_email: null,
    offer_code: 'earlybird_monthly', price_krw: 7900, price_lock_until: null, payment_provider: 'groble', variant: null, source: null,
    attribution: null, first_paid_at: '2026-12-01T00:00:00Z', current_period_start: '2026-12-01T00:00:00Z',
    current_period_end: '2026-12-24T15:00:00Z', cancel_at_period_end: false, followers_count: 2, following_count: 2,
    followers_listed_at: null, following_listed_at: null, followers_gap: 0, following_gap: 0, baseline_at: '2026-12-01T01:00:00Z',
    last_checked_at: '2026-12-20T00:00:00Z', next_check_at: '2026-12-20T22:00:00Z', unavailable_code: null, items_period_start: null,
    items_used: 0, failure_streak: 0, ended_at: null, created_at: '2026-12-01T00:00:00Z', groble_cycle_months: 1,
} as unknown as CherrySubscription;
const overview = { mutuals: 3, reports: [{ id: 'r', date: '2026-12-10', newCount: 1, accounts: ['a'] }], supplements: [], cardLabel: null };
const render = (subscription: CherrySubscription) => renderToStaticMarkup(<CherryHomeView subscription={subscription} overview={overview}
    refund={null} pay={null} nowMs={NOW} renewalPriceKrw={7900} suspended={false} progress={null} />);

describe('KakaoPay confirmation', () => {
    it('gives a dated choice to accept or decline the increase and keeps card management separate', () => {
        const subscription: CherrySubscription = { ...base, payment_provider: 'nicepay', groble_cycle_months: null };
        const html = renderToStaticMarkup(<CherryHomeView subscription={subscription} overview={overview}
            refund={null} pay={null} nowMs={NOW} renewalPriceKrw={10000} suspended={false} progress={null}
            schedule={{ base_krw: 10000, unit_krw: 20, included: 10, cap_krw: 11000, confirmed_for: null }} />);
        for (const label of ['정가 전환과 카카오페이 자동결제에 동의', '이번 달까지만 이용', '7,900원', '10,000원', '최대 11,000원',
            '2026년 12월 25일 오전 12:00']) expect(html).toContain(label);
        expect(html).not.toContain('결제 카드 바꾸기');
        expect(render({ ...subscription, status: 'past_due' })).not.toContain('카드 바꾸고');
    });
});

describe('cherry home for a Groble recurring plan', () => {
    it('shows the next charge and where to cancel instead of renewing or cancelling here', () => {
        const html = render(base);
        expect(html).not.toContain('연장하기');
        expect(html).not.toContain('해지하기');
        expect(html).toContain('<dt>다음 결제</dt>');
        expect(html).toContain('정기결제는 결제하신 그로블에서 해지할 수 있어요. contact@ascentum.co.kr로 요청하시면 대신 해지해 드려요.');
    });

    it('says there is no next charge once cancellation was requested', () => {
        const html = render({ ...base, cancel_at_period_end: true } as CherrySubscription);
        expect(html).toContain('<dt>이용 종료</dt>');
        expect(html).toContain('<dt>다음 결제</dt><dd>없음</dd>');
        expect(html).not.toContain('해지 취소하기');
        expect(html).not.toContain('그로블에서 해지할 수 있어요');
    });

    it('explains a final payment failure without the one-month pass wording', () => {
        const html = render({ ...base, status: 'past_due', status_reason: 'payment_failed' } as CherrySubscription);
        expect(html).toContain('정기 결제가 승인되지 않아 확인을 멈췄어요. 결제 수단을 확인해 주세요.');
        expect(html).not.toContain('4일 안에');
        expect(html).not.toContain('연장하기');
    });

    it('keeps the renewal button for a one-month pass', () => {
        expect(render({ ...base, groble_cycle_months: null } as unknown as CherrySubscription)).toContain('연장하기');
    });
});

describe('cherry screen after payment', () => {
    it('tells the member they may leave, and that notices come as Alimtalk', () => {
        const preparing = { ...base, status: 'preparing', baseline_at: null, last_checked_at: null } as unknown as CherrySubscription;
        const html = renderToStaticMarkup(<CherryHomeView subscription={preparing} overview={{ ...overview, reports: [] }}
            refund={null} pay="checking" nowMs={NOW} renewalPriceKrw={7900} suspended={false}
            progress={{ paid: { amountKrw: 7900, months: 1, cycle: 1, paidAt: '2026-12-20T02:55:00Z' }, firstCheckAt: null }} />);
        const header = html.indexOf('구독이 시작됐어요');
        const channel = html.indexOf('카카오톡 채널 &#x27;체리&#x27;를 추가해 주세요');
        const steps = html.indexOf('지금 이렇게 준비하고 있어요');
        expect(header).toBeGreaterThan(-1);
        // The channel the Alimtalk comes from, right under the header (owner, 2026-12-10).
        expect(channel).toBeGreaterThan(header);
        expect(steps).toBeGreaterThan(channel);
        expect(html).toContain('href="https://pf.kakao.com/_aBIeX/friend" target="_blank" rel="noopener"');
        expect(html).toContain('카카오톡 채널 추가');
        expect(html).not.toContain('필수');
        // Alimtalk from the start (owner, 2026-12-10): no texts, no number to save.
        expect(html).toContain('④ 새 맞팔이 생기면 카카오 알림톡');
        expect(html).toContain('이런 알림톡이 와요');
        expect(html).toContain('새 맞팔 보기');
        expect(html).not.toContain('문자');
        expect(html).not.toContain('알림 번호를 저장해 주세요');
        expect(html.slice(steps)).toMatch(/^지금 이렇게 준비하고 있어요<\/h2><p class="ch-steps-note">화면은 나가셔도 괜찮아요\.<\/p>/);
    });
});

describe('cherry subscription-completed event', () => {
    const preparing = { ...base, status: 'preparing', baseline_at: null, last_checked_at: null } as unknown as CherrySubscription;
    const fresh = { amountKrw: 7900, months: 1, cycle: 1, paidAt: '2026-12-20T02:55:00Z' };
    const completedCalls = () => tracked.event.mock.calls.filter(([event]) => event === CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED);
    async function mount(subscription: CherrySubscription, pay: string | null, reports = overview.reports) {
        const host = document.createElement('div');
        const root = createRoot(host);
        await act(async () => root.render(<CherryHomeView subscription={subscription} overview={{ ...overview, reports }} refund={null}
            pay={pay} nowMs={NOW} renewalPriceKrw={7900} suspended={false} progress={{ paid: fresh, firstCheckAt: null }} />));
        act(() => root.unmount());
    }

    it('counts the screen Groble returns to once per charge on this device', async () => {
        tracked.event.mockClear();
        const subscription = { ...preparing, id: 'groble-1', variant: 'crush', source: 'ig' } as CherrySubscription;
        await mount(subscription, 'checking', []);
        await mount(subscription, 'checking', []);
        expect(completedCalls()).toEqual([[CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED, {
            variant: 'crush', attribution_source: 'ig', cherry_term: '1m', payment_provider: 'groble', renewal: false,
        }]]);
        expect(localStorage.getItem(`amplitude:${CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED}:groble-1:1`)).toBe('1');
    });

    it('leaves an event that was not queued open for the next view', async () => {
        tracked.event.mockClear();
        tracked.event.mockReturnValueOnce(false);
        const subscription = { ...preparing, id: 'dropped-1' } as CherrySubscription;
        const mark = `amplitude:${CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED}:dropped-1:1`;
        await mount(subscription, 'checking', []);
        expect(localStorage.getItem(mark)).toBeNull();
        await mount(subscription, 'checking', []);
        expect(completedCalls()).toHaveLength(2);
        expect(localStorage.getItem(mark)).toBe('1');
    });

    it('counts the home Toss returns to, and not a plain visit', async () => {
        tracked.event.mockClear();
        await mount({ ...base, id: 'toss-1', payment_provider: 'toss' } as CherrySubscription, null);
        expect(completedCalls()).toEqual([]);
        await mount({ ...base, id: 'toss-1', payment_provider: 'toss' } as CherrySubscription, 'done');
        expect(completedCalls()).toEqual([[CHERRY_EVENTS.SUBSCRIPTION_COMPLETED_VIEWED,
            { cherry_term: '1m', payment_provider: 'toss', renewal: false }]]);
    });

    it('skips grants, unrecorded charges and links reopened a day later, and marks renewals', () => {
        expect(cherryCompletedView({ subscription: { ...base, payment_provider: 'grant' } as CherrySubscription, paid: fresh }, NOW)).toBeNull();
        expect(cherryCompletedView({ subscription: base, paid: null }, NOW)).toBeNull();
        expect(cherryCompletedView({ subscription: base, paid: { ...fresh, paidAt: null } }, NOW)).toBeNull();
        expect(cherryCompletedView({ subscription: base, paid: { ...fresh, paidAt: '2026-12-19T02:59:00Z' } }, NOW)).toBeNull();
        expect(cherryCompletedView({ subscription: base, paid: { ...fresh, months: 6, cycle: 2 } }, NOW)).toEqual({
            key: 's1:2', properties: { cherry_term: '6m', payment_provider: 'groble', renewal: true },
        });
    });
});

describe('cherry never tells a member an account may have been a mutual before (owner, 2026-12-10)', () => {
    const OLD_MUTUAL = /앞선 목록|빠져 있던|빠졌던|예전부터 맞팔|맞팔이었을 가능성/;

    it('lists late mutuals on home without saying they were missed before', () => {
        const html = renderToStaticMarkup(<CherryHomeView subscription={base}
            overview={{ ...overview, supplements: [{ username: 'late.one', detectedAt: '2026-12-15T00:00:00Z' }] }}
            refund={null} pay={null} nowMs={NOW} renewalPriceKrw={7900} suspended={false} progress={null} />);
        expect(html).toContain('나중에 보인 맞팔');
        expect(html).toContain('@late.one');
        expect(html).not.toMatch(OLD_MUTUAL);
    });

    it('keeps that wording out of every Cherry member component', () => {
        for (const file of readdirSync('components/cherry').filter(name => /\.tsx?$/.test(name))) {
            expect(readFileSync(`components/cherry/${file}`, 'utf8'), file).not.toMatch(OLD_MUTUAL);
        }
    });
});

describe('cherry Kakao channel card', () => {
    it('counts a tap on the channel button with where it was shown', async () => {
        const { CherryChannelCard } = await import('@/components/cherry/channel-card');
        const host = document.createElement('div');
        const root = createRoot(host);
        await act(async () => root.render(<CherryChannelCard placement="home" />));
        tracked.event.mockClear();
        const link = host.querySelector<HTMLAnchorElement>('a.ch-channel-add')!;
        link.addEventListener('click', event => event.preventDefault());
        await act(async () => link.click());
        expect(tracked.event).toHaveBeenCalledWith(CHERRY_EVENTS.CHANNEL_ADD_CLICKED, { placement: 'home' });
        act(() => root.unmount());
    });
});
