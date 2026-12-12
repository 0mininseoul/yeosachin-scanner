/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const analytics = vi.hoisted(() => ({ track: vi.fn(), flush: vi.fn(async () => undefined) }));
vi.mock('@/components/auth-buttons', () => ({ AuthButtons: () => null }));
vi.mock('@/components/cherry/toss-billing', () => ({ openTossBilling: vi.fn() }));
vi.mock('@/lib/services/analytics', async original => ({
    ...await original<typeof import('@/lib/services/analytics')>(), trackEvent: analytics.track, flushAnalytics: analytics.flush,
}));

import { CherryPlanCard } from '@/components/cherry/plan-card';
import { openTossBilling } from '@/components/cherry/toss-billing';
import { checkoutRequestSchema } from '@/lib/services/cherry/contracts';
import { planPricing, type CherryPlanOffers, type CherryPlanOption } from '@/lib/services/cherry/plan-pricing';

const option = (code: CherryPlanOption['code'], priceKrw: number): CherryPlanOption => {
    const term = code.endsWith('6m') ? '6m' : '1m';
    return { code, term, priceKrw, ...planPricing(priceKrw, term === '6m' ? 6 : 1) };
};
const EARLYBIRD: CherryPlanOffers = {
    audience: 'earlybird', options: { '1m': option('earlybird_monthly', 7900), '6m': option('earlybird_6m', 39000) },
};
const RESERVATION: CherryPlanOffers = {
    audience: 'reservation', options: { '1m': option('reservation', 4900), '6m': option('reservation_6m', 27000) },
};
// From 12-11 the list price is sold: nothing to strike through, no discount badge.
const REGULAR: CherryPlanOffers = {
    audience: 'earlybird', options: { '1m': option('regular_monthly', 10000), '6m': option('regular_6m', 60000) },
};
const TARGET = { id: '33333333-3333-4333-8333-333333333333', username: 'maru.onair_', imagePath: null };

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function render(offers: CherryPlanOffers, onOffersChanged = vi.fn(), initialTerm: '1m' | '6m' = '6m') {
    act(() => root.render(<CherryPlanCard offers={offers} initialTerm={initialTerm} target={TARGET} email={null} onOffersChanged={onOffersChanged} />));
    return onOffersChanged;
}
const text = () => container.textContent ?? '';
const button = (label: string) => {
    const buttons = [...container.querySelectorAll('button')];
    return (buttons.find(item => item.textContent?.trim() === label) ?? buttons.find(item => item.textContent?.includes(label)))!;
};
const priceBlock = () => container.querySelector('.chp-price-block')?.textContent ?? '';

