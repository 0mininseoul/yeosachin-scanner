import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.rpc } }));

import {
    buildAiBudgetAlertPayload,
    buildPaidAnalysisAlertPayload,
    deliverAiBudgetAlerts,
    deliverPaidAnalysisAlerts,
    type AiBudgetAlertItem,
    type PaidAnalysisAlertItem,
} from '@/lib/services/analysis/paid-analysis-alerts';

const env = {
    PAID_ANALYSIS_ALERT_DISCORD_ENABLED: 'true',
    PAID_ANALYSIS_ALERT_DISCORD_BOT_TOKEN: 'bot-token',
    PAID_ANALYSIS_ALERT_DISCORD_CHANNEL_ID: '123456789012345678',
} as unknown as NodeJS.ProcessEnv;

function item(overrides: Partial<PaidAnalysisAlertItem> = {}): PaidAnalysisAlertItem {
    return {
        id: 'alert-1',
        claim_token: 'claim-1',
        attempts: 1,
        kind: 'manual_review',
        order_ref: '6233cc12',
        plan_id: 'basic',
        paid_at: '2026-12-06T02:31:00+09:00',
        fulfillment_status: 'manual_review',
        last_error_code: 'ANALYSIS_FAILED',
        capacity_queued_at: null,
        capacity_first_started_at: null,
        ...overrides,
    };
}

