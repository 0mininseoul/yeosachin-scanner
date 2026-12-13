/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
    result: null as null | { onNotify: () => void; subject: string; reservationVerified: boolean },
    sheet: null as null | { open: boolean; redirectTo: string; onClose: () => void },
    card: null as null | { initialTerm: string; signedIn?: boolean; onSignIn?: (reason: 'pay' | 'reservation', term: '1m' | '6m') => void },
}));

const tracked = vi.hoisted(() => ({ event: vi.fn(), once: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const requestBillingAuth = vi.fn<(input: { failUrl: string }) => Promise<undefined>>(async () => undefined);
vi.mock('@/lib/services/toss/browser', () => ({ loadToss: async () => () => ({ payment: () => ({ requestBillingAuth }) }) }));
vi.mock('@/lib/services/analytics', async original => ({
    ...await original<typeof import('@/lib/services/analytics')>(), trackEvent: tracked.event,
}));
vi.mock('@/lib/services/cherry-funnel-analytics', async original => ({
    ...await original<typeof import('@/lib/services/cherry-funnel-analytics')>(), trackCherryOnce: tracked.once,
}));
vi.mock('@/components/cherry/target-result', () => ({
    CherryTargetResult: (props: { onNotify: () => void; subject: string; reservationVerified: boolean }) => {
        seen.result = props;
        return <p>result</p>;
    },
    CherryGenderConfirm: (props: { subject: string; onConfirm: () => void; onReject: () => void }) => <div>
        <p>{props.subject}이 맞나요?</p>
        <button type="button" onClick={props.onConfirm}>yes</button>
        <button type="button" onClick={props.onReject}>no</button>
    </div>,
}));
vi.mock('@/components/cherry/login-sheet', () => ({
    CherryLoginSheet: (props: { open: boolean; redirectTo: string; onClose: () => void }) => {
        seen.sheet = props;
        return props.open ? <p>login sheet</p> : null;
    },
}));
vi.mock('@/components/cherry/plan-card', () => ({
    CherryPlanCard: (props: { initialTerm: string; signedIn?: boolean; onSignIn?: (reason: 'pay' | 'reservation', term: '1m' | '6m') => void }) => {
        seen.card = props;
        return <p>plan card</p>;
    },
}));

import { CherryStartFlow } from '@/components/cherry/start-flow';
import { openTossBilling } from '@/components/cherry/toss-billing';
import { cherryInitialTerm, cherryStartPage, cherryStartPageRecord, cherryStartPath, cherryStartSubject, cherryTypedHandle } from '@/components/cherry/start-flow-state';
import { planPricing, type CherryPlanOffers, type CherryPlanOption } from '@/lib/services/cherry/plan-pricing';

const CHECK = '33333333-3333-4333-8333-333333333333';
const option = (code: CherryPlanOption['code'], priceKrw: number): CherryPlanOption => {
    const term = code.endsWith('6m') ? '6m' : '1m';
    return { code, term, priceKrw, ...planPricing(priceKrw, term === '6m' ? 6 : 1) };
};
const OFFERS: CherryPlanOffers = {
    audience: 'earlybird', options: { '1m': option('earlybird_monthly', 7900), '6m': option('earlybird_6m', 39000) },
};
const RESERVATION: CherryPlanOffers = {
    audience: 'reservation', options: { '1m': option('reservation', 4900), '6m': option('reservation_6m', 27000) },
};
/** This browser got the gift coupon `minutesAgo` minutes ago (gift-coupon.ts). */
const giveCoupon = (minutesAgo: number) =>
    window.localStorage.setItem('cherry-gift-coupon', JSON.stringify({ startedAt: Date.now() - minutesAgo * 60_000 }));
const VIEW = {
    id: CHECK, status: 'done', result: 'ok', username: 'maru.onair_', fullName: '마루', followersCount: 412,
    followingCount: 388, postsCount: 52, imagePath: null, isPrivate: false, analysis: null,
};

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', fetchMock);
    window.scrollTo = vi.fn();
    fetchMock.mockReset();
    tracked.event.mockReset();
    tracked.once.mockReset();
    seen.result = null;
    seen.sheet = null;
    seen.card = null;
    // The gift box has its own tests below; elsewhere this browser already used its coupon.
    window.localStorage.clear();
    giveCoupon(20);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.history.replaceState(null, '', '/');
});

type Props = Parameters<typeof CherryStartFlow>[0];
async function render(overrides: Partial<Props> = {}) {
    const props: Props = {
        signedIn: false, salesOpen: true, offers: OFFERS, email: null, initialCheckId: CHECK, initialUsername: null,
        initialStep: null, initialTerm: '6m', paymentFailed: false, subject: '남친', ...overrides,
    };
    await act(async () => root.render(<CherryStartFlow {...props} />));
    // Let the first poll settle.
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
const text = () => container.textContent ?? '';

describe('"남친이 맞나요?" before the result', () => {
    const ASKING = { ...VIEW, askGender: true };
    const answers = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
        .map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))]);
    const click = (label: string) => act(() => [...container.querySelectorAll('button')].find(item => item.textContent === label)!.click());

    it('asks in the wording of the page, and a yes opens the result', async () => {
        fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'POST' ? json({ recorded: true }) : json(ASKING));
        await render({ subject: '짝남' });
        expect(text()).toContain('짝남이 맞나요?');
        expect(seen.result).toBeNull();
        expect(tracked.once).toHaveBeenCalledWith('cherry_gender_confirm_shown', CHECK, { concept: 'crush' });
        click('yes');
        expect(text()).toBe('result');
        expect(answers()).toEqual([[`/api/cherry/target-checks/${CHECK}`, { genderAnswer: 'confirmed' }]]);
        expect(tracked.event).toHaveBeenCalledWith('cherry_gender_confirm_answered', { concept: 'crush', gender_answer: 'confirmed' });
    });

    it('sends a no back to the ID input and records it', async () => {
        fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'POST' ? json({ recorded: true }) : json(ASKING));
        await render();
        click('no');
        expect(container.querySelector('input[name="username"]')).not.toBeNull();
        expect(seen.result).toBeNull();
        expect(answers()).toEqual([[`/api/cherry/target-checks/${CHECK}`, { genderAnswer: 'rejected' }]]);
    });

    it('does not ask on the way back to the card, nor of an account the AI did not doubt', async () => {
        fetchMock.mockResolvedValue(json(ASKING));
        await render({ signedIn: true, initialStep: 'plan' });
        expect(text()).toContain('plan card');
        act(() => root.unmount());
        root = createRoot(container);
        fetchMock.mockResolvedValue(json(VIEW));
        await render();
        expect(text()).toBe('result');
        expect(tracked.once).not.toHaveBeenCalledWith('cherry_gender_confirm_shown', expect.anything(), expect.anything());
    });
});

