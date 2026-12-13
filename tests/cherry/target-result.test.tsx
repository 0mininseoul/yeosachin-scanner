// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CherryTargetView } from '@/lib/services/cherry/target-checks';

const spies = vi.hoisted(() => ({ signIn: vi.fn(), event: vi.fn(), once: vi.fn() }));
vi.mock('@/components/auth-buttons', () => ({
    AuthButtons: ({ redirectTo, kakaoLabel }: { redirectTo: string; kakaoLabel: string }) =>
        <button type="button" data-auth-redirect={redirectTo} onClick={spies.signIn}>{kakaoLabel}</button>,
}));
vi.mock('@/lib/services/analytics', async original => ({
    ...await original<typeof import('@/lib/services/analytics')>(), trackEvent: spies.event,
}));
vi.mock('@/lib/services/cherry-funnel-analytics', async original => ({
    ...await original<typeof import('@/lib/services/cherry-funnel-analytics')>(), trackCherryOnce: spies.once,
}));

import { CherryLoginSheet } from '@/components/cherry/login-sheet';
import { CherryLookupScreen } from '@/components/cherry/lookup-screen';
import { CHERRY_RESULT_MESSAGES } from '@/components/cherry/start-flow-state';
import { CherryTargetResult } from '@/components/cherry/target-result';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ID = '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b';
const analysis = {
    headline: '요즘도 인스타를 자주 쓰는 계정이에요',
    points: [
        { label: '최근 활동', body: '마지막 게시물이 **3일 전**이에요.' },
        { label: '팔로잉·팔로워 비율', body: '팔로잉이 팔로워의 **94%**예요.' },
        { label: '알림으로 알 수 있는 것', body: '새로 맞팔한 사람을 알려드려요.' },
    ],
};
function view(overrides: Partial<CherryTargetView> = {}): CherryTargetView {
    return {
        id: ID, status: 'done', result: 'ok', username: 'maru.onair_', fullName: '마루', followersCount: 412, followingCount: 388,
        postsCount: 57, imagePath: '/api/image-proxy?t=x', isPrivate: false, analysis, askGender: false, ...overrides,
    };
}
const privateView = (overrides: Partial<CherryTargetView> = {}) =>
    view({ result: 'private', isPrivate: true, analysis: null, imagePath: null, followersCount: 286, followingCount: 301, postsCount: 42, ...overrides });
const tooLargeView = (overrides: Partial<CherryTargetView> = {}) =>
    view({ result: 'too_large', analysis: null, followersCount: 1240, followingCount: 612, postsCount: 88, ...overrides });

