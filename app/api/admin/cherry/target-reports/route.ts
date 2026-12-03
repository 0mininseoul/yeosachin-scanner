import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { readCherryMutation } from '@/lib/services/cherry/session';
import { recordCherryAudit } from '@/lib/services/cherry/store';
import {
    cherryTargetReportActionSchema, listCherryTargetReports, resolveCherryTargetReport,
} from '@/lib/services/cherry/target-reports';

export const dynamic = 'force-dynamic';

export async function GET() {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    try {
        return privateJson({ reports: await listCherryTargetReports() });
    } catch {
        return privateJson({ error: 'unavailable' }, 503);
    }
}

/** Confirm (permanent block and prorated refund) or release (resume). The operator and time are recorded. */
export async function POST(request: Request) {
    const mutation = await readCherryMutation(request, 2048);
    if (!mutation.ok) return mutation.response;
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const parsed = cherryTargetReportActionSchema.safeParse(mutation.body);
    if (!parsed.success) return privateJson({ error: 'invalid_request' }, 400);
    try {
        const result = await resolveCherryTargetReport(parsed.data, operator.userId);
        await recordCherryAudit(operator.userId, `target_report_${parsed.data.action}`, parsed.data.reportId, result);
        return privateJson(result);
    } catch {
        return privateJson({ error: 'unavailable' }, 503);
    }
}
