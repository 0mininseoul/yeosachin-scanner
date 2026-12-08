import 'server-only';

import { createHash } from 'node:crypto';
import { z } from 'zod';

// Reads the production OpenRouter key's own limit, balance and expiry (free, no model call).
// The key never leaves this module: callers get a 12-character SHA-256 reference instead.
const OPENROUTER_KEY_STATUS_URL = 'https://openrouter.ai/api/v1/key';
const STATUS_TIMEOUT_MS = 5_000;

// limit and limit_remaining must be present (null means no limit), so a renamed or missing
// field fails loudly instead of turning the balance alert off.
const usd = z.number().finite().nullable();
const keyStatusSchema = z.object({
    data: z.object({
        limit: usd,
        limit_remaining: usd,
        usage_daily: usd.optional(),
        expires_at: z.string().nullable().optional(),
    }).refine(data => data.limit === null || data.limit_remaining !== null),
});

export interface OpenRouterKeyStatus {
    keyRef: string;
    limitUsd: number | null;
    remainingUsd: number | null;
    usageDailyUsd: number | null;
    expiresAt: string | null;
}

export function openRouterKeyRef(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/**
 * Returns null when this process has no OpenRouter key. Throws an Error whose message is a
 * code (OPENROUTER_KEY_STATUS_HTTP_<status> or OPENROUTER_KEY_STATUS_INVALID) otherwise.
 */
export async function readOpenRouterKeyStatus(options: {
    env?: NodeJS.ProcessEnv;
    fetcher?: typeof fetch;
} = {}): Promise<OpenRouterKeyStatus | null> {
    const key = (options.env ?? process.env).ANALYSIS_MONOGPT_OPENROUTER_KEY?.trim();
    if (!key?.startsWith('sk-or-v1-')) return null;
    const response = await (options.fetcher ?? fetch)(OPENROUTER_KEY_STATUS_URL, {
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OPENROUTER_KEY_STATUS_HTTP_${response.status}`);
    const parsed = keyStatusSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new Error('OPENROUTER_KEY_STATUS_INVALID');
    const { data } = parsed.data;
    const expiresAt = data.expires_at ? new Date(data.expires_at) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) throw new Error('OPENROUTER_KEY_STATUS_INVALID');
    return {
        keyRef: openRouterKeyRef(key),
        limitUsd: data.limit,
        remainingUsd: data.limit_remaining,
        usageDailyUsd: data.usage_daily ?? null,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
    };
}
