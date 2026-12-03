import { CHERRY_PUBLIC_HOST, CHERRY_PUBLIC_URL } from '@/lib/constants/cherry-public-url';
import { isJsonRequest } from '@/lib/services/earlybird/contracts';
import { cherryIpHash } from '@/lib/services/cherry/ip-hash';
import { cherryJson } from '@/lib/services/cherry/session';
import { cherryTargetReportSchema, submitCherryTargetReport } from '@/lib/services/cherry/target-reports';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 8192;

/** A report from the monitored account. No sign-in; accepted reports stop the account at once. */
export async function POST(request: Request) {
    // On the Cherry host the handler's own URL is the internal listener, so the public origin is
    // taken from the host header, as the reservation form does.
    const expected = request.headers.get('host') === CHERRY_PUBLIC_HOST ? new URL(CHERRY_PUBLIC_URL).origin : new URL(request.url).origin;
    if (request.headers.get('origin') !== expected) return cherryJson({ code: 'ORIGIN' }, 403);
    if (!isJsonRequest(request)) return cherryJson({ code: 'CONTENT_TYPE' }, 415);
    const text = await request.text().catch(() => '');
    if (Buffer.byteLength(text) > MAX_BYTES) return cherryJson({ code: 'TOO_LARGE' }, 413);
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return cherryJson({ code: 'INVALID' }, 400);
    }
    const parsed = cherryTargetReportSchema.safeParse(body);
    if (!parsed.success) return cherryJson({ code: 'INVALID' }, 400);
    try {
        const outcome = await submitCherryTargetReport(parsed.data, cherryIpHash(request));
        if (outcome === 'invalid_username') return cherryJson({ code: 'USERNAME' }, 400);
        // The same answer whether or not anyone registered the account.
        return cherryJson({ outcome }, outcome === 'limited' ? 429 : 200);
    } catch {
        return cherryJson({ code: 'UNAVAILABLE' }, 503);
    }
}
