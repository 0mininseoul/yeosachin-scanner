import { z } from 'zod';
import { genderReviewSchema, saveGenderReviewSchema } from '@/lib/contracts/admin-gender-review';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { isJsonRequest, isSameOriginMutation } from '@/lib/services/earlybird/contracts';
import { supabaseAdmin } from '@/lib/supabase/admin';

type RouteContext = { params: Promise<{ requestId: string }> };
const requestIdSchema = z.string().uuid();

export async function GET(_request: Request, context: RouteContext) {
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const requestId = requestIdSchema.safeParse((await context.params).requestId);
    if (!requestId.success) return privateJson({ error: 'Invalid audit request' }, 400);

    try {
        const { data, error } = await supabaseAdmin.rpc('load_admin_paid_gender_review_v1', {
            p_request_id: requestId.data,
        });
        if (error) return privateJson({ error: 'Review unavailable' }, 503);
        return privateJson(genderReviewSchema.parse(data));
    } catch {
        return privateJson({ error: 'Review unavailable' }, 503);
    }
}

export async function PATCH(request: Request, context: RouteContext) {
    if (!isSameOriginMutation(request) || !isJsonRequest(request)) {
        return privateJson({ error: 'Invalid review request' }, 403);
    }
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const requestId = requestIdSchema.safeParse((await context.params).requestId);
    const input = saveGenderReviewSchema.safeParse(await request.json().catch(() => null));
    if (!requestId.success || !input.success) {
        return privateJson({ error: 'Invalid review request' }, 400);
    }

    try {
        const { data, error } = await supabaseAdmin.rpc('save_admin_paid_gender_review_v1', {
            p_request_id: requestId.data,
            p_bundle_version: input.data.bundleVersion,
            p_expected_revision: input.data.expectedRevision,
            p_operator_id: operator.userId,
            p_changes: input.data.changes,
        });
        if (error?.code === '22023') return privateJson({ error: 'Invalid review candidates' }, 400);
        if (error?.code === '55000' || error?.code === '40001') {
            return privateJson({ error: 'Review is no longer editable or has changed' }, 409);
        }
        if (error) return privateJson({ error: 'Review unavailable' }, 503);
        return privateJson(genderReviewSchema.parse(data));
    } catch {
        return privateJson({ error: 'Review unavailable' }, 503);
    }
}
