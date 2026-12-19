/**
 * Last-visit bookkeeping for the analyzer (the console 유저 DB's 최근 방문일자). Dependency-free so the request proxy
 * can use it: the proxy asks shouldNoteAnalyzerVisit, then calls note_analyzer_visit() with the member's session.
 */
import { isCherryPath } from '@/lib/services/cherry/paths';

/** Set after a recorded visit so the next 10 minutes of pages skip the database. */
export const ANALYZER_VISIT_COOKIE = 'analyzer_visit_noted';
export const ANALYZER_VISIT_INTERVAL_SECONDS = 10 * 60;

const NOT_ANALYZER = /^\/(?:api|auth|admin[^/]*|dev-ui|share|_next|static)(?:\/|$)/;

/** A signed-in page view of an analyzer screen: not Cherry, not the console, not a prefetch, not within the interval. */
export function shouldNoteAnalyzerVisit(request: {
    method: string;
    nextUrl: { pathname: string };
    headers: Headers;
    cookies: { has(name: string): boolean };
}): boolean {
    if (request.method !== 'GET' || request.cookies.has(ANALYZER_VISIT_COOKIE)) return false;
    const path = request.nextUrl.pathname;
    if (isCherryPath(path) || NOT_ANALYZER.test(path)) return false;
    const purpose = `${request.headers.get('purpose') ?? ''} ${request.headers.get('sec-purpose') ?? ''}`.toLowerCase();
    return !request.headers.has('next-router-prefetch') && !purpose.includes('prefetch');
}
