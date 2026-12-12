// @vitest-environment jsdom

import { AuthClient, processLock, type AuthChangeEvent, type Session, type User } from '@supabase/supabase-js';
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/hooks/useAuth';

const { createClient } = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({ createClient }));

const account = { id: 'synthetic-user', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '' } satisfies User;
const storageKey = 'auth-hook-lock-test';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

describe('useAuth session lock', () => {
    let root: Root;
    let container: HTMLDivElement;
    let state: ReturnType<typeof useAuth>;

    function Harness() {
        const snapshot = useAuth();
        useLayoutEffect(() => { state = snapshot; }, [snapshot]);
        return null;
    }

    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        container = document.createElement('div');
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        createClient.mockReset();
    });

    it('lets another session operation acquire the Auth lock while the profile response is pending', async () => {
        const storage = new Map([[storageKey, JSON.stringify({
            access_token: 'synthetic-token',
            refresh_token: 'synthetic-refresh-token',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: account,
        })]]);
        const auth = new AuthClient({
            url: 'http://auth.test',
            storageKey,
            storage: {
                getItem: key => storage.get(key) ?? null,
                setItem: (key, value) => { storage.set(key, value); },
                removeItem: key => { storage.delete(key); },
            },
            autoRefreshToken: false,
            detectSessionInUrl: false,
            lock: processLock,
            fetch: async () => Response.json(account),
        });
        await auth.initialize();
        createClient.mockReturnValue({ auth });
        const initialProfileStarted = deferred<void>();
        const profileStarted = deferred<void>();
        const pendingProfile = deferred<Response>();
        const profileFetch = vi.fn(async () => {
            initialProfileStarted.resolve();
            return Response.json({ user: { id: account.id } });
        });
        vi.stubGlobal('fetch', profileFetch);

        await act(async () => root.render(<Harness />));
        await act(async () => { await initialProfileStarted.promise; });
        expect(state.loading).toBe(false);
        profileFetch.mockImplementation(async () => {
            profileStarted.resolve();
            return pendingProfile.promise;
        });

        let update: ReturnType<typeof auth.updateUser> | undefined;
        try {
            await act(async () => {
                update = auth.updateUser({ data: { test: true } });
                await profileStarted.promise;
                await expect(processLock(`lock:${storageKey}`, 100, async () => 'acquired'))
                    .resolves.toBe('acquired');
            });
        } finally {
            await act(async () => {
                pendingProfile.resolve(Response.json({ user: { id: account.id } }));
                await update;
            });
        }
    });

    it('does not leave bootstrap pending when getUser rejects with AbortError', async () => {
        const subscription = { unsubscribe: vi.fn() };
        createClient.mockReturnValue({
            auth: {
                initialize: vi.fn().mockResolvedValue({ error: null }),
                getUser: vi.fn().mockRejectedValue(new DOMException('signal is aborted without reason', 'AbortError')),
                onAuthStateChange: () => ({ data: { subscription } }),
            },
        });
        await act(async () => root.render(<Harness />));
        expect(state.loading).toBe(false);
        expect(state.user).toBeNull();
    });

    it('does not surface cached recovery identity when the server rejects the session', async () => {
        const initialization = deferred<{ error: null }>();
        let notify: ((event: AuthChangeEvent, session: Session | null) => void) | undefined;
        const profileFetch = vi.fn(async () => Response.json({ error: 'Unauthorized' }, { status: 401 }));
        vi.stubGlobal('fetch', profileFetch);
        createClient.mockReturnValue({
            auth: {
                initialize: () => initialization.promise,
                getUser: async () => {
                    await initialization.promise;
                    return { data: { user: null }, error: new Error('invalid session') };
                },
                onAuthStateChange: (callback: typeof notify) => {
                    notify = callback;
                    return { data: { subscription: { unsubscribe: vi.fn() } } };
                },
            },
        });
        await act(async () => root.render(<Harness />));
        await act(async () => {
            notify?.('SIGNED_IN', { user: account } as Session);
            initialization.resolve({ error: null });
        });
        expect(state).toMatchObject({ user: null, dbUser: null, loading: false });
        expect(profileFetch).not.toHaveBeenCalled();
    });

    it('does not restore profile data from a response that arrives after sign-out', async () => {
        let notify!: (event: AuthChangeEvent, session: Session | null) => void;
        createClient.mockReturnValue({
            auth: {
                initialize: vi.fn().mockResolvedValue({ error: null }),
                getUser: vi.fn().mockResolvedValue({ data: { user: account }, error: null }),
                onAuthStateChange: (callback: typeof notify) => {
                    notify = callback;
                    return { data: { subscription: { unsubscribe: vi.fn() } } };
                },
            },
        });
        const started = deferred<void>();
        const profile = deferred<Response>();
        vi.stubGlobal('fetch', vi.fn(() => {
            started.resolve();
            return profile.promise;
        }));
        await act(async () => root.render(<Harness />));
        await started.promise;
        await act(async () => {
            notify('SIGNED_OUT', null);
            profile.resolve(Response.json({ user: { id: account.id } }));
        });
        expect(state).toMatchObject({ user: null, dbUser: null, loading: false });
    });
});