let root: Root;
let host: HTMLDivElement;
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    fetchMock.mockReset();
    for (const spy of Object.values(spies)) spy.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/cherry/start?check=${ID}`);
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
});

async function show(element: React.ReactElement) {
    await act(async () => root.render(element));
}
const text = () => host.textContent ?? '';
const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.includes(label));
async function click(element: Element | undefined) {
    expect(element).toBeDefined();
    await act(async () => (element as HTMLElement).click());
}
const result = (target: CherryTargetView, extra: Partial<Pick<Parameters<typeof CherryTargetResult>[0], 'subject' | 'signedIn' | 'reservationVerified'>> = {}) => {
    const props = { target, subject: '남친' as const, signedIn: false, reservationVerified: false, onNotify: vi.fn(), onRestart: vi.fn(), ...extra };
    return { props, element: <CherryTargetResult {...props} /> };
};

describe('pre-analysis result', () => {
    it('shows a public account with its analysis and asks for the alert', async () => {
        const { props, element } = result(view());
        await show(element);
        expect(host.querySelector('h1')?.textContent).toBe('남친 계정을 찾았어요!');
        expect(text()).toContain('@maru.onair_');
        expect([...host.querySelectorAll('dd')].map(item => item.textContent)).toEqual(['412', '388', '57']);
        expect(text()).toContain('계정 분석');
        expect(text()).toContain(analysis.headline);
        for (const point of analysis.points) expect(text()).toContain(point.label);
        expect(host.innerHTML).toContain('<b>3일 전</b>');
        expect(text()).toContain('맞팔 계정 목록은 구독 후 리포트로 보여드려요');
        await click(button('새 맞팔 알림 받기'));
        expect(props.onNotify).toHaveBeenCalledTimes(1);
        expect(text()).toContain('이 계정에는 아무 알림도 가지 않아요');
        await click(button('이 계정이 아니에요'));
        expect(props.onRestart).toHaveBeenCalledTimes(1);
    });

    it('uses the visitor\'s keyword and leaves the analysis out when there is none', async () => {
        await show(result(view({ analysis: null }), { subject: '전남친' }).element);
        expect(host.querySelector('h1')?.textContent).toBe('전남친 계정을 찾았어요!');
        expect(text()).not.toContain('계정 분석');
        expect(button('새 맞팔 알림 받기')).toBeDefined();
    });

    it('shows a private account with a blank face, no price, and a Kakao login that returns here', async () => {
        await show(result(privateView()).element);
        expect(host.querySelector('h1')?.textContent).toBe('비공개 계정이에요');
        expect(text()).toContain('🔒 비공개');
        // No photo: a plain profile shape, not a letter of the handle.
        expect(host.querySelector('.ch-face svg')).not.toBeNull();
        expect(host.querySelector('.ch-face')?.textContent).toBe('');
        expect([...host.querySelectorAll('dd')].map(item => item.textContent)).toEqual(['286', '301', '42']);
        expect(text()).toContain('비공개 계정은 곧 지원될 예정이에요');
        expect(text()).not.toMatch(/\d[\d,]*원|%|할인/);
        expect(button('새 맞팔 알림 받기')).toBeUndefined();
        const login = host.querySelector('[data-auth-redirect]');
        expect(login?.getAttribute('data-auth-redirect')).toBe(`/cherry/start?check=${ID}&step=private`);
        expect(login?.textContent).toBe('카카오 로그인하고 알림 받기');
        expect(text()).toContain('혹시 사전예약자이신가요?');
        expect(text()).toContain('사전예약 혜택은 2027년 11월 30일까지 그대로 남아 있어요.');
    });

    it('saves a signed-in member\'s private request and confirms it', async () => {
        fetchMock.mockResolvedValue(Response.json({ requested: true }));
        await show(result(privateView(), { signedIn: true }).element);
        expect(fetchMock).not.toHaveBeenCalled();
        await click(button('카카오 로그인하고 알림 받기'));
        expect(fetchMock).toHaveBeenCalledWith('/api/cherry/private-requests', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ targetCheckId: ID }),
        }));
        expect(text()).toContain('알림 신청을 받았어요');
        expect(text()).toContain('비공개 계정 알림이 준비되면 카카오톡으로 가장 먼저 알려드릴게요.');
    });

    it('saves the request on its own after the Kakao login returns', async () => {
        window.history.replaceState(null, '', `/cherry/start?check=${ID}&step=private`);
        fetchMock.mockResolvedValue(Response.json({ requested: true }));
        await show(result(privateView(), { signedIn: true }).element);
        await vi.waitFor(() => expect(text()).toContain('알림 신청을 받았어요'));
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('offers the login again when the session ended, and says so when saving failed', async () => {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
        await show(result(privateView(), { signedIn: true }).element);
        await click(button('카카오 로그인하고 알림 받기'));
        expect(host.querySelector('[data-auth-redirect]')).not.toBeNull();

        act(() => root.unmount());
        root = createRoot(host);
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await show(result(privateView(), { signedIn: true }).element);
        await click(button('카카오 로그인하고 알림 받기'));
        expect(text()).toContain('신청하지 못했어요. 잠시 뒤 다시 시도해 주세요.');
        expect(button('카카오 로그인하고 알림 받기')?.disabled).toBe(false);
    });

    it('gives up on a request that hangs instead of staying busy', async () => {
        fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
        await show(result(privateView(), { signedIn: true }).element);
        await click(button('카카오 로그인하고 알림 받기'));
        expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
        expect(text()).toContain('신청하지 못했어요. 잠시 뒤 다시 시도해 주세요.');
        expect(button('카카오 로그인하고 알림 받기')?.disabled).toBe(false);
    });

    it('shows a too-large account with its profile and the same waitlist request', async () => {
        fetchMock.mockResolvedValue(Response.json({ requested: true }));
        await show(result(tooLargeView()).element);
        expect(host.querySelector('h1')?.textContent).toBe('팔로워·팔로잉이 많은 계정이에요');
        expect([...host.querySelectorAll('dd')].map(item => item.textContent)).toEqual(['1,240', '612', '88']);
        expect(text()).toContain('2,000명이 넘는 계정은 곧 지원될 예정이에요');
        expect(text()).toContain('지금은 팔로워와 팔로잉을 합쳐 2,000명까지만 새 맞팔 알림을 받을 수 있어요.');
        expect(text()).not.toContain('🔒 비공개');
        expect(text()).not.toMatch(/\d[\d,]*원|%|할인/);
        expect(button('새 맞팔 알림 받기')).toBeUndefined();
        expect(host.querySelector('[data-auth-redirect]')?.getAttribute('data-auth-redirect')).toBe(`/cherry/start?check=${ID}&step=private`);
        expect(text()).toContain('혹시 사전예약자이신가요?');

        act(() => root.unmount());
        root = createRoot(host);
        await show(result(tooLargeView(), { signedIn: true }).element);
        await click(button('카카오 로그인하고 알림 받기'));
        expect(fetchMock).toHaveBeenCalledWith('/api/cherry/private-requests', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ targetCheckId: ID }),
        }));
        expect(text()).toContain('2,000명이 넘는 계정 알림이 준비되면 카카오톡으로 가장 먼저 알려드릴게요.');
    });

    it('confirms a verified reservation instead of the fold', async () => {
        await show(result(privateView(), { signedIn: true, reservationVerified: true }).element);
        expect(text()).toContain('사전예약 혜택이 확인됐어요');
        expect(text()).not.toContain('혹시 사전예약자이신가요?');
    });
});

describe('console copy of the screen (preview)', () => {
    const nothingSent = () => {
        expect(fetchMock).not.toHaveBeenCalled();
        expect(spies.event).not.toHaveBeenCalled();
        expect(spies.once).not.toHaveBeenCalled();
        expect(spies.signIn).not.toHaveBeenCalled();
    };

    it('draws a public account like the start page and leaves every button inert', async () => {
        await show(<CherryTargetResult preview target={view()} subject="짝남" signedIn={false} reservationVerified={false} />);
        expect(host.querySelector('h1')?.textContent).toBe('짝남 계정을 찾았어요!');
        expect(text()).toContain(analysis.headline);
        await click(button('새 맞팔 알림 받기'));
        await click(button('이 계정이 아니에요'));
        expect(text()).toContain('짝남 계정을 찾았어요!');
        nothingSent();
    });

    it('never saves a waitlist request, not even on a return-from-login address, and never starts a sign-in', async () => {
        window.history.replaceState(null, '', `/cherry/start?check=${ID}&step=private`);
        await show(<CherryTargetResult preview target={privateView()} subject="남친" signedIn reservationVerified={false} />);
        await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        await click(button('카카오 로그인하고 알림 받기'));
        expect(text()).not.toContain('알림 신청을 받았어요');

        act(() => root.unmount());
        root = createRoot(host);
        await show(<CherryTargetResult preview target={tooLargeView()} subject="남친" signedIn={false} reservationVerified={false} />);
        expect(host.querySelector('[data-auth-redirect]')?.textContent).toBe('카카오 로그인하고 알림 받기');
        await click(host.querySelector('[data-auth-redirect]') ?? undefined);
        nothingSent();
    });

    it.each(['not_found', 'too_small', 'verified', 'blocked', 'unavailable'] as const)(
        'shows a %s lookup as the ID field with the start page\'s red message, and sends nothing', async result => {
            await show(<CherryLookupScreen target={view({ result, fullName: null, imagePath: null, analysis: null })} subject="전남친" signedIn={false} />);
            expect(host.querySelector('h1')?.textContent).toBe('전남친 인스타 아이디를 알려주세요');
            const input = host.querySelector<HTMLInputElement>('#ch-username');
            expect(input?.value).toBe('maru.onair_');
            expect(input?.readOnly).toBe(true);
            expect(host.querySelector('.ch-error')?.textContent).toBe(CHERRY_RESULT_MESSAGES[result]);
            await click(button('계정 확인하기'));
            nothingSent();
        });

    it('puts the account card on the start page\'s frame for a found account', async () => {
        await show(<CherryLookupScreen target={privateView()} subject="남친" signedIn />);
        expect(host.querySelector('main.ch-column .ch-bar')).not.toBeNull();
        expect(host.querySelector('.ch-bar-link')?.textContent).toBe('내 서비스');
        expect(host.querySelector('h1')?.textContent).toBe('비공개 계정이에요');
        expect(host.querySelector('#ch-username')).toBeNull();
        nothingSent();
    });
});

describe('Kakao login sheet', () => {
    const redirectTo = `/cherry/start?check=${ID}&step=plan`;

    it('renders nothing while closed', async () => {
        await show(<CherryLoginSheet open={false} target={{ username: 'maru.onair_', imagePath: null }} redirectTo={redirectTo} onClose={vi.fn()} />);
        expect(host.innerHTML).toBe('');
    });

    it('asks for Kakao login back to the plan step and closes on Escape or outside tap', async () => {
        const onClose = vi.fn();
        await show(<CherryLoginSheet open target={{ username: 'maru.onair_', imagePath: null }} redirectTo={redirectTo} onClose={onClose} />);
        const dialog = host.querySelector('[role="dialog"]');
        expect(dialog?.getAttribute('aria-modal')).toBe('true');
        expect(dialog?.querySelector('h2')?.textContent).toBe('카카오로 로그인하고 시작해요');
        // Why Kakao: the notices go out as Alimtalk (owner, 2026-12-10).
        expect(text()).toContain('새 맞팔 알림을 카카오 알림톡으로 보내드려서 카카오 로그인이 필요해요.');
        // No photo: a plain profile shape, not a letter of the handle.
        expect(host.querySelector('.ch-face svg')).not.toBeNull();
        expect(host.querySelector('.ch-face')?.textContent).toBe('');
        const login = host.querySelector('[data-auth-redirect]');
        expect(login?.getAttribute('data-auth-redirect')).toBe(redirectTo);
        expect(login?.textContent).toBe('카카오로 3초만에 시작하기');
        expect(text()).toContain('사전예약하셨나요?');
        expect(text()).toContain('예약한 휴대폰 번호의 카카오 계정으로 로그인하면 사전예약 혜택가가 자동으로 적용돼요.');
        expect([...host.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual(['/cherry/terms', '/cherry/privacy']);
        await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
        expect(onClose).toHaveBeenCalledTimes(1);
        await click(host.querySelector('[data-sheet-scrim]') ?? undefined);
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('keeps Tab inside the sheet and gives focus back when it closes', async () => {
        const opener = document.createElement('button');
        document.body.append(opener);
        opener.focus();
        const sheet = (open: boolean) => <CherryLoginSheet open={open} target={{ username: 'maru.onair_', imagePath: null }} redirectTo={redirectTo} onClose={vi.fn()} />;
        try {
            await show(sheet(true));
            const first = host.querySelector<HTMLElement>('[data-auth-redirect]')!;
            const last = [...host.querySelectorAll<HTMLElement>('a')].at(-1)!;
            const tab = (shiftKey: boolean) => {
                const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
                document.activeElement!.dispatchEvent(event);
                return event.defaultPrevented;
            };
            last.focus();
            expect(tab(false)).toBe(true);
            expect(document.activeElement).toBe(first);
            expect(tab(true)).toBe(true);
            expect(document.activeElement).toBe(last);
            await show(sheet(false));
            expect(document.activeElement).toBe(opener);
        } finally {
            opener.remove();
        }
    });
});
