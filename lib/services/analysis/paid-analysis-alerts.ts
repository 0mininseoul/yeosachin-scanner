import 'server-only';

import { formatKst } from '@/lib/services/identity/kakao-signup-discord';
import { categorizeAnalysisFailureCode, rootAnalysisFailureCode } from '@/lib/services/analysis/failure-categories';
import { loadPaidAnalysisFailureCauses } from '@/lib/services/analysis/failure-cause-read';
import { readOpenRouterKeyStatus } from '@/lib/services/ai/openrouter-key-status';
import { supabaseAdmin } from '@/lib/supabase/admin';

// Operator alerts for paid orders that stopped in manual review (including those whose
// target turned private or vanished and now wait for a Groble refund) or are still running
// 30 minutes after payment, for daily AI spend nearing its safety ceiling and for the
// OpenRouter key running low or expiring. The paid worker's five-minute recovery sweep
// delivers them. Messages carry only an order reference, plan, times, state, error codes, the
// failure category, the failed pipeline job, a 12-character key reference and dollar totals:
// never buyer data, target accounts, URLs or the key itself.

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
    /** Root cause from the failure receipt, added after the claim for stopped orders. */
    failure_error_code?: string | null;
    failed_job_key?: string | null;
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

// A private or missing target moved the paid order to refund_pending. Groble has no
// seller refund API, so the operator refunds it by hand.
const REFUND_TITLES: Readonly<Record<string, string>> = {
    TARGET_PRIVATE: '💸 대상 계정이 비공개로 바뀌어 환불이 필요해요',
    TARGET_NOT_FOUND: '💸 대상 계정을 찾을 수 없어 환불이 필요해요',
};

function elapsedMinutes(from: string, now: Date): string {
    const minutes = Math.max(0, Math.floor((now.getTime() - new Date(from).getTime()) / 60_000));
    return minutes >= 120 ? `${Math.floor(minutes / 60)}시간 ${minutes % 60}분` : `${minutes}분`;
}

function validCode(value: string | null | undefined): string | null {
    return value && /^[A-Z][A-Z0-9_]{2,63}$/.test(value) ? value : null;
}

function safeCode(value: string | null): string {
    return validCode(value) ?? '-';
}

