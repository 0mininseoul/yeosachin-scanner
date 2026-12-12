// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import LandingPage from '@/components/landing-page';

const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null, dbUser: null }) }));
vi.mock('@/lib/services/landing-lead', () => ({ reportLandingLead: vi.fn() }));
vi.mock('@/components/landing-overture', () => ({ useOverture: () => false, LandingOverture: () => null }));

it('continues to analysis when a browser translator replaces the landing button text node', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<LandingPage />));
        const input = container.querySelector<HTMLInputElement>('#ig-hero')!;
        const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        await act(async () => {
            setInputValue.call(input, 'sentry_dom_fixture');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        const label = '지금 바로 확인하기';
        const button = [...container.querySelectorAll('button')]
            .find(candidate => candidate.textContent?.includes(label))!;
        const tree = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        let text = tree.nextNode();
        while (text && !text.textContent?.includes(label)) text = tree.nextNode();
        expect(text).not.toBeNull();
        const translated = document.createElement('font');
        translated.textContent = text!.textContent;
        text!.parentNode!.replaceChild(translated, text!);

        await act(async () => button.click());

        expect(push).toHaveBeenCalledWith('/analyze?autostart=1');
        expect(button.disabled).toBe(true);
        expect(button.textContent).toContain('판독 요청 중…');
    } finally {
        await act(async () => root.unmount());
        container.remove();
        sessionStorage.clear();
        vi.unstubAllGlobals();
    }
});