describe('cherry start flow', () => {
    it('sends an expired check back to the ID input, even on the way to the card', async () => {
        fetchMock.mockResolvedValue(json({ error: 'not_found' }, 404));
        window.history.replaceState(null, '', `/cherry/start?check=${CHECK}&step=plan`);
        await render({ signedIn: true, initialStep: 'plan' });
        expect(text()).toContain('계정 확인 시간이 지났어요. 아이디를 다시 입력해 주세요.');
        expect(container.querySelector('input[name="username"]')).not.toBeNull();
        expect(text()).toContain('팔로워와 팔로잉을 합쳐 2,000명까지 확인해요.');
        expect(window.location.search).toBe('');
    });

    it('shows a too-large account as a result, not as an error on the ID input', async () => {
        fetchMock.mockResolvedValue(json({ ...VIEW, result: 'too_large', followersCount: 1240, followingCount: 612 }));
        await render();
        expect(text()).toContain('result');
        expect(container.querySelector('input[name="username"]')).toBeNull();
    });

    it('shows a signed-out visitor the card first, and Kakao login only when the card asks for it', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render();
        expect(text()).toContain('result');
        act(() => seen.result!.onNotify());
        expect(text()).toContain('plan card');
        expect(text()).not.toContain('login sheet');
        expect(seen.card).toMatchObject({ signedIn: false });
        act(() => seen.card!.onSignIn!('pay', '6m'));
        expect(text()).toContain('login sheet');
        expect(seen.sheet).toMatchObject({ open: true, redirectTo: `/cherry/start?check=${CHECK}&step=plan&plan=6m` });
        expect(tracked.event).toHaveBeenCalledWith('cherry_login_sheet_opened', { concept: 'bf', reason: 'pay' });
        // Closing the login drops the start saved for it.
        window.sessionStorage.setItem('cherry_pending_pay', '{}');
        act(() => seen.sheet!.onClose());
        expect(window.sessionStorage.getItem('cherry_pending_pay')).toBeNull();
        expect(text()).not.toContain('login sheet');
    });

    it('brings login back to the card on the term it was showing, keeping the link’s wording', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        window.history.replaceState(null, '', `/cherry/start?check=${CHECK}&plan=6m&v=ex`);
        await render();
        act(() => seen.result!.onNotify());
        act(() => seen.card!.onSignIn!('pay', '1m'));
        expect(seen.sheet!.redirectTo).toBe(`/cherry/start?check=${CHECK}&step=plan&v=ex&plan=1m`);
    });

    it('returns a signed-out reload of the card to the card', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ initialStep: 'plan' });
        expect(text()).toContain('plan card');
        expect(seen.card).toMatchObject({ signedIn: false });
    });

    it('shows the card right away for a signed-in member', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true, initialTerm: '1m' });
        act(() => seen.result!.onNotify());
        expect(text()).toContain('plan card');
        expect(seen.card).toMatchObject({ initialTerm: '1m' });
        expect(window.location.search).toBe(`?check=${CHECK}&step=plan`);
    });

    it('returns from Kakao login straight to the card', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true, initialStep: 'plan' });
        expect(text()).toContain('plan card');
        expect(seen.result).toBeNull();
    });

    it('passes the reservation check to the result screen', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true, offers: { ...OFFERS, audience: 'reservation' } });
        expect(seen.result).toMatchObject({ reservationVerified: true, subject: '남친' });
    });

    it('offers a retry and a way back when the card’s plans did not load', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true, initialStep: 'plan', offers: null });
        expect(text()).toContain('요금 정보를 불러오지 못했어요');
        expect(text()).toContain('다시 시도하기');
        expect(text()).toContain('다른 계정 확인하기');
    });

    it('lets the card go back to the ID input', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        window.history.replaceState(null, '', `/cherry/start?check=${CHECK}&step=plan&plan=monthly`);
        await render({ signedIn: true, initialStep: 'plan' });
        const again = [...container.querySelectorAll('button')].find(item => item.textContent === '다른 계정 확인하기')!;
        act(() => again.click());
        expect(container.querySelector('input[name="username"]')).not.toBeNull();
        expect(window.location.search).toBe('?plan=monthly');
    });

    it('drops the landing’s ID from the address when the check cannot start', async () => {
        fetchMock.mockResolvedValue(json({ error: 'rate_limited' }, 429));
        window.history.replaceState(null, '', '/cherry/start?username=maru.onair_&v=ex');
        await render({ initialCheckId: null, initialUsername: 'maru.onair_', subject: '전남친' });
        expect(text()).toContain('오늘 확인할 수 있는 횟수를 모두 썼어요');
        expect(window.location.search).toBe('?v=ex');
    });

    it('starts the check from the landing’s ID without a second tap', async () => {
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => init?.method === 'POST'
            ? json({ id: CHECK })
            : json({ ...VIEW, status: 'pending', result: null }));
        window.history.replaceState(null, '', '/cherry/start?username=maru.onair_&concept=crush');
        await render({ initialCheckId: null, initialUsername: 'maru.onair_', subject: '짝남' });
        expect(fetchMock).toHaveBeenCalledWith('/api/cherry/target-checks', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ username: 'maru.onair_' }),
        }));
        expect(text()).toContain('프로필을 확인하고 있어요');
        expect(text()).toContain('@maru.onair_');
        expect(window.location.search).toBe(`?check=${CHECK}&concept=crush`);
    });
});

