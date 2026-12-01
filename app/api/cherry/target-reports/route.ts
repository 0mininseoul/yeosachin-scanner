import { cherryIpHash } from '@/lib/services/cherry/ip-hash';
import { cherryJson, readCherryMutation } from '@/lib/services/cherry/session';
import { cherryTargetReportSchema, submitCherryTargetReport } from '@/lib/services/cherry/target-reports';

export const dynamic = 'force-dynamic';

/** A report from the monitored account. No sign-in; accepted reports stop the account at once. */
export async function POST(request: Request) {
    const mutation = await readCherryMutation(request, 8192);
    if (!mutation.ok) return mutation.response;
    const parsed = cherryTargetReportSchema.safeParse(mutation.body);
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