describe('paid analysis alerts', () => {
    beforeEach(() => vi.clearAllMocks());

    it('does nothing until the Discord switch, token and channel are all set', async () => {
        const fetcher = vi.fn();
        await expect(deliverPaidAnalysisAlerts({ env: {} as NodeJS.ProcessEnv, fetcher }))
            .resolves.toEqual({ enabled: false, claimed: 0, failed: 0 });
        await expect(deliverPaidAnalysisAlerts({
            env: { ...env, PAID_ANALYSIS_ALERT_DISCORD_CHANNEL_ID: '' },
            fetcher,
        })).resolves.toEqual({ enabled: false, claimed: 0, failed: 0 });
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('records sent, rate-limited and ambiguous deliveries on their claims', async () => {
        const claimed = [item(), item({ id: 'alert-2', claim_token: 'claim-2', kind: 'slow' }), item({ id: 'alert-3', claim_token: 'claim-3' })];
        mocks.rpc.mockImplementation(async (name: string) => (
            name === 'claim_paid_analysis_alerts_v1' ? { data: claimed, error: null } : { data: null, error: null }
        ));
        const fetcher = vi.fn()
            .mockResolvedValueOnce(new Response('{}', { status: 200 }))
            .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '7' } }))
            .mockResolvedValueOnce(new Response('{}', { status: 502 }));

        await expect(deliverPaidAnalysisAlerts({ env, fetcher }))
            .resolves.toEqual({ enabled: true, claimed: 3, failed: 2 });

        expect(mocks.rpc).toHaveBeenCalledWith('claim_paid_analysis_alerts_v1', { p_limit: 5 });
        const completions = mocks.rpc.mock.calls
            .filter(([name]) => name === 'complete_paid_analysis_alert_v1')
            .map(([, args]) => [args.p_id, args.p_outcome, args.p_failure_code, args.p_retry_after_seconds]);
        expect(completions).toEqual(expect.arrayContaining([
            ['alert-1', 'sent', null, 0],
            ['alert-2', 'retry', 'RATE_LIMITED', 7],
            ['alert-3', 'ambiguous_failed', 'DISCORD_5XX_AMBIGUOUS', 0],
        ]));
        const [url, init] = fetcher.mock.calls[0];
        expect(url).toBe('https://discord.com/api/v10/channels/123456789012345678/messages');
        expect(init.headers.Authorization).toBe('Bot bot-token');
    });

    it('waits a minute when a rate limit names no delay and gives up after the third', async () => {
        const claimed = [item(), item({ id: 'alert-2', claim_token: 'claim-2', attempts: 3 })];
        mocks.rpc.mockImplementation(async (name: string) => (
            name === 'claim_paid_analysis_alerts_v1' ? { data: claimed, error: null } : { data: null, error: null }
        ));
        const fetcher = vi.fn(async () => new Response('{}', { status: 429 }));

        await deliverPaidAnalysisAlerts({ env, fetcher });

        const completions = mocks.rpc.mock.calls
            .filter(([name]) => name === 'complete_paid_analysis_alert_v1')
            .map(([, args]) => [args.p_id, args.p_outcome, args.p_failure_code, args.p_retry_after_seconds]);
        expect(completions).toEqual(expect.arrayContaining([
            ['alert-1', 'retry', 'RATE_LIMITED', 60],
            ['alert-2', 'failed', 'DISCORD_RATE_LIMITED', 0],
        ]));
    });

    it('never throws when the claim fails', async () => {
        mocks.rpc.mockRejectedValue(new Error('db down'));
        await expect(deliverPaidAnalysisAlerts({ env, fetcher: vi.fn() }))
            .resolves.toEqual({ enabled: true, claimed: 0, failed: 1 });
    });

    it('shows only the order reference, plan, state, times and a well-formed error code', () => {
        const now = new Date('2026-12-06T03:41:00+09:00');
        const stopped = buildPaidAnalysisAlertPayload(item({ last_error_code: 'not a code <@here>' }), now);
        expect(stopped.allowed_mentions).toEqual({ parse: [] });
        expect(stopped.embeds[0].fields).toEqual([
            { name: '주문', value: '`6233cc12`', inline: true },
            { name: '상품', value: 'Basic', inline: true },
            { name: '현재 상태', value: '수동 검토', inline: true },
            { name: '결제 시각', value: '2026-12-06 02:31 (KST)', inline: false },
            { name: '결제 후 경과', value: '70분', inline: true },
            { name: '오류 코드', value: '-', inline: true },
        ]);

        const waiting = buildPaidAnalysisAlertPayload(item({
            kind: 'slow',
            fulfillment_status: 'admission_pending',
            capacity_queued_at: '2026-12-06T02:31:00+09:00',
        }), new Date('2026-12-06T05:01:00+09:00'));
        expect(waiting.embeds[0].title).toContain('30분');
        expect(waiting.embeds[0].fields.slice(4)).toEqual([
            { name: '결제 후 경과', value: '2시간 30분', inline: true },
            { name: '동시 실행 대기', value: '2시간 30분', inline: true },
        ]);
    });

    describe('daily AI spend', () => {
        const budget = (overrides: Partial<AiBudgetAlertItem> = {}): AiBudgetAlertItem => ({
            id: 'budget-1',
            claim_token: 'claim-b1',
            attempts: 1,
            level: 'warn',
            day_key: '2026-12-08',
            spent_usd: 812.5,
            paid_spent_usd: '780.25',
            paid_orders: 350,
            hard_ceiling_usd: '1000',
            paid_order_allowance_usd: 5,
            warn_ratio: '0.8',
            ...overrides,
        });

        it('shows the KST budget window, dollar totals and where to adjust, never an order', () => {
            const payload = buildAiBudgetAlertPayload(budget());
            expect(payload.allowed_mentions).toEqual({ parse: [] });
            expect(payload.embeds[0].title).toContain('80%');
            expect(payload.embeds[0].description).toContain('vertex_ai_budget_day_policy');
            expect(payload.embeds[0].fields).toEqual([
                { name: '예산일', value: '2026-12-08 09:00 (KST) ~ 2026-12-09 09:00 (KST)', inline: false },
                { name: '오늘 AI 지출', value: '$812.50', inline: true },
                { name: '안전 상한', value: '$1,000.00', inline: true },
                { name: '유료 주문', value: '350건', inline: true },
                { name: '유료 주문당 평균', value: '$2.23', inline: true },
                { name: '주문당 허용액', value: '$5.00', inline: true },
            ]);
            const stopped = buildAiBudgetAlertPayload(budget({ level: 'ceiling', paid_orders: 0, spent_usd: null }));
            expect(stopped.embeds[0].title).toContain('대기');
            expect(stopped.embeds[0].fields.slice(1, 5).map(field => field.value)).toEqual(['-', '$1,000.00', '0건', '-']);
        });

        it('completes each claim on the budget outbox and never throws', async () => {
            mocks.rpc.mockImplementation(async (name: string) => (
                name === 'claim_vertex_ai_budget_alerts_v1'
                    ? { data: [budget(), budget({ id: 'budget-2', claim_token: 'claim-b2', level: 'paid_average' })], error: null }
                    : { data: null, error: null }
            ));
            const fetcher = vi.fn()
                .mockResolvedValueOnce(new Response('{}', { status: 200 }))
                .mockResolvedValueOnce(new Response('{}', { status: 400 }));
            await expect(deliverAiBudgetAlerts({ env, fetcher }))
                .resolves.toEqual({ enabled: true, claimed: 2, failed: 1 });
            expect(mocks.rpc).toHaveBeenCalledWith('claim_vertex_ai_budget_alerts_v1', { p_limit: 3 });
            const completions = mocks.rpc.mock.calls
                .filter(([name]) => name === 'complete_vertex_ai_budget_alert_v1')
                .map(([, args]) => [args.p_id, args.p_outcome, args.p_failure_code]);
            expect(completions).toEqual(expect.arrayContaining([
                ['budget-1', 'sent', null],
                ['budget-2', 'failed', 'DISCORD_REJECTED'],
            ]));

            mocks.rpc.mockRejectedValue(new Error('db down'));
            await expect(deliverAiBudgetAlerts({ env, fetcher: vi.fn() }))
                .resolves.toEqual({ enabled: true, claimed: 0, failed: 1 });
            await expect(deliverAiBudgetAlerts({ env: {} as NodeJS.ProcessEnv, fetcher: vi.fn() }))
                .resolves.toEqual({ enabled: false, claimed: 0, failed: 0 });
        });
    });
});
