import 'server-only';

import { formatKst } from '@/lib/services/identity/kakao-signup-discord';
import { supabaseAdmin } from '@/lib/supabase/admin';

// Operator alerts for paid orders that stopped in manual review or are still running
// 30 minutes after payment. The paid worker's five-minute recovery sweep delivers them.
// Messages carry only an order reference, plan, times, state and error code: never
// buyer data, target accounts or URLs.

const MAX_DELIVERY_ATTEMPTS = 3;
const DISCORD_TIMEOUT_MS = 10_000;

export interface PaidAnalysisAlertItem {
    id: string;
    claim_token: string;
    attempts: number;
    kind: 'manual_review' | 'slow';
    order_ref: string;
    plan_id: string;
    paid_at: string;
    fulfillment_status: string;
    last_error_code: string | null;
    capacity_queued_at: string | null;
    capacity_first_started_at: string | null;
}

export interface PaidAnalysisAlertSummary {
    enabled: boolean;
    claimed: number;
    failed: number;
}

interface DiscordConfig {
    botToken: string;
    channelId: string;
}

type FinishOutcome = 'sent' | 'retry' | 'failed' | 'ambiguous_failed';

function configuredDiscord(env: NodeJS.ProcessEnv): DiscordConfig | null {
    if (env.PAID_ANALYSIS_ALERT_DISCORD_ENABLED !== 'true') return null;
    const botToken = env.PAID_ANALYSIS_ALERT_DISCORD_BOT_TOKEN?.trim();
    const channelId = env.PAID_ANALYSIS_ALERT_DISCORD_CHANNEL_ID?.trim();
    if (!botToken || !channelId || !/^\d{5,25}$/.test(channelId)) return null;
    return { botToken, channelId };
}

const PLAN_NAMES: Readonly<Record<string, string>> = {
    basic: 'Basic',
    standard: 'Standard',
    plus: 'Plus',
};

const FULFILLMENT_STATES: Readonly<Record<string, string>> = {
    admission_pending: '실행 대기',
    retryable_failure: '재시도 대기',
    analysis_in_progress: '분석 중',
    manual_review: '수동 검토',
    completed: '완료',
};

function elapsedMinutes(from: string, now: Date): string {
    const minutes = Math.max(0, Math.floor((now.getTime() - new Date(from).getTime()) / 60_000));
    return minutes >= 120 ? `${Math.floor(minutes / 60)}시간 ${minutes % 60}분` : `${minutes}분`;
}

function safeCode(value: string | null): string {
    return value && /^[A-Z][A-Z0-9_]{2,63}$/.test(value) ? value : '-';
}

export function buildPaidAnalysisAlertPayload(item: PaidAnalysisAlertItem, now = new Date()) {
    const stopped = item.kind === 'manual_review';
    const fields = [
        { name: '주문', value: `\`${item.order_ref.replace(/[^0-9a-f]/g, '').slice(0, 8)}\``, inline: true },
        { name: '상품', value: PLAN_NAMES[item.plan_id] ?? '기타', inline: true },
        { name: '현재 상태', value: FULFILLMENT_STATES[item.fulfillment_status] ?? '기타', inline: true },
        { name: '결제 시각', value: formatKst(new Date(item.paid_at)), inline: false },
        { name: '결제 후 경과', value: elapsedMinutes(item.paid_at, now), inline: true },
    ];
    if (stopped) fields.push({ name: '오류 코드', value: safeCode(item.last_error_code), inline: true });
    if (!stopped && item.capacity_queued_at && !item.capacity_first_started_at) {
        fields.push({ name: '동시 실행 대기', value: elapsedMinutes(item.capacity_queued_at, now), inline: true });
    }
    return {
        embeds: [{
            title: stopped
                ? '🚨 유료 분석이 멈춰 수동 검토로 넘어갔어요'
                : '⏳ 유료 분석이 결제 후 30분 넘게 끝나지 않았어요',
            color: stopped ? 0xED4245 : 0xFEE75C,
            fields,
        }],
        allowed_mentions: { parse: [] },
    };
}

function operationalFailure(code: string): void {
    // Never log the token, the channel, Discord's response body or order data here.
    console.error('[paid-analysis-alert] delivery failed', { code });
}