export function buildPaidAnalysisAlertPayload(item: PaidAnalysisAlertItem, now = new Date()) {
    const stopped = item.kind === 'manual_review';
    const refundTitle = stopped && item.last_error_code ? REFUND_TITLES[item.last_error_code] : undefined;
    const fields = [
        { name: '주문', value: `\`${item.order_ref.replace(/[^0-9a-f]/g, '').slice(0, 8)}\``, inline: true },
        { name: '상품', value: PLAN_NAMES[item.plan_id] ?? '기타', inline: true },
        {
            name: '현재 상태',
            value: refundTitle ? '환불 대기' : FULFILLMENT_STATES[item.fulfillment_status] ?? '기타',
            inline: true,
        },
        { name: '결제 시각', value: formatKst(new Date(item.paid_at)), inline: false },
        { name: '결제 후 경과', value: elapsedMinutes(item.paid_at, now), inline: true },
    ];
    let urgent = false;
    if (stopped) {
        fields.push({ name: '오류 코드', value: safeCode(item.last_error_code), inline: true });
        const rootCode = rootAnalysisFailureCode({
            failureErrorCode: validCode(item.failure_error_code),
            fulfillmentErrorCode: validCode(item.last_error_code),
        });
        if (rootCode && rootCode !== item.last_error_code) {
            fields.push({ name: '원인 코드', value: rootCode, inline: true });
        }
        const category = categorizeAnalysisFailureCode(rootCode);
        urgent = category.alertRoute === 'operator_urgent';
        fields.push({ name: '분류', value: category.label, inline: true });
        if (item.failed_job_key && /^[a-z0-9][a-z0-9:._-]{0,79}$/.test(item.failed_job_key)) {
            fields.push({ name: '실패 단계', value: `\`${item.failed_job_key}\``, inline: true });
        }
    }
    if (refundTitle) {
        fields.push({
            name: '할 일',
            value: '구매자 화면에 이미 전액 환불 안내가 나갔어요. 콘솔에서 주문 확인 → 그로블 판매 관리에서 전액 환불',
            inline: false,
        });
    }
    if (!stopped && item.capacity_queued_at && !item.capacity_first_started_at) {
        fields.push({ name: '동시 실행 대기', value: elapsedMinutes(item.capacity_queued_at, now), inline: true });
    }
    return {
        embeds: [{
            title: refundTitle ?? (stopped
                ? `🚨 ${urgent ? '[긴급·다른 주문도 영향 가능] ' : ''}유료 분석이 멈춰 수동 검토로 넘어갔어요`
                : '⏳ 유료 분석이 결제 후 30분 넘게 끝나지 않았어요'),
            color: refundTitle ? 0x5865F2 : stopped ? 0xED4245 : 0xFEE75C,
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

interface ClaimedAlert {
    id: string;
    claim_token: string;
    attempts: number;
}

async function finish(
    completeRpc: string,
    item: ClaimedAlert,
    outcome: FinishOutcome,
    failureCode: string | null = null,
    retryAfter = 0,
): Promise<void> {
    try {
        const { error } = await supabaseAdmin.rpc(completeRpc, {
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
async function sendClaimedItem<T extends ClaimedAlert>(
    item: T,
    completeRpc: string,
    buildPayload: (item: T) => unknown,
    config: DiscordConfig,
    fetcher: typeof fetch,
): Promise<boolean> {
    const done = (outcome: FinishOutcome, failureCode: string | null = null, retryAfter = 0) =>
        finish(completeRpc, item, outcome, failureCode, retryAfter);
    let body: string;
    try {
        body = JSON.stringify(buildPayload(item));
    } catch {
        await done('failed', 'ALERT_PAYLOAD_INVALID');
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
            await done('sent');
            return true;
        }
        if (response.status === 429 && item.attempts < MAX_DELIVERY_ATTEMPTS) {
            await done('retry', 'RATE_LIMITED', retryAfterSeconds(response));
            return false;
        }
        const code = response.status >= 500
            ? 'DISCORD_5XX_AMBIGUOUS'
            : response.status === 429 ? 'DISCORD_RATE_LIMITED' : 'DISCORD_REJECTED';
        await done(response.status >= 500 ? 'ambiguous_failed' : 'failed', code);
        operationalFailure(code);
        return false;
    } catch {
        await done('ambiguous_failed', 'DISCORD_TIMEOUT_OR_NETWORK_AMBIGUOUS');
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

    const stoppedIds = claimed.filter(item => item.kind === 'manual_review').map(item => item.id);
    if (stoppedIds.length) {
        // Fail-open: without the receipt the alert still carries the fulfillment code.
        const causes = new Map((await loadPaidAnalysisFailureCauses({ alertIds: stoppedIds }))
            .flatMap(cause => (cause.alertId ? [[cause.alertId, cause] as const] : [])));
        claimed = claimed.map(item => {
            const cause = causes.get(item.id);
            return cause
                ? { ...item, failure_error_code: cause.failureErrorCode, failed_job_key: cause.failedJobKey }
                : item;
        });
    }

    const sent = await Promise.all(claimed.map(item => sendClaimedItem(
        item,
        'complete_paid_analysis_alert_v1',
        (claimedItem: PaidAnalysisAlertItem) => buildPaidAnalysisAlertPayload(claimedItem),
        config,
        options.fetcher ?? fetch,
    )));
    return { enabled: true, claimed: claimed.length, failed: sent.filter(ok => !ok).length };
}

// Daily AI spend alerts (migration 20261208110000). One alert per UTC budget day and level:
// warn (spend reached warn_ratio of the hard ceiling), ceiling (98% of it: paid orders are
// about to wait) and paid_average (ten or more paid orders averaging warn_ratio of the allowance).

export type AiBudgetAlertLevel =
    | 'warn' | 'ceiling' | 'paid_average'
    // OpenRouter key alerts (migration 20261208115000): balance under the floor, under a couple of
    // days of recent spend, or the key expiring soon.
    | 'key_floor' | 'key_low' | 'key_expiring';

export interface AiBudgetAlertItem extends ClaimedAlert {
    level: AiBudgetAlertLevel;
    day_key: string;
    spent_usd: number | string | null;
    paid_spent_usd: number | string | null;
    paid_orders: number | null;
    hard_ceiling_usd: number | string | null;
    paid_order_allowance_usd: number | string | null;
    warn_ratio: number | string | null;
    key_ref?: string | null;
    key_limit_usd?: number | string | null;
    key_remaining_usd?: number | string | null;
    key_usage_daily_usd?: number | string | null;
    key_expires_at?: string | null;
    key_recent_daily_usd?: number | string | null;
    key_ledger_today_usd?: number | string | null;
}

function amount(value: number | string | null): number | null {
    const parsed = typeof value === 'string' ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

function usd(value: number | null): string {
    return value === null ? '-' : `$${value.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}`;
}

/** The UTC budget day runs from 09:00 KST on that date to 09:00 KST the next day. */
function budgetDayWindow(dayKey: string): string {
    const start = new Date(`${dayKey.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(start.getTime())) return '-';
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    return `${formatKst(start)} ~ ${formatKst(end)}`;
}

function buildProviderKeyAlertPayload(item: AiBudgetAlertItem, now: Date) {
    const remaining = amount(item.key_remaining_usd ?? null);
    const recentDaily = amount(item.key_recent_daily_usd ?? null);
    const keyToday = amount(item.key_usage_daily_usd ?? null);
    const ledgerToday = amount(item.key_ledger_today_usd ?? null);
    const expires = item.key_expires_at ? new Date(item.key_expires_at) : null;
    const expiresValid = expires !== null && !Number.isNaN(expires.getTime());
    const daysLeft = expiresValid ? Math.max(0, (expires.getTime() - now.getTime()) / 86_400_000) : null;
    const keyRef = item.key_ref && /^[0-9a-f]{12}$/.test(item.key_ref) ? `\`${item.key_ref}\`` : '-';
    const titles: Readonly<Record<string, string>> = {
        key_floor: '🚨 OpenRouter 키 남은 한도가 최소선 아래예요. 바닥난 뒤 Vertex 대체도 답하지 못하면 OpenAI 대체가 없는 판독(featureAnalysis 등)이 402로 멈춰요',
        key_low: '⚠️ OpenRouter 키 남은 한도가 최근 사용량 기준 며칠 안에 바닥나요',
        key_expiring: '⚠️ OpenRouter 키가 곧 만료돼요. 만료된 뒤 Vertex 대체도 답하지 못하면 OpenAI 대체가 없는 판독이 멈춰요',
    };
    return {
        embeds: [{
            title: titles[item.level] ?? '⚠️ OpenRouter 키 알림',
            description: '새 키: MonoGPT에서 발급 → Secret Manager `analysis-monogpt-openrouter` 새 버전 → paid·preflight 워커를 그 버전으로 배포. 기준: vertex_ai_budget_day_policy (provider_key_floor_usd · provider_key_low_days · provider_key_expiry_days)',
            color: item.level === 'key_floor' ? 0xED4245 : 0xFEE75C,
            fields: [
                { name: '키', value: keyRef, inline: true },
                { name: '남은 한도', value: usd(remaining), inline: true },
                { name: '키 한도', value: usd(amount(item.key_limit_usd ?? null)), inline: true },
                { name: '하루 사용량(판정 기준)', value: usd(recentDaily), inline: true },
                {
                    name: '남은 일수(추정)',
                    value: remaining !== null && recentDaily ? `약 ${(Math.max(0, remaining) / recentDaily).toFixed(1)}일` : '-',
                    inline: true,
                },
                {
                    name: '만료',
                    value: expiresValid ? `${formatKst(expires)} · ${daysLeft!.toFixed(1)}일 남음` : '없음',
                    inline: false,
                },
                { name: '오늘 키 사용액(UTC 하루)', value: usd(keyToday), inline: true },
                { name: '오늘 원장 지출', value: usd(ledgerToday), inline: true },
                {
                    name: '원장 밖 지출(추정)',
                    value: keyToday !== null && ledgerToday !== null ? usd(Math.max(0, keyToday - ledgerToday)) : '-',
                    inline: true,
                },
            ],
        }],
        allowed_mentions: { parse: [] },
    };
}

export function buildAiBudgetAlertPayload(item: AiBudgetAlertItem, now = new Date()) {
    if (item.level === 'key_floor' || item.level === 'key_low' || item.level === 'key_expiring') {
        return buildProviderKeyAlertPayload(item, now);
    }
    const spent = amount(item.spent_usd);
    const ceiling = amount(item.hard_ceiling_usd);
    const paidSpent = amount(item.paid_spent_usd);
    const allowance = amount(item.paid_order_allowance_usd);
    const ratio = amount(item.warn_ratio);
    const paidOrders = Number.isSafeInteger(item.paid_orders) ? item.paid_orders as number : null;
    const titles: Readonly<Record<'warn' | 'ceiling' | 'paid_average', string>> = {
        warn: `⚠️ 오늘 AI 지출이 안전 상한의 ${ratio === null ? '경고선' : `${Math.round(ratio * 100)}%`}를 넘었어요`,
        ceiling: '🚨 오늘 AI 지출이 안전 상한에 닿았어요. 유료 분석이 대기할 수 있어요',
        paid_average: '⚠️ 유료 주문당 AI 지출이 허용액에 가까워요',
    };
    return {
        embeds: [{
            title: titles[item.level as keyof typeof titles] ?? '⚠️ AI 일일 지출 알림',
            description: '조정: vertex_ai_budget_day_policy (hard_ceiling_usd · paid_order_allowance_usd · enabled)',
            color: item.level === 'ceiling' ? 0xED4245 : 0xFEE75C,
            fields: [
                { name: '예산일', value: budgetDayWindow(item.day_key), inline: false },
                { name: '오늘 AI 지출', value: usd(spent), inline: true },
                { name: '안전 상한', value: usd(ceiling), inline: true },
                { name: '유료 주문', value: paidOrders === null ? '-' : `${paidOrders}건`, inline: true },
                {
                    name: '유료 주문당 평균',
                    value: usd(paidOrders && paidSpent !== null ? paidSpent / paidOrders : null),
                    inline: true,
                },
                { name: '주문당 허용액', value: usd(allowance), inline: true },
            ],
        }],
        allowed_mentions: { parse: [] },
    };
}

export interface AiBudgetAlertSummary extends PaidAnalysisAlertSummary {
    /** recorded: key status stored; no_key: this process has no OpenRouter key; failed: not read or not stored. */
    keyStatus?: 'recorded' | 'no_key' | 'failed';
}

async function recordProviderKeyStatus(
    env: NodeJS.ProcessEnv,
    fetcher: typeof fetch,
): Promise<NonNullable<AiBudgetAlertSummary['keyStatus']>> {
    let status;
    try {
        status = await readOpenRouterKeyStatus({ env, fetcher });
    } catch {
        operationalFailure('AI_PROVIDER_KEY_STATUS_FAILED');
        return 'failed';
    }
    if (!status) return 'no_key';
    try {
        const { error } = await supabaseAdmin.rpc('record_ai_provider_key_status_v1', {
            p_key_ref: status.keyRef,
            p_limit_usd: status.limitUsd,
            p_remaining_usd: status.remainingUsd,
            p_usage_daily_usd: status.usageDailyUsd,
            p_expires_at: status.expiresAt,
        });
        if (!error) return 'recorded';
    } catch {
        // Reported below.
    }
    operationalFailure('AI_PROVIDER_KEY_RECORD_FAILED');
    return 'failed';
}

/**
 * Records the OpenRouter key's status, enqueues today's AI spend and key alerts and delivers up
 * to `limit` of them. Never throws: an alert problem must not change the recovery sweep's result.
 */
export async function deliverAiBudgetAlerts(options: {
    limit?: number;
    fetcher?: typeof fetch;
    /** Reads the OpenRouter key status; separate from the Discord fetcher. */
    keyFetcher?: typeof fetch;
    env?: NodeJS.ProcessEnv;
} = {}): Promise<AiBudgetAlertSummary> {
    const env = options.env ?? process.env;
    const config = configuredDiscord(env);
    if (!config) return { enabled: false, claimed: 0, failed: 0 };

    // Queue today's OpenRouter key balance and expiry alerts before claiming.
    const keyStatus = await recordProviderKeyStatus(env, options.keyFetcher ?? fetch);

    let claimed: AiBudgetAlertItem[];
    try {
        const { data, error } = await supabaseAdmin.rpc('claim_vertex_ai_budget_alerts_v2', {
            p_limit: Math.max(1, Math.min(options.limit ?? 3, 10)),
        });
        if (error) {
            operationalFailure('AI_BUDGET_OUTBOX_CLAIM_FAILED');
            return { enabled: true, claimed: 0, failed: 1, keyStatus };
        }
        claimed = (data ?? []) as AiBudgetAlertItem[];
    } catch {
        operationalFailure('AI_BUDGET_OUTBOX_CLAIM_FAILED');
        return { enabled: true, claimed: 0, failed: 1, keyStatus };
    }

    const sent = await Promise.all(claimed.map(item => sendClaimedItem(
        item,
        'complete_vertex_ai_budget_alert_v1',
        buildAiBudgetAlertPayload,
        config,
        options.fetcher ?? fetch,
    )));
    return { enabled: true, claimed: claimed.length, failed: sent.filter(ok => !ok).length, keyStatus };
}
