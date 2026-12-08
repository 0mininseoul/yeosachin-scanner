import { CHERRY_EVENTS, flushAnalytics, initAmplitude, markAnalyticsIdentityReady, trackEvent } from './analytics';
import { createClient } from '../supabase/client';
import { inject } from '@vercel/analytics';
import { isDevUiTelemetryDisabled } from '../constants/dev-ui';
import { parseReservationSource } from '@/public/cherry/reservation-source.mjs';
import { cherryVisitSource } from './cherry-visit-source';

if (!isDevUiTelemetryDisabled()) inject();

// Resolve the same user identity as the main app before initializing the shared SDK.
// This preserves a signed-in visitor's existing analytics identity.
void (async () => {
    try {
        const auth = createClient().auth;
        let { data: { user }, error } = await auth.getUser();
        if (error && error.name !== 'AuthSessionMissingError') {
            ({ data: { user }, error } = await auth.getUser());
        }
        // A transient auth failure must not be mistaken for logout: that would reset
        // an existing signed-in analytics identity and its device.
        if (error && error.name !== 'AuthSessionMissingError') return;
        if (await initAmplitude(user?.id ?? null)) markAnalyticsIdentityReady();
    } catch {
        // Tracking is best-effort and must not affect the page.
    }
})();
// The Meta A/B arm the server rendered (?v=bf|crush|ex); absent for visitors without one.
const taggedSource = parseReservationSource(new URLSearchParams(window.location.search).get('utm_source'));
const variant = taggedSource || document.documentElement.hasAttribute('data-organic-concept')
    ? undefined
    : document.documentElement.dataset.variant;
// The page the visitor actually saw, ad or not (an organic /ex or ?concept=crush included).
const shown = document.documentElement.dataset.variant;
const concept = shown === 'crush' || shown === 'ex' ? shown : 'bf';

// The first channel of this browser session wins: a later in-site visit says nothing new.
const SOURCE_KEY = 'cherry:analytics:source';
function visitSource(): string {
    const seen = cherryVisitSource({ search: window.location.search, referrer: document.referrer, userAgent: navigator.userAgent });
    try {
        if (seen !== 'direct') window.sessionStorage.setItem(SOURCE_KEY, seen);
        else return window.sessionStorage.getItem(SOURCE_KEY) ?? seen;
    } catch {
        // Storage may be unavailable in in-app or private browsers.
    }
    return seen;
}
const properties = { ...(variant ? { variant } : {}), concept, source: visitSource() };

trackEvent(CHERRY_EVENTS.VIEWED, properties);

// Every call to action leads to the ID field; submitting it is the primary one.
document.addEventListener('click', event => {
    const target = event.target;
    if (target instanceof Element && target.closest('[data-check-cta]')) {
        trackEvent(CHERRY_EVENTS.CTA_CLICKED, properties);
    }
});
// The form leaves the page right away, so it waits (briefly) for this event to be sent first.
window.addEventListener('cherry-check-submitted', event => {
    trackEvent(CHERRY_EVENTS.CTA_CLICKED, properties);
    trackEvent(CHERRY_EVENTS.CHECK_SUBMITTED, properties);
    (event as CustomEvent<{ waitUntil?: (delivery: Promise<unknown>) => void } | null>).detail?.waitUntil?.(flushAnalytics());
});
window.addEventListener('cherry-reservation-submitted', () => trackEvent(CHERRY_EVENTS.RESERVATION_SUBMITTED, properties));
window.addEventListener('cherry-reservation-completed', () => trackEvent(CHERRY_EVENTS.RESERVATION_COMPLETED, properties));