describe('cherry start funnel events', () => {
    it('records the hand-off lookup, its result, the notify tap and the card under the page the visitor saw', async () => {
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => init?.method === 'POST' ? json({ id: CHECK }) : json(VIEW));
        window.history.replaceState(null, '', '/cherry/start?username=maru.onair_&concept=crush');
        await render({ initialCheckId: null, initialUsername: 'maru.onair_', subject: '짝남', signedIn: true });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(tracked.once).toHaveBeenCalledWith('cherry_lookup_started', CHECK, { concept: 'crush', trigger: 'landing' });
        expect(tracked.once).toHaveBeenCalledWith('cherry_lookup_completed', CHECK, { concept: 'crush', lookup_result: 'ok' });
        act(() => seen.result!.onNotify());
        expect(tracked.event).toHaveBeenCalledWith('cherry_notify_clicked', { concept: 'crush', signed_in: true });
        expect(tracked.once).toHaveBeenCalledWith('cherry_plan_viewed', CHECK, { concept: 'crush', signed_in: true, cherry_gift: 'expired' });
    });

    it('counts a lookup that could not start as a finished one with its reason', async () => {
        fetchMock.mockResolvedValue(json({ error: 'rate_limited' }, 429));
        await render({ initialCheckId: null, initialUsername: 'maru.onair_', subject: '전남친' });
        expect(tracked.event).toHaveBeenCalledWith('cherry_lookup_completed', { concept: 'ex', lookup_result: 'limited' });
        expect(tracked.once).not.toHaveBeenCalledWith('cherry_lookup_started', expect.anything(), expect.anything());
    });

    it('does not count the card while new registrations are closed', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true, initialStep: 'plan', salesOpen: false });
        expect(text()).toContain('지금은 신규 등록을 받지 않고 있어요');
        expect(tracked.once).not.toHaveBeenCalledWith('cherry_plan_viewed', expect.anything(), expect.anything());
    });

    it('marks an expired check once, by its ID', async () => {
        fetchMock.mockResolvedValue(json({ error: 'not_found' }, 404));
        await render();
        expect(tracked.once).toHaveBeenCalledWith('cherry_lookup_completed', CHECK, { concept: 'bf', lookup_result: 'expired' });
    });
});

