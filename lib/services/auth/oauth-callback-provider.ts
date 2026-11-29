import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';

const PKCE_CODE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function resolveOAuthCallbackProvider(code: string): Promise<'google' | 'kakao' | undefined> {
    if (!PKCE_CODE_PATTERN.test(code)) return undefined;

    try {
        const { data, error } = await supabaseAdmin
            .rpc('resolve_oauth_callback_provider_v1', {
                p_code_sha256: createHash('sha256').update(code).digest('hex'),
            })
            .abortSignal(AbortSignal.timeout(2_000));

        if (!error && (data === 'google' || data === 'kakao')) return data;
    } catch {
        // Auth still verifies and exchanges the code. Provider-specific
        // profile updates require positive proof of the provider.
    }
    return undefined;
}
