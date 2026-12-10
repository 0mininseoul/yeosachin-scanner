// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PLAN_PRICING_VERSION } from '@/lib/domain/analysis/plan-catalog';

// The plan screen locks to the plan of an order already open on this preflight,
// because the server keeps one order per preflight and refuses any other plan.

const PREFLIGHT_ID = '10000000-0000-4000-8000-000000000001';
const PENDING_URL = `/api/earlybird/checkout?preflightId=${PREFLIGHT_ID}`;
const h = vi.hoisted(() => ({
    router: { replace: vi.fn(), push: vi.fn() },
    flow: null as unknown,
    user: { id: '123e4567-e89b-42d3-a456-426614174005' } as { id: string } | null,
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: h.user, loading: false }) }));
vi.mock('next/navigation', () => ({ useRouter: () => h.router, useSearchParams: () => new URLSearchParams() }));
vi.mock('@/hooks/useAnalysisV2Preflight', () => ({ useAnalysisV2Preflight: () => h.flow }));
vi.mock('@/hooks/useHydrationSafePlanQuery', () => ({
    useHydrationSafePlanQuery: () => null,
    HydrationSafePlanQueryObserver: () => null,
}));
vi.mock('@/components/earlybird-plan-countdown', () => ({
    useEarlybirdPromotionActive: () => false,
    EarlybirdPlanCountdown: () => null,
}));
vi.mock('@/components/precheckout-immersive', () => ({
    PrecheckoutImmersive: ({ onGoToPlans }: { onGoToPlans: () => void }) => (
        <button onClick={onGoToPlans}>상세 분석 보기</button>
    ),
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
const ready = {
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
};
const noop = vi.fn();
h.flow = {
    targetInstagramId: 'pricing_target', preflightStartedAt: 0, preflight: ready, creating: false,
    exclusionState: 'skipped', error: null, retryingStatus: false, setError: noop, startPreflight: noop,
    resumePreflight: vi.fn(async () => true), submitExclusion: noop, refreshPreflight: noop, reset: noop,
    analyticsEligible: false, claimToken: null, loginFallbackRequired: false,
};

let root: Root;
let container: HTMLDivElement;
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = async () => {
    await act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
};
const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.includes(label));
const radio = (planId: string) => container.querySelector<HTMLInputElement>(`input[value="${planId}"]`)!;
const notice = (planName: string) =>
    `이미 ${planName} 결제창이 열려 있어요. 이 계정은 ${planName} 플랜으로만 이어서 결제할 수 있어요.`;

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.user = { id: '123e4567-e89b-42d3-a456-426614174005' };
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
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

async function openPlans() {
    await act(async () => { root.render(<AnalyzePage />); });
    await settle();
    await act(async () => { button('상세 분석 보기')!.click(); });
    await settle();
}

it('locks to the open Basic checkout after another plan is refused, instead of a dead-end error', async () => {
    let pending: string | null = null;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === PENDING_URL) return json({ pendingPlanId: pending });
        if (url === '/api/earlybird/checkout' && init?.method === 'POST') {
            const body = JSON.parse(String(init.body));
            if (body.planId === 'standard') {
                pending = 'basic';
                return json({ code: 'EARLYBIRD_ORDER_CONFLICT', error: '선택한 플랜으로 사전 구매할 수 없습니다.' }, 409);
            }
            return json({
                orderId: '20000000-0000-4000-8000-000000000002',
                nextUrl: '/api/earlybird/checkout/redirect?orderId=20000000-0000-4000-8000-000000000002&planId=basic',
            });
        }
        throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    await openPlans();
    expect(container.textContent).not.toContain('결제창이 열려 있어요');
    expect(radio('standard').disabled).toBe(false);

    await act(async () => { radio('standard').click(); });
    await act(async () => { button('지금 분석하기')!.click(); });
    await settle();

    expect(container.textContent).toContain(notice('Basic'));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(radio('standard').disabled).toBe(true);
    expect(radio('basic').checked).toBe(true);

    await act(async () => { button('Basic 결제 이어서 하기')!.click(); });
    await settle();
    const posts = fetchMock.mock.calls
        .filter(([, init]) => init?.method === 'POST')
        .map(([, init]) => JSON.parse(String(init!.body)).planId);
    expect(posts).toEqual(['standard', 'basic']);
});

it('locks before any click when an open Standard checkout is found on load', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === PENDING_URL) return json({ pendingPlanId: 'standard' });
        throw new Error(`unexpected fetch ${url}`);
    }));
    await openPlans();

    expect(container.textContent).toContain(notice('Standard'));
    expect(radio('basic').disabled).toBe(true);
    expect(radio('standard').checked).toBe(true);
    expect(button('Standard 결제 이어서 하기')).toBeDefined();
});

it('asks again when the page comes back from the back/forward cache after leaving for Groble', async () => {
    let pending: string | null = null;
    const fetchMock = vi.fn(async (url: string) => {
        if (url === PENDING_URL) return json({ pendingPlanId: pending });
        throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    await openPlans();
    expect(radio('standard').disabled).toBe(false);

    pending = 'basic';
    const freshShow = new Event('pageshow');
    Object.defineProperty(freshShow, 'persisted', { value: false });
    await act(async () => { window.dispatchEvent(freshShow); });
    await settle();
    expect(radio('standard').disabled).toBe(false);

    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    await act(async () => { window.dispatchEvent(restored); });
    await settle();

    expect(container.textContent).toContain(notice('Basic'));
    expect(radio('standard').disabled).toBe(true);
    expect(radio('basic').checked).toBe(true);
});

it('leaves the screen unchanged with no open checkout, and never asks for a signed-out visitor', async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => json({ pendingPlanId: null }));
    vi.stubGlobal('fetch', fetchMock);
    await openPlans();
    expect(container.textContent).not.toContain('결제창이 열려 있어요');
    expect(radio('standard').disabled).toBe(false);
    expect(button('지금 분석하기')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledWith(PENDING_URL, expect.objectContaining({ cache: 'no-store' }));

    act(() => root.unmount());
    root = createRoot(container);
    fetchMock.mockClear();
    h.user = null;
    await act(async () => { root.render(<AnalyzePage />); });
    await settle();
    expect(fetchMock.mock.calls.some(([url]) => url === PENDING_URL)).toBe(false);
});
