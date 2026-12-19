import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import {
    cherryAdminActionSchema, loadCherryAdminOverview, loadCherryLookupPreview, loadCherryMembers, loadCherrySubscriptionHistory, loadCherryTargetChecks,
    runCherryAdminAction,
} from '@/lib/services/cherry/admin';
import { loadCherrySubscriptionActivity } from '@/lib/services/cherry/admin-activity';
import { loadCherryMemberStats } from '@/lib/services/cherry/admin-member-stats';
import { loadCherrySupportWaitlists } from '@/lib/services/cherry/admin-waitlists';
import { readCherryMutation } from '@/lib/services/cherry/session';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const search = new URL(request.url).searchParams;
    const records = { query: search.get('q') ?? undefined, page: search.get('page') ?? undefined };
    try {
        if (search.get('view') === 'waitlists') return privateJson(await loadCherrySupportWaitlists());
        if (search.get('view') === 'members') return privateJson(await loadCherryMembers(records));
        if (search.get('view') === 'member-stats') return privateJson(await loadCherryMemberStats());
        if (search.get('view') === 'subscriptions') return privateJson(await loadCherrySubscriptionHistory({
            ...records, status: search.get('status') ?? undefined, plan: search.get('plan') ?? undefined,
        }));
        if (search.get('view') === 'lookups') return privateJson(await loadCherryTargetChecks({ ...records, result: search.get('result') ?? undefined }));
        if (search.get('view') === 'activity') {
            const activity = await loadCherrySubscriptionActivity(search.get('id'));
            return activity ? privateJson(activity) : privateJson({ error: 'not_found' }, 404);
        }
        if (search.get('view') === 'lookup') {
            const preview = await loadCherryLookupPreview(search.get('id'));
            return preview ? privateJson(preview) : privateJson({ error: 'not_found' }, 404);
        }
        return privateJson(await loadCherryAdminOverview());
    } catch {
        return privateJson({ error: 'unavailable' }, 503);
    }
}

export async function POST(request: Request) {
    const mutation = await readCherryMutation(request, 4096);
    if (!mutation.ok) return mutation.response;
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const parsed = cherryAdminActionSchema.safeParse(mutation.body);
    if (!parsed.success) return privateJson({ error: 'invalid_request' }, 400);
    try {
        return privateJson({ outcome: await runCherryAdminAction(parsed.data, operator.userId) });
    } catch {
        return privateJson({ error: 'unavailable' }, 503);
    }
}