describe('cherry gift box', () => {
    beforeEach(() => window.localStorage.clear());
    const claim = () => [...container.querySelectorAll('button')].find(item => item.textContent === '할인 쿠폰 받기')!;

    it('opens the box at the first notify tap of this browser, then the card once its coupon is taken', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true });
        act(() => seen.result!.onNotify());
        expect(text()).not.toContain('plan card');
        expect(container.querySelector('[role="dialog"]')?.textContent).toContain('최대 35% 할인 쿠폰이도착했어요');
        // Just the one figure (owner, 2026-12-13): no per-plan rates, no ticket header.
        expect(container.querySelector('[role="dialog"]')?.textContent).toContain('체리 얼리버드 구독 특별 혜택');
        expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain('1개월');
        expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain('단 한 번');
        expect(container.querySelector('.chg-timer')?.textContent).toMatch(/^혜택 종료까지 1[45]:\d\d\.\d{3}$/);
        expect(tracked.event).toHaveBeenCalledWith('cherry_gift_shown', { concept: 'bf', signed_in: true });
        const started = JSON.parse(window.localStorage.getItem('cherry-gift-coupon')!).startedAt as number;
        expect(Date.now() - started).toBeLessThan(5_000);

        const dialog = container.querySelector('[role="dialog"]');
        act(() => claim().click());
        expect(text()).toContain('plan card');
        // The same box stays over the card to fly its clock up (a new one would start the show again).
        expect(container.querySelector('[role="dialog"]')).toBe(dialog);
        expect(window.location.search).toBe(`?check=${CHECK}&step=plan`);
        expect(tracked.event).toHaveBeenCalledWith('cherry_gift_claimed', { concept: 'bf', signed_in: true });
        expect(tracked.once).toHaveBeenCalledWith('cherry_plan_viewed', CHECK, { concept: 'bf', signed_in: true, cherry_gift: 'active' });
        // With no bar to fly to, the box closes on the next frames.
        await vi.waitFor(() => expect(container.querySelector('[role="dialog"]')).toBeNull());
    });

    it('gives the coupon once per browser: another lookup goes straight to the card on the same clock', async () => {
        giveCoupon(3);
        const given = window.localStorage.getItem('cherry-gift-coupon');
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true });
        act(() => seen.result!.onNotify());
        expect(text()).toContain('plan card');
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(tracked.event).not.toHaveBeenCalledWith('cherry_gift_shown', expect.anything());
        expect(window.localStorage.getItem('cherry-gift-coupon')).toBe(given);
    });

    it('has no coupon for a reservation price', async () => {
        fetchMock.mockResolvedValue(json(VIEW));
        await render({ signedIn: true, offers: RESERVATION });
        act(() => seen.result!.onNotify());
        expect(text()).toContain('plan card');
        expect(window.localStorage.getItem('cherry-gift-coupon')).toBeNull();
    });
});

