// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ capture: vi.fn(), reload: vi.fn() }));

vi.mock('@/lib/observability/sentry-capture', () => ({ captureExceptionSafely: mocks.capture }));
vi.mock('@/lib/observability/transient-network-error', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/observability/transient-network-error')>(),
    reloadCurrentPage: mocks.reload,
}));

import GlobalError from '@/app/global-error';
import { claimNetworkReload, isTransientNetworkError } from '@/lib/observability/transient-network-error';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function show(error: Error & { digest?: string }) {
    if (root) act(() => root?.unmount());
    container?.remove();
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    act(() => root?.render(createElement(GlobalError, { error })));
}

function retryButton(): HTMLButtonElement | undefined {
    return [...(container?.querySelectorAll('button') ?? [])].find(button => button.textContent === '다시 시도');
}

describe('global error boundary', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        sessionStorage.clear();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        if (root) act(() => root?.unmount());
        root = null;
        container?.remove();
        container = null;
        vi.restoreAllMocks();
    });

    it('reloads once on a dropped navigation fetch and does not report it', () => {
        show(new TypeError('Load failed'));

        expect(mocks.reload).toHaveBeenCalledTimes(1);
        expect(mocks.capture).not.toHaveBeenCalled();
    });

    it('shows a retry button and reports instead of reloading twice within 30 seconds', () => {
        show(new TypeError('Load failed'));
        const repeated = new TypeError('Failed to fetch');
        show(repeated);

        expect(mocks.reload).toHaveBeenCalledTimes(1);
        // The reload did not help: a persistent failure must still reach Sentry.
        expect(mocks.capture).toHaveBeenCalledTimes(1);
        expect(mocks.capture).toHaveBeenCalledWith(repeated);
        const button = retryButton();
        expect(button).toBeDefined();
        act(() => button?.click());
        expect(mocks.reload).toHaveBeenCalledTimes(2);
    });

    it('reports other errors and offers a retry button', () => {
        const failure = new Error('boom');
        show(failure);

        expect(mocks.capture).toHaveBeenCalledWith(failure);
        expect(mocks.reload).not.toHaveBeenCalled();
        expect(retryButton()).toBeDefined();

        const serverFailure = Object.assign(new TypeError('Failed to fetch'), { digest: '123' });
        show(serverFailure);
        expect(mocks.capture).toHaveBeenCalledWith(serverFailure);
        expect(mocks.reload).not.toHaveBeenCalled();
    });
});

describe('transient network error helpers', () => {
    it('matches only browser fetch failures without a server digest', () => {
        expect(isTransientNetworkError(new TypeError('Load failed'))).toBe(true);
        expect(isTransientNetworkError(new TypeError('Failed to fetch'))).toBe(true);
        expect(isTransientNetworkError(new TypeError('NetworkError when attempting to fetch resource.'))).toBe(true);
        expect(isTransientNetworkError(new Error('Load failed'))).toBe(false);
        expect(isTransientNetworkError(new TypeError('x is undefined'))).toBe(false);
        expect(isTransientNetworkError(Object.assign(new TypeError('Load failed'), { digest: '1' }))).toBe(false);
        expect(isTransientNetworkError('Load failed')).toBe(false);
    });

    it('claims one reload per path every 30 seconds and none without storage', () => {
        const values = new Map<string, string>();
        const storage = {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => void values.set(key, value),
        };
        expect(claimNetworkReload(storage, '/earlybird', 1_000)).toBe(true);
        expect(claimNetworkReload(storage, '/earlybird', 30_999)).toBe(false);
        expect(claimNetworkReload(storage, '/result/1', 2_000)).toBe(true);
        expect(claimNetworkReload(storage, '/earlybird', 31_000)).toBe(true);
        expect(claimNetworkReload(undefined, '/earlybird', 1_000)).toBe(false);
        expect(claimNetworkReload({
            getItem: () => null,
            setItem: () => { throw new Error('QuotaExceededError'); },
        }, '/earlybird', 1_000)).toBe(false);
    });
});
