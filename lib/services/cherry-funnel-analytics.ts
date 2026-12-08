import { CHERRY_EVENTS, trackEvent } from './analytics';
import { availableAnalyticsStorage, tryClaimAnalyticsEvent, type AnalyticsStorage } from './analytics-funnel';

/** The Cherry page a screen speaks for: bf (남친), crush (짝남) or ex (전남친). */
export type CherryConcept = 'bf' | 'crush' | 'ex';

const SUBJECT_CONCEPTS: Readonly<Record<string, CherryConcept>> = { 남친: 'bf', 짝남: 'crush', 전남친: 'ex' };

export function cherryConceptFor(subject: string): CherryConcept {
    return SUBJECT_CONCEPTS[subject] ?? 'bf';
}

type CherryEvent = (typeof CHERRY_EVENTS)[keyof typeof CHERRY_EVENTS];

const claimed = new Set<string>();

/**
 * One event per lookup (or per lookup's plan card) in this browser session, so a reload of
 * `?check=` or a remount does not count the same step twice. Memory covers browsers without storage.
 */
export function trackCherryOnce(
    event: CherryEvent, key: string, properties: Record<string, unknown>, storage: AnalyticsStorage | null = availableAnalyticsStorage(),
): boolean {
    const claim = `amplitude:${event}:${key}`;
    if (claimed.has(claim) || !tryClaimAnalyticsEvent(storage, claim)) return false;
    claimed.add(claim);
    trackEvent(event, properties);
    return true;
}

/** Storage that outlives the tab, for steps a member can reach again from an old link. */
export function lastingCherryStorage(): AnalyticsStorage | null {
    if (typeof window === 'undefined') return null;
    try {
        return window.localStorage;
    } catch {
        return null;
    }
}