describe('cherry start choices', () => {
    it('opens the card on one month unless the link asks for six', () => {
        expect(cherryInitialTerm('monthly')).toBe('1m');
        expect(cherryInitialTerm(null)).toBe('1m');
        expect(cherryInitialTerm('anything')).toBe('1m');
        expect(cherryInitialTerm('6months')).toBe('6m');
        expect(cherryInitialTerm('6m')).toBe('6m');
    });

    it('words the screens from the link, then the concept, then the cookie', () => {
        expect(cherryStartSubject({})).toBe('남친');
        expect(cherryStartSubject({ variant: 'ex', concept: 'crush', cookieVariant: 'bf' })).toBe('전남친');
        expect(cherryStartSubject({ variant: 'nope', concept: 'crush', cookieVariant: 'ex' })).toBe('짝남');
        expect(cherryStartSubject({ cookieVariant: 'ex' })).toBe('전남친');
        expect(cherryStartSubject({ concept: 'toString' })).toBe('남친');
        // What the start screen records for the member's texts: only a visit that says something.
        expect(cherryStartPage({ concept: 'ex' })).toBe('ex');
        expect(cherryStartPage({ variant: 'crush', concept: 'ex' })).toBe('crush');
        expect(cherryStartPage({ concept: 'toString' })).toBeNull();
        expect(cherryStartPage({})).toBeNull();
        // A page the URL names replaces an earlier record; the ad cookie alone only fills a blank.
        expect(cherryStartPageRecord({ concept: 'ex', cookieVariant: 'bf' })).toEqual({ page: 'ex', overwrite: true });
        expect(cherryStartPageRecord({ variant: 'crush' })).toEqual({ page: 'crush', overwrite: true });
        expect(cherryStartPageRecord({ cookieVariant: 'bf' })).toEqual({ page: 'bf', overwrite: false });
        expect(cherryStartPageRecord({ concept: 'toString' })).toBeNull();
    });

    it('brings a failed card back to the wording it left from', async () => {
        window.history.replaceState(null, '', '/cherry/start?check=c1&concept=ex&plan=monthly&username=x');
        await openTossBilling({ clientKey: 'ck', customerKey: 'cu', email: null, checkId: 'c1' });
        expect(requestBillingAuth.mock.calls[0][0].failUrl)
            .toBe(`${window.location.origin}/cherry/start?check=c1&concept=ex&plan=monthly&pay=failed`);
        window.history.replaceState(null, '', '/');
    });

    it('never carries the landing ID into a start address', () => {
        const from = new URLSearchParams('username=maru&v=crush&plan=monthly&utm_source=meta');
        expect(cherryStartPath(CHECK, 'plan', from)).toBe(`/cherry/start?check=${CHECK}&step=plan&v=crush&plan=monthly`);
        expect(cherryStartPath(null, 'plan', from)).toBe('/cherry/start?v=crush&plan=monthly');
        expect(cherryStartPath(null, null)).toBe('/cherry/start');
    });

    it('shows a typed ID or profile link as a bare handle while checking', () => {
        expect(cherryTypedHandle(' @@maru.onair_ ')).toBe('maru.onair_');
        expect(cherryTypedHandle('https://www.instagram.com/maru.onair_/?hl=ko')).toBe('maru.onair_');
        expect(cherryTypedHandle('@')).toBeNull();
    });
});