describe('cherry plan card', () => {
    it('opens only the signed-in monthly KakaoPay quote and registers at zero before charging', async () => {
        const kakaoPay = { baseKrw: 10000, firstKrw: 5900, unitKrw: 20, included: 10, capKrw: 12000 };
        const requestPay = vi.fn();
        vi.stubGlobal('AUTHNICE', { requestPay });
        fetchMock.mockResolvedValue({ status: 200, json: async () => ({
            outcome: 'ready', provider: 'nicepay', clientId: 'test', registration: 'registration', mallUserId: 'buyer', amountKrw: 5900,
        }) });
        render({ ...REGULAR, options: { ...REGULAR.options, '1m': { ...REGULAR.options['1m'], kakaoPay } } });
        expect(text()).not.toContain('카카오페이');
        act(() => button('1개월').click());
        expect(text()).toContain('최대 12,000원');
        act(() => button('카카오페이 정기결제').click());
        expect(fetchMock).not.toHaveBeenCalled();
        act(() => (container.querySelector('#chp-all') as HTMLInputElement).click());
        await act(async () => button('카카오페이 정기결제').click());
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ kakaoPay, expectedAmountKrw: 10000 });
        expect(requestPay).toHaveBeenCalledWith(expect.objectContaining({
            orderId: 'registration', method: 'kakaopay', amount: 0, isBill: 'Y', mallUserId: 'buyer',
        }));
        vi.unstubAllGlobals();
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    });

    it('shows the list-price plans without a discount', () => {
        render(REGULAR);
        expect(text()).not.toContain('할인');
        expect(container.querySelector('del')).toBeNull();
        expect(priceBlock()).toContain('월 10,000원');
        act(() => button('1개월').click());
        expect(text()).not.toContain('할인');
        expect(priceBlock()).toContain('월 10,000원');
    });

    it('shows the six-month early-bird plan per month, leaving the charge to the Groble checkout', () => {
        render(EARLYBIRD);
        expect(text()).toContain('새 맞팔 알림을 시작할게요');
        expect(priceBlock()).toContain('월 10,000원');
        expect(priceBlock()).toContain('35% 할인');
        expect(priceBlock()).toContain('6,500');
        expect(priceBlock()).toContain('하루 약 214원');
        expect(priceBlock()).not.toContain('39,000');
        expect(text()).not.toContain('자동 결제');
        expect(text()).toContain('[필수] 이용약관 동의');
        expect(text()).toContain('[필수] 이용 전 확인 사항');
        expect(text()).toContain('이용 중 거부 사실을 알게 되면 모니터링을 중단해야 해요.');
        expect(text()).not.toContain('결제 조건');
        expect(text()).not.toContain('스토킹');
        expect(text()).toContain('추천');
        expect(text()).not.toContain('매일 아침');
        // Alimtalk from the start (owner, 2026-12-10): no December texts notice.
        expect(text()).toContain('새 맞팔이 생기면 카카오 알림톡으로 바로 알림');
        expect(text()).not.toContain('문자');
        expect(button('체리 시작하기').getAttribute('aria-disabled')).toBe('true');
    });

    it('switches to the one-month plan without a daily figure', () => {
        render(EARLYBIRD);
        act(() => button('1개월').click());
        expect(priceBlock()).toContain('7,900');
        expect(priceBlock()).toContain('21% 할인');
        expect(priceBlock()).not.toContain('하루 약');
        expect(text()).not.toContain('자동 결제');
        expect(button('체리 시작하기')).toBeTruthy();
    });

    it('shows the reservation plans without a payment-terms line and no number link', () => {
        render(RESERVATION);
        expect(text()).toContain('사전예약 전용 혜택가로');
        expect(text()).toContain('지금 시작할 수 있어요');
        expect(priceBlock()).toContain('55% 할인');
        expect(priceBlock()).toContain('하루 약 148원');
        expect(text()).not.toContain('자동 결제');
        expect(text()).not.toContain('2027년 11월 30일까지 시작 가능');
        expect(text()).toContain('앞으로 추가될 기능을 누구보다 먼저 이용');
        expect(text()).not.toContain('예약한 번호로 혜택가 받기');
        act(() => button('1개월').click());
        expect(priceBlock()).toContain('51% 할인');
        // The tabs already say the term; the card carries no extra plan-name or VAT line.
        expect(text()).not.toContain('사전예약 회원가');
        expect(text()).not.toContain('부가세 포함');
    });

    it('sends the picked plan, the price shown, and all three consents', async () => {
        fetchMock.mockResolvedValue({ status: 200, json: async () => ({ outcome: 'sales_closed' }) });
        render(EARLYBIRD);
        act(() => (container.querySelector('#chp-all') as HTMLInputElement).click());
        expect(button('체리 시작하기').getAttribute('aria-disabled')).toBe('false');
        await act(async () => button('체리 시작하기').click());
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('/api/cherry/checkout');
        expect(JSON.parse(String(init.body))).toEqual({
            targetCheckId: TARGET.id, offerCode: 'earlybird_6m', expectedAmountKrw: 39000, termsVersion: 'cherry-2026-12-v4',
            consents: { terms: true, privacy: true, restriction: true },
        });
        expect(text()).toContain('지금은 신규 등록을 받지 않고 있어요.');
    });

    it('records the checkout start and, before leaving for the card window, its hand-off', async () => {
        analytics.track.mockReset();
        analytics.flush.mockClear();
        fetchMock.mockResolvedValue({ status: 200, json: async () => ({ outcome: 'ready', provider: 'toss', clientKey: 'ck', customerKey: 'cu' }) });
        act(() => root.render(<CherryPlanCard offers={EARLYBIRD} initialTerm="6m" target={TARGET} email={null} onOffersChanged={vi.fn()} concept="crush" />));
        act(() => (container.querySelector('#chp-all') as HTMLInputElement).click());
        await act(async () => button('체리 시작하기').click());
        const properties = { concept: 'crush', cherry_term: '6m', amount_krw: 39000 };
        const funnel = analytics.track.mock.calls.filter(([name]) => String(name).startsWith('cherry_checkout_'));
        expect(funnel).toEqual([
            ['cherry_checkout_started', { ...properties, resumed: false }],
            ['cherry_checkout_redirected', { ...properties, payment_provider: 'toss' }],
        ]);
        expect(analytics.track).toHaveBeenCalledWith('cherry_plan_consent_changed', {
            concept: 'crush', signed_in: true, consent: 'all', checked: true, consents_ready: true,
        });
        expect(analytics.track).toHaveBeenCalledWith('cherry_pay_clicked', {
            concept: 'crush', signed_in: true, cherry_term: '6m', amount_krw: 39000, consents_ready: true,
        });
        expect(analytics.flush.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(openTossBilling).mock.invocationCallOrder[0]);
    });

    it('still takes a checkout from a card opened before the consent wording changed', () => {
        const body = (termsVersion: string) => ({
            targetCheckId: TARGET.id, offerCode: 'earlybird_6m', expectedAmountKrw: 39000, termsVersion,
            consents: { terms: true, privacy: true, restriction: true },
        });
        expect(checkoutRequestSchema.safeParse(body('cherry-2026-12-v4')).success).toBe(true);
        expect(checkoutRequestSchema.safeParse(body('cherry-2026-12-v3')).success).toBe(true);
        expect(checkoutRequestSchema.safeParse(body('cherry-2026-12-v2')).success).toBe(true);
        expect(checkoutRequestSchema.safeParse(body('cherry-2026-12-v1')).success).toBe(true);
        expect(checkoutRequestSchema.safeParse(body('cherry-2026-11-v0')).success).toBe(false);
    });

    it('links a reservation by number and reloads the offers when it is claimed', async () => {
        const changed = render(EARLYBIRD);
        act(() => button('예약한 번호로 혜택가 받기').click());
        const input = container.querySelector('input[type="tel"]') as HTMLInputElement;
        const type = (value: string) => act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        type('010-5555-6666');
        fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ outcome: 'in_use' }) });
        await act(async () => button('혜택가 받기').click());
        expect(text()).toContain('이미 사용된 번호예요');
        expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ phone: '010-5555-6666' });
        fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ outcome: 'not_found' }) });
        await act(async () => button('혜택가 받기').click());
        expect(text()).toContain('예약한 번호를 찾지 못했어요. 번호를 다시 확인해 주세요.');
        fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ outcome: 'claimed' }) });
        await act(async () => button('혜택가 받기').click());
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it('answers a tap before the consents with what is missing, and starts nothing', async () => {
        analytics.track.mockReset();
        render(EARLYBIRD);
        await act(async () => button('체리 시작하기').click());
        expect(text()).toContain('필수 항목에 모두 동의해 주세요.');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(analytics.track).toHaveBeenCalledWith('cherry_pay_clicked', {
            signed_in: true, cherry_term: '6m', amount_krw: 39000, consents_ready: false,
        });
    });

    describe('signed out', () => {
        beforeEach(() => window.sessionStorage.clear());

        function renderVisitor(offers: CherryPlanOffers, onSignIn = vi.fn()) {
            act(() => root.render(<CherryPlanCard offers={offers} initialTerm="6m" target={TARGET} email={null}
                onOffersChanged={vi.fn()} signedIn={false} onSignIn={onSignIn} />));
            return onSignIn;
        }

        it('shows the whole card and asks for Kakao login only at 체리 시작하기, keeping the start for after it', async () => {
            const onSignIn = renderVisitor(EARLYBIRD);
            expect(priceBlock()).toContain('6,500');
            act(() => (container.querySelector('#chp-all') as HTMLInputElement).click());
            await act(async () => button('체리 시작하기').click());
            expect(onSignIn).toHaveBeenCalledWith('pay', '6m');
            expect(fetchMock).not.toHaveBeenCalled();
            expect(JSON.parse(window.sessionStorage.getItem('cherry_pending_pay')!)).toMatchObject({
                checkId: TARGET.id, term: '6m', code: 'earlybird_6m', priceKrw: 39000, termsVersion: 'cherry-2026-12-v4',
            });
        });

        it('sends the reservation link to login, since linking a reservation needs a member', () => {
            const onSignIn = renderVisitor(EARLYBIRD);
            act(() => button('예약한 번호로 혜택가 받기').click());
            expect(onSignIn).toHaveBeenCalledWith('reservation', '6m');
            expect(container.querySelector('#chp-resv-phone')).toBeNull();
        });

        it('goes on with the waiting start after login, on the same plan and consents', async () => {
            fetchMock.mockResolvedValue({ status: 200, json: async () => ({ outcome: 'sales_closed' }) });
            window.sessionStorage.setItem('cherry_pending_pay', JSON.stringify({
                checkId: TARGET.id, term: '1m', code: 'earlybird_monthly', priceKrw: 7900, termsVersion: 'cherry-2026-12-v4', at: Date.now(),
            }));
            analytics.track.mockReset();
            await act(async () => root.render(<CherryPlanCard offers={EARLYBIRD} initialTerm="1m" target={TARGET} email={null} onOffersChanged={vi.fn()} />));
            const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('/api/cherry/checkout');
            expect(JSON.parse(String(init.body))).toMatchObject({
                offerCode: 'earlybird_monthly', expectedAmountKrw: 7900, consents: { terms: true, privacy: true, restriction: true },
            });
            expect(analytics.track).toHaveBeenCalledWith('cherry_pay_resumed', { cherry_term: '1m', resume_outcome: 'continued' });
            expect(analytics.track).toHaveBeenCalledWith('cherry_checkout_started', { cherry_term: '1m', amount_krw: 7900, resumed: true });
            expect(window.sessionStorage.getItem('cherry_pending_pay')).toBeNull();
        });

        it('shows a reservation price found at login instead of charging it unseen', async () => {
            window.sessionStorage.setItem('cherry_pending_pay', JSON.stringify({
                checkId: TARGET.id, term: '6m', code: 'earlybird_6m', priceKrw: 39000, termsVersion: 'cherry-2026-12-v4', at: Date.now(),
            }));
            await act(async () => root.render(<CherryPlanCard offers={RESERVATION} initialTerm="6m" target={TARGET} email={null} onOffersChanged={vi.fn()} />));
            expect(fetchMock).not.toHaveBeenCalled();
            expect(text()).toContain('사전예약 혜택가가 적용됐어요');
            expect(priceBlock()).toContain('4,500');
            expect(button('체리 시작하기').getAttribute('aria-disabled')).toBe('false');
        });

        it('drops the saved start when the visitor changes the card or logs in for the reservation', async () => {
            renderVisitor(EARLYBIRD);
            act(() => (container.querySelector('#chp-all') as HTMLInputElement).click());
            await act(async () => button('체리 시작하기').click());
            expect(window.sessionStorage.getItem('cherry_pending_pay')).not.toBeNull();
            act(() => (container.querySelector('#chp-terms') as HTMLInputElement).click());
            expect(window.sessionStorage.getItem('cherry_pending_pay')).toBeNull();

            act(() => (container.querySelector('#chp-terms') as HTMLInputElement).click());
            await act(async () => button('체리 시작하기').click());
            act(() => button('1개월').click());
            expect(window.sessionStorage.getItem('cherry_pending_pay')).toBeNull();

            await act(async () => button('체리 시작하기').click());
            act(() => button('예약한 번호로 혜택가 받기').click());
            expect(window.sessionStorage.getItem('cherry_pending_pay')).toBeNull();
        });

        it('does not go on with a start saved for another term than the one login came back on', async () => {
            window.sessionStorage.setItem('cherry_pending_pay', JSON.stringify({
                checkId: TARGET.id, term: '1m', code: 'earlybird_monthly', priceKrw: 7900, termsVersion: 'cherry-2026-12-v4', at: Date.now(),
            }));
            await act(async () => root.render(<CherryPlanCard offers={EARLYBIRD} initialTerm="6m" target={TARGET} email={null} onOffersChanged={vi.fn()} />));
            expect(fetchMock).not.toHaveBeenCalled();
            expect(button('체리 시작하기').getAttribute('aria-disabled')).toBe('true');
        });

        it('keeps the start through a second login for the phone number', async () => {
            fetchMock.mockResolvedValue({ status: 200, json: async () => ({ outcome: 'phone_required' }) });
            render(EARLYBIRD);
            act(() => (container.querySelector('#chp-all') as HTMLInputElement).click());
            await act(async () => button('체리 시작하기').click());
            expect(text()).toContain('카카오로 다시 로그인하고 전화번호 제공에 동의해 주세요');
            expect(JSON.parse(window.sessionStorage.getItem('cherry_pending_pay')!)).toMatchObject({ term: '6m', code: 'earlybird_6m' });
        });

        it('ignores a waiting start for another lookup or an old one', async () => {
            window.sessionStorage.setItem('cherry_pending_pay', JSON.stringify({
                checkId: TARGET.id, term: '6m', code: 'earlybird_6m', priceKrw: 39000, termsVersion: 'cherry-2026-12-v4', at: Date.now() - 31 * 60_000,
            }));
            await act(async () => root.render(<CherryPlanCard offers={EARLYBIRD} initialTerm="6m" target={TARGET} email={null} onOffersChanged={vi.fn()} />));
            expect(fetchMock).not.toHaveBeenCalled();
            expect(button('체리 시작하기').getAttribute('aria-disabled')).toBe('true');
        });
    });
});

