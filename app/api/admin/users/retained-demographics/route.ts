import { z } from 'zod';
import { privateJson, requireConsoleOperator } from '@/lib/services/admin/operator-route';
import { isJsonRequest, isSameOriginMutation } from '@/lib/services/earlybird/contracts';
import { supabaseAdmin } from '@/lib/supabase/admin';

const requestSchema = z.object({ userId: z.string().uuid() }).strict();

export async function DELETE(request: Request) {
    if (!isSameOriginMutation(request) || !isJsonRequest(request)) {
        return privateJson({ error: 'Invalid delete request' }, 403);
    }
    const operator = await requireConsoleOperator();
    if (!operator.ok) return operator.response;
    const input = requestSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return privateJson({ error: 'Invalid delete request' }, 400);

    try {
        const { error } = await supabaseAdmin.from('admin_retained_withdrawal_demographics')
            .delete().eq('account_id', input.data.userId);
        return error ? privateJson({ error: 'Delete unavailable' }, 503) : privateJson({ removed: true });
    } catch {
        return privateJson({ error: 'Delete unavailable' }, 503);
    }
}
