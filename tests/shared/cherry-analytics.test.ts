// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), init: vi.fn(), ready: vi.fn(), track: vi.fn(), flush: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getUser: mocks.getUser } }) }));
vi.mock('@/lib/constants/dev-ui', () => ({ isDevUiTelemetryDisabled: () => false }));
vi.mock('@vercel/analytics', () => ({ inject: vi.fn() }));
vi.mock('@/lib/services/analytics', () => ({
    CHERRY_EVENTS: {
        VIEWED: 'cherry_viewed', CTA_CLICKED: 'cta', RESERVATION_SUBMITTED: 'submitted', RESERVATION_COMPLETED: 'completed',
        CHECK_SUBMITTED: 'check',
    },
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
        window.sessionStorage.clear();
    });

    it('tags cherry events with the landing variant', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        document.documentElement.dataset.variant = 'crush';
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', { variant: 'crush', concept: 'crush', source: 'direct' });
        window.dispatchEvent(new Event('cherry-reservation-completed'));
        expect(mocks.track).toHaveBeenLastCalledWith('completed', { variant: 'crush', concept: 'crush', source: 'direct' });
    });

    it('counts an ID submission and asks the form to wait until it is sent', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        const sent = Promise.resolve();
        mocks.flush.mockReturnValue(sent);
        document.documentElement.dataset.variant = 'ex';
        await import('@/lib/services/cherry-analytics');
        const waitUntil = vi.fn();
        window.dispatchEvent(new CustomEvent('cherry-check-submitted', { detail: { waitUntil } }));
        const properties = { variant: 'ex', concept: 'ex', source: 'direct' };
        expect(mocks.track).toHaveBeenCalledWith('cta', properties);
        // Its own event too, so the funnel can tell the submit from a tap that only scrolls to the field.
        expect(mocks.track).toHaveBeenLastCalledWith('check', properties);
        expect(waitUntil).toHaveBeenCalledWith(sent);
    });

    it('does not tag organic crush views as an ad variant', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        document.documentElement.dataset.variant = 'crush';
        document.documentElement.setAttribute('data-organic-concept', '');
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', { concept: 'crush', source: 'direct' });
    });

    it('keeps the session’s first channel when a later page in the site says nothing', async () => {
        mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
        window.history.replaceState(null, '', '/cherry?utm_source=threads');
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', { concept: 'bf', source: 'threads' });
        vi.resetModules();
        mocks.track.mockClear();
        window.history.replaceState(null, '', '/cherry');
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', { concept: 'bf', source: 'threads' });
        // A new tagged link is a new channel.
        vi.resetModules();
        mocks.track.mockClear();
        window.history.replaceState(null, '', '/cherry?utm_source=meta');
        await import('@/lib/services/cherry-analytics');
        expect(mocks.track).toHaveBeenCalledWith('cherry_viewed', { concept: 'bf', source: 'meta' });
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

describe('cherry visit source', () => {
    it('reads the link tag, then the referring site, then the in-app browser', async () => {
        const { cherryVisitSource } = await vi.importActual<typeof import('@/lib/services/cherry-visit-source')>('@/lib/services/cherry-visit-source');
        const visit = (search: string, referrer = '', userAgent = 'Mozilla/5.0') => cherryVisitSource({ search, referrer, userAgent });
        expect(visit('?v=crush&utm_source=meta&utm_medium=paid_social')).toBe('meta');
        expect(visit('?utm_source=ig')).toBe('ig');
        expect(visit('', 'https://www.google.co.kr/')).toBe('google');
        expect(visit('', 'https://m.search.naver.com/search.naver?query=x')).toBe('naver');
        expect(visit('', 'https://www.threads.com/@someone/post/1')).toBe('threads');
        expect(visit('', 'https://l.instagram.com/?u=x')).toBe('ig');
        expect(visit('', 'https://t.co/abc')).toBe('x');
        expect(visit('', 'https://blog.example.org/post')).toBe('referral');
        // Moving within Cherry's own sites is not a channel; an in-app browser still names its app.
        expect(visit('', 'https://cherry.yeosachin.com/', 'Mozilla/5.0 KAKAOTALK 10.4.5')).toBe('kakao');
        expect(visit('', '', 'Mozilla/5.0 Barcelona 289.0.0')).toBe('threads');
        expect(visit('', '', 'Mozilla/5.0 Instagram 300.0')).toBe('ig');
        expect(visit('', '')).toBe('direct');
    });

    it('keeps the first channel of the session until a link brings its own utm_source', async () => {
        const { cherrySessionSource } = await vi.importActual<typeof import('@/lib/services/cherry-visit-source')>('@/lib/services/cherry-visit-source');
        const back = { search: '', referrer: 'https://yeosachin.com/cherry/start', userAgent: 'Mozilla/5.0 Instagram 300.0' };
        expect(cherrySessionSource('meta', back)).toBe('meta');
        expect(cherrySessionSource('direct', back)).toBe('direct');
        expect(cherrySessionSource(null, back)).toBe('ig');
        expect(cherrySessionSource('meta', { ...back, search: '?utm_source=threads' })).toBe('threads');
    });
});
