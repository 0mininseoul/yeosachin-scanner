// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), init: vi.fn(), ready: vi.fn(), track: vi.fn(), flush: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getUser: mocks.getUser } }) }));
vi.mock('@/lib/constants/dev-ui', () => ({ isDevUiTelemetryDisabled: () => false }));
vi.mock('@vercel/analytics', () => ({ inject: vi.fn() }));
vi.mock('@/lib/services/analytics', () => ({
    CHERRY_EVENTS: { VIEWED: 'cherry_viewed', CTA_CLICKED: 'cta', RESERVATION_SUBMITTED: 'submitted', RESERVATION_COMPLETED: 'completed' },
    initAmplitude: mocks.init,
    markAnalyticsIdentityReady: mocks.ready,
    trackEvent: mocks.track,
    flushAnalytics: mocks.flush,
}));

describe('cherry analytics identity', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        mocks.init.mockResolvedValue(true);
        delete document.documentElement.dataset.variant;
        document.documentElement.removeAttribute('data-organic-concept');
        window.history.replaceState(null, '', '/cherry');
    });

    it('tags cherry events with the landing variant', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        document.documentElement.dataset.variant = 'crush';
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', { variant: 'crush' });
        window.dispatchEvent(new Event('cherry-reservation-completed'));
        expect(mocks.track).toHaveBeenLastCalledWith('completed', { variant: 'crush' });
    });

    it('counts an ID submission and asks the form to wait until it is sent', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        const sent = Promise.resolve();
        mocks.flush.mockReturnValue(sent);
        document.documentElement.dataset.variant = 'ex';
        await import('@/lib/services/cherry-analytics');
        const waitUntil = vi.fn();
        window.dispatchEvent(new CustomEvent('cherry-check-submitted', { detail: { waitUntil } }));
        expect(mocks.track).toHaveBeenLastCalledWith('cta', { variant: 'ex' });
        expect(waitUntil).toHaveBeenCalledWith(sent);
    });

    it('does not tag organic crush views as an ad variant', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        document.documentElement.dataset.variant = 'crush';
        document.documentElement.setAttribute('data-organic-concept', '');
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', undefined);
    });

    it('does not reset identity after repeated transient authentication errors', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthRetryableFetchError' } });
        await import('@/lib/services/cherry-analytics');
        await vi.waitFor(() => expect(mocks.getUser).toHaveBeenCalledTimes(2));
        expect(mocks.init).not.toHaveBeenCalled();
    });

    it('initializes anonymously only when the session is missing', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        await import('@/lib/services/cherry-analytics');
        await vi.waitFor(() => expect(mocks.init).toHaveBeenCalledWith(null));
        expect(mocks.ready).toHaveBeenCalled();
    });
});
