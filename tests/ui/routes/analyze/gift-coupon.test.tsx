// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PLAN_PRICING_VERSION } from '@/lib/domain/analysis/plan-catalog';

// The 판독기 gift coupon (owner, 2026-12-13): the first plan screen of a browser comes in a gift box
// with "최대 70%" off for 10 minutes (20 until 2026-12-16); later ones open on the same clock, and once it is over the
// plans show list prices with no early-bird bar.

const PREFLIGHT_ID = '10000000-0000-4000-8000-000000000001';
const STORAGE_KEY = 'earlybird-gift-coupon';
const h = vi.hoisted(() => ({
    router: { replace: vi.fn(), push: vi.fn() },
    flow: null as unknown,
    track: vi.fn(),
    frames: [] as FrameRequestCallback[],
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: '123e4567-e89b-42d3-a456-426614174005' }, loading: false }) }));
vi.mock('next/navigation', () => ({ useRouter: () => h.router, useSearchParams: () => new URLSearchParams() }));
vi.mock('@/hooks/useAnalysisV2Preflight', () => ({ useAnalysisV2Preflight: () => h.flow }));
vi.mock('@/hooks/useHydrationSafePlanQuery', () => ({
    useHydrationSafePlanQuery: () => null,
    HydrationSafePlanQueryObserver: () => null,
}));
vi.mock('@/components/earlybird-plan-countdown', () => ({
    useEarlybirdPromotionActive: () => true,
    EarlybirdPlanCountdown: () => <p>얼리버드 할인 종료까지</p>,
}));
vi.mock('@/components/precheckout-immersive', () => ({
    PrecheckoutImmersive: ({ onGoToPlans }: { onGoToPlans: () => void }) => (
        <button onClick={onGoToPlans}>상세 분석 보기</button>
    ),
}));
vi.mock('@/lib/services/analytics', async (original) => ({
    ...(await original<typeof import('@/lib/services/analytics')>()),
    trackEvent: h.track,
}));
import AnalyzePage from '@/app/analyze/page';

function plan(planId: 'basic' | 'standard' | 'plus', selectionState: string, amountKrw: number | null, cap: number) {
    return {
        planId,
        launchStatus: 'production',
        relationshipCapacity: { followers: cap, following: cap },
        detailedMutualLimit: cap,
        selectionState,
        unavailableReason: null,
        pricingVersion: PLAN_PRICING_VERSION,
        price: amountKrw === null
            ? { status: 'deferred', currency: 'KRW', amountKrw: null }
            : { status: 'quoted', currency: 'KRW', amountKrw },
        remainingSlots: 10,
    };
}
const noop = vi.fn();
h.flow = {
    targetInstagramId: 'pricing_target', preflightStartedAt: 0, creating: false,
    preflight: {
        schemaVersion: 1,
        preflightId: PREFLIGHT_ID,
        expiresAt: '2099-01-01T00:00:00.000Z',
        status: 'ready',
        exclusionDecision: 'skip',
        target: {
            username: 'pricing_target', fullName: null, bio: null, profileImage: null,
            followersCount: 300, followingCount: 300, isPrivate: false,
        },
        accessMode: 'production',
        capacityRequiredPlan: 'basic',
        requiredPlan: 'basic',
        pricingVersion: PLAN_PRICING_VERSION,
        plans: [
            plan('basic', 'required', 3900, 400),
            plan('standard', 'available_upgrade', 6900, 800),
            plan('plus', 'available_upgrade', null, 1200),
        ],
    },
    exclusionState: 'skipped', error: null, retryingStatus: false, setError: noop, startPreflight: noop,
    resumePreflight: vi.fn(async () => true), submitExclusion: noop, refreshPreflight: noop, reset: noop,
    analyticsEligible: true, claimToken: null, loginFallbackRequired: false,
};

