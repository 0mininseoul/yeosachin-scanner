import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { signOutHere } from '@/lib/supabase/sign-out-here';
import { CHERRY_WITHDRAWAL_REASON_MAX_LENGTH } from '@/lib/contracts/cherry-withdrawal';
import { saveCherryWithdrawalReason } from '@/lib/services/cherry/account';
import { isJsonRequest, isSameOriginMutation } from '@/lib/services/earlybird/contracts';
import {
    AccountDeletionError,
    deleteAccountPermanently,
} from '@/lib/services/identity/account-deletion';

const bodySchema = z.object({
    confirmation: z.literal('탈퇴'),
    /** Cherry asks why; a blank answer is left out. */
    reason: z.string().trim().min(1).max(CHERRY_WITHDRAWAL_REASON_MAX_LENGTH).optional(),
}).strict();

/** The member has left by now, so a reason that cannot be stored never changes the answer. */
async function keepReason(userId: string, reason: string | undefined): Promise<void> {
    if (!reason) return;
    try {
        await saveCherryWithdrawalReason(userId, reason);
    } catch {
        console.error('[account-deletion] withdrawal reason not stored');
    }
}

export async function POST(request: Request) {
    if (!isSameOriginMutation(request) || !isJsonRequest(request)) {
        return NextResponse.json({ code: 'ACCOUNT_DELETION_REQUEST_REJECTED' }, { status: 403 });
    }

    const body = bodySchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
        return NextResponse.json({ code: 'ACCOUNT_DELETION_CONFIRMATION_REQUIRED' }, { status: 400 });
    }

    const supabase = await createClient();
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) {
        return NextResponse.json({ code: 'ACCOUNT_DELETION_AUTH_REQUIRED' }, { status: 401 });
    }

    try {
        await deleteAccountPermanently(user.id);
        await keepReason(user.id, body.data.reason);
        await signOutHere(supabase);
        return NextResponse.json({ deleted: true });
    } catch (deletionError) {
        const code = deletionError instanceof AccountDeletionError
            ? deletionError.code
            : 'ACCOUNT_DELETION_FAILED';
        // Nothing failed: an operator or test account is not one that leaves this way.
        if (code === 'ACCOUNT_DELETION_NOT_ALLOWED') return NextResponse.json({ code }, { status: 403 });
        console.error('[account-deletion] request failed', { code });
        // Both stop after the member's record was erased: the script finishes them, and it never hears the reason.
        if (code === 'ACCOUNT_DELETION_AUTH_DELETE_FAILED' || code === 'ACCOUNT_DELETION_COMPLETION_FAILED') {
            await keepReason(user.id, body.data.reason);
        }
        // The account is already gone and only clean-up is left (scripts/retry-account-deletions.ts finishes it).
        // Asked to try again, the member would have to sign up anew to do so.
        if (code === 'ACCOUNT_DELETION_COMPLETION_FAILED') {
            await signOutHere(supabase);
            return NextResponse.json({ deleted: true });
        }
        return NextResponse.json({ code }, { status: 503 });
    }
}