function retryAfterSeconds(response: Response): number {
    const header = response.headers.get('retry-after');
    const seconds = header === null || header.trim() === '' ? Number.NaN : Number(header);
    return Number.isFinite(seconds) ? Math.min(900, Math.max(1, Math.ceil(seconds))) : 60;
}

async function finish(
    item: PaidAnalysisAlertItem,
    outcome: FinishOutcome,
    failureCode: string | null = null,
    retryAfter = 0,
): Promise<void> {
    try {
        const { error } = await supabaseAdmin.rpc('complete_paid_analysis_alert_v1', {
            p_id: item.id,
            p_claim_token: item.claim_token,
            p_outcome: outcome,
            p_failure_code: failureCode,
            p_retry_after_seconds: retryAfter,
        });
        if (error) operationalFailure('OUTBOX_COMPLETE_FAILED');
    } catch {
        operationalFailure('OUTBOX_COMPLETE_FAILED');
    }
}

/** Returns true when the alert reached Discord. */
async function sendClaimedItem(
    item: PaidAnalysisAlertItem,
    config: DiscordConfig,
    fetcher: typeof fetch,
): Promise<boolean> {
    let body: string;
    try {
        body = JSON.stringify(buildPaidAnalysisAlertPayload(item));
    } catch {
        await finish(item, 'failed', 'ALERT_PAYLOAD_INVALID');
        operationalFailure('ALERT_PAYLOAD_INVALID');
        return false;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DISCORD_TIMEOUT_MS);
    try {
        const response = await fetcher(
            `https://discord.com/api/v10/channels/${encodeURIComponent(config.channelId)}/messages`,
            {
                method: 'POST',
                headers: { Authorization: `Bot ${config.botToken}`, 'content-type': 'application/json' },
                body,
                signal: controller.signal,
            },
        );
        if (response.ok) {
            await finish(item, 'sent');
            return true;
        }
        if (response.status === 429 && item.attempts < MAX_DELIVERY_ATTEMPTS) {
            await finish(item, 'retry', 'RATE_LIMITED', retryAfterSeconds(response));
            return false;
        }
        const code = response.status >= 500
            ? 'DISCORD_5XX_AMBIGUOUS'
            : response.status === 429 ? 'DISCORD_RATE_LIMITED' : 'DISCORD_REJECTED';
        await finish(item, response.status >= 500 ? 'ambiguous_failed' : 'failed', code);
        operationalFailure(code);
        return false;
    } catch {
        await finish(item, 'ambiguous_failed', 'DISCORD_TIMEOUT_OR_NETWORK_AMBIGUOUS');
        operationalFailure('DISCORD_TIMEOUT_OR_NETWORK_AMBIGUOUS');
        return false;
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Enqueues alerts for qualifying paid orders and delivers up to `limit` of them.
 * Never throws: an alert problem must not change the recovery sweep's result.
 */
export async function deliverPaidAnalysisAlerts(options: {
    limit?: number;
    fetcher?: typeof fetch;
    env?: NodeJS.ProcessEnv;
} = {}): Promise<PaidAnalysisAlertSummary> {
    const config = configuredDiscord(options.env ?? process.env);
    if (!config) return { enabled: false, claimed: 0, failed: 0 };

    let claimed: PaidAnalysisAlertItem[];
    try {
        const { data, error } = await supabaseAdmin.rpc('claim_paid_analysis_alerts_v1', {
            p_limit: Math.max(1, Math.min(options.limit ?? 5, 10)),
        });
        if (error) {
            operationalFailure('OUTBOX_CLAIM_FAILED');
            return { enabled: true, claimed: 0, failed: 1 };
        }
        claimed = (data ?? []) as PaidAnalysisAlertItem[];
    } catch {
        operationalFailure('OUTBOX_CLAIM_FAILED');
        return { enabled: true, claimed: 0, failed: 1 };
    }

    const sent = await Promise.all(
        claimed.map(item => sendClaimedItem(item, config, options.fetcher ?? fetch)),
    );
    return { enabled: true, claimed: claimed.length, failed: sent.filter(ok => !ok).length };
}
