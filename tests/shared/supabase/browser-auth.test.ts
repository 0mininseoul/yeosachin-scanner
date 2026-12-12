// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createClient } from '@/lib/supabase/client';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

it('initializes browser auth without acquiring a cross-tab Web Lock', async () => {
    const request = vi.fn(async (_name, _options, callback) => callback({ name: 'fixture-lock' }));
    vi.stubGlobal('navigator', { locks: { request } });
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'fixture-key');

    const { auth } = createClient();
    try {
        await expect(auth.initialize()).resolves.toEqual({ error: null });
        expect(request).not.toHaveBeenCalled();
    } finally {
        await auth.stopAutoRefresh();
    }
});