describe('cherry start button deadline', () => {
    afterEach(() => vi.useRealTimers());

    const at = (iso: string) => vi.useFakeTimers({ now: Date.parse(iso), toFake: ['Date'] });

    it('counts down to the registration deadline under the label, to the millisecond', () => {
        at('2026-12-10T12:00:00+09:00');
        render(EARLYBIRD);
        const start = button('체리 시작하기');
        expect(start.querySelector('.chp-start-label')?.textContent).toBe('체리 시작하기');
        expect(start.querySelector('.chp-start-timer')?.textContent).toBe('신규 등록 마감까지 02:00:00.000');
        // The bar over the card says the same (owner, 2026-12-11), to the second.
        expect(container.querySelector('.chp-timer')?.textContent).toBe('신규 등록 마감까지02:00:00');
        // The changing digits stay out of the button's spoken name.
        expect(start.querySelector('.chp-start-timer')?.getAttribute('aria-hidden')).toBe('true');
    });

    it('leaves the milliseconds out when the visitor asks for less motion', () => {
        at('2026-12-10T12:00:00+09:00');
        vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce') }));
        try {
            render(EARLYBIRD);
            expect(button('체리 시작하기').querySelector('.chp-start-timer')?.textContent).toBe('신규 등록 마감까지 02:00:00');
        } finally {
            vi.unstubAllGlobals();
            vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
            vi.stubGlobal('fetch', fetchMock);
        }
    });

    it('moves on to the next day once 14:00 KST passes, with no end', () => {
        at('2026-12-11T15:00:00+09:00');
        render(EARLYBIRD);
        expect(button('체리 시작하기').querySelector('.chp-start-timer')?.textContent).toBe('신규 등록 마감까지 23:00:00.000');
        expect(container.querySelector('.chp-timer')?.textContent).toBe('신규 등록 마감까지23:00:00');
        act(() => root.unmount());
        root = createRoot(container);
        vi.setSystemTime(Date.parse('2027-01-02T13:00:00+09:00'));
        render(REGULAR);
        expect(button('체리 시작하기').querySelector('.chp-start-timer')?.textContent).toBe('신규 등록 마감까지 01:00:00.000');
    });
});