let root: Root;
let container: HTMLDivElement;
const settle = async () => {
    await act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
};
const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent === label);
const dialog = () => document.querySelector('[role="dialog"]');
const tracked = (event: string) => h.track.mock.calls.filter(([name]) => name === event).map(([, properties]) => properties);
/** This browser got the coupon `minutesAgo` minutes ago. */
const giveCoupon = (minutesAgo: number) =>
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ startedAt: Date.now() - minutesAgo * 60_000 }));

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    window.sessionStorage.clear();
    h.track.mockReset();
    // Reduced motion: the box opens at once and the clocks tick by the second.
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('reduce'), addEventListener: () => {}, removeEventListener: () => {},
    }));
    // Frames run only when the test says so.
    h.frames = [];
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => h.frames.push(run));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ pendingPlanId: null }), {
        status: 200, headers: { 'content-type': 'application/json' },
    })));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function tapDetails() {
    await act(async () => { root.render(<AnalyzePage />); });
    await settle();
    await act(async () => { button('상세 분석 보기')!.click(); });
    await settle();
}

it('opens the gift box at the first plan screen of this browser, then the plans on its clock', async () => {
    await tapDetails();
    expect(button('지금 분석하기')).toBeUndefined();
    expect(dialog()?.textContent).toContain('최대 70% 할인 쿠폰이도착했어요');
    expect(dialog()?.textContent).toContain('얼리버드 판독 특별 혜택');
    expect(dialog()?.textContent).toContain('10분 한정 특별 할인');
    expect(dialog()?.textContent).not.toContain('판독기가 선물을 보냈어요');
    expect(document.querySelector('.egm-timer')?.textContent).toMatch(/^혜택 종료까지 (09:5\d|10:00)$/);
    const started = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).startedAt as number;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(tracked('earlybird_gift_shown')).toEqual([{ preflight_id: PREFLIGHT_ID }]);

    const box = dialog();
    await act(async () => { button('할인 쿠폰 받기')!.click(); });
    // The same box stays over the plans to fly its clock up (a new one would start the show again).
    expect(dialog()).toBe(box);
    expect(button('지금 분석하기')).toBeDefined();
    expect(tracked('earlybird_gift_claimed')).toEqual([{ preflight_id: PREFLIGHT_ID }]);

    const bar = container.querySelector('[data-gift-bar]');
    expect(bar?.textContent).toMatch(/^최대 70%할인 혜택 종료까지(09:5\d|10:00)$/);
    expect(container.textContent).not.toContain('얼리버드 할인 종료까지');
    expect(container.textContent).toContain('선물 쿠폰 적용 중');
    expect(container.textContent).toContain('3,900원');
    expect(container.textContent).not.toContain('건 남음');
    expect(tracked('plan_viewed')).toContainEqual(expect.objectContaining({ plan_id: 'basic', earlybird_gift: 'active' }));
    // The next frame: with no flight under reduced motion, the box closes over the plans.
    await act(async () => { h.frames.splice(0).forEach(run => run(performance.now())); });
    expect(dialog()).toBeNull();
    expect(container.querySelector('[data-gift-bar]')).not.toBeNull();
});

it('gives the coupon once per browser: a later plan screen opens straight on the same clock', async () => {
    giveCoupon(5);
    const given = window.localStorage.getItem(STORAGE_KEY);
    await tapDetails();
    expect(dialog()).toBeNull();
    expect(container.querySelector('[data-gift-bar]')?.textContent).toMatch(/할인 혜택 종료까지0[45]:\d\d$/);
    expect(container.textContent).toContain('선물 쿠폰 적용 중');
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(given);
    expect(tracked('earlybird_gift_shown')).toEqual([]);
});

it('shows list prices with no early-bird bar once the coupon is over', async () => {
    giveCoupon(25);
    await tapDetails();
    expect(dialog()).toBeNull();
    expect(container.querySelector('[data-gift-bar]')).toBeNull();
    expect(container.textContent).not.toContain('얼리버드 할인 종료까지');
    expect(container.textContent).toContain('10,900원');
    expect(container.textContent).toContain('20,900원');
    expect(container.textContent).not.toContain('3,900원');
    expect(container.textContent).not.toContain('OFF');
    expect(tracked('plan_viewed')).toContainEqual(expect.objectContaining({ plan_id: 'basic', earlybird_gift: 'expired' }));
});
