import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    rpc: vi.fn(),
    from: vi.fn(),
    captureMessage: vi.fn(),
    addBreadcrumb: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { rpc: mocks.rpc, from: mocks.from } }));
vi.mock('@sentry/nextjs', () => ({
    captureMessage: mocks.captureMessage,
    addBreadcrumb: mocks.addBreadcrumb,
}));

import {
    buildPaymentDiscordPayload,
    deliverCherryPaymentDiscordNotifications,
    deliverEarlybirdPaymentDiscordNotifications,
    reconcileStaleEarlybirdPaymentDiscordClaims,
} from '../../../lib/services/earlybird/payment-discord';
import {
    buildPaymentIssueDiscordPayload,
    isPaymentIssueDisposition,
    notifyEarlybirdPaymentIssue,
} from '../../../lib/services/earlybird/payment-issue-discord';

const ITEM = {
    id: '123e4567-e89b-42d3-a456-426614174000',
    order_id: '223e4567-e89b-42d3-a456-426614174000',
    claim_token: '323e4567-e89b-42d3-a456-426614174000',
    plan_id: 'basic',
    actual_amount_krw: 14_900,
    buyer_name: '김민수',
    gender: 'male',
    paid_at: '2026-08-13T00:01:00.000Z',
    attempts: 1,
};

function configured() {
    vi.stubEnv('PAYMENT_DISCORD_ENABLED', 'true');
    vi.stubEnv('PAYMENT_DISCORD_THREAD_ID', '1537327100254486611');
    vi.stubEnv('KAKAO_SIGNUP_DISCORD_BOT_TOKEN', 'test-bot-token');
}

describe('earlybird payment Discord notification', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        configured();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    it('builds the four privacy-safe payment fields in KST', () => {
        expect(buildPaymentDiscordPayload(ITEM)).toEqual({
            embeds: [{
                title: '💳 결제가 완료됐어요!',
                color: 0x57F287,
                fields: [
                    { name: '🛍️ 상품명', value: 'Basic', inline: true },
                    { name: '💰 결제금액', value: '₩14,900', inline: true },
                    { name: '👤 결제자', value: '김*수', inline: true },
                    { name: '⚧ 성별', value: '남성', inline: true },
                    { name: '📅 결제일시', value: '2026-08-13 09:01 (KST)', inline: false },
                ],
            }],
            allowed_mentions: { parse: [] },
        });
    });

    it('maps Standard and unavailable profile values without leaking raw values', () => {
        const payload = buildPaymentDiscordPayload({
            ...ITEM,
            plan_id: 'standard',
            actual_amount_krw: 123_456,
            buyer_name: null,
            gender: 'unknown-private-gender',
        });
        expect(payload.embeds[0].fields).toEqual([
            { name: '🛍️ 상품명', value: 'Standard', inline: true },
            { name: '💰 결제금액', value: '₩123,456', inline: true },
            { name: '👤 결제자', value: '미제공', inline: true },
            { name: '⚧ 성별', value: '미제공', inline: true },
            { name: '📅 결제일시', value: '2026-08-13 09:01 (KST)', inline: false },
        ]);
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain('unknown-private-gender');
        expect(serialized).not.toMatch(/email|phone|payment_id|claim_token/i);
    });

    it('formats the Standard settled amount of exactly 19,900 KRW', () => {
        const payload = buildPaymentDiscordPayload({
            ...ITEM,
            plan_id: 'standard',
            actual_amount_krw: 19_900,
        });

        expect(payload.embeds[0].fields[1]).toEqual({
            name: '💰 결제금액',
            value: '₩19,900',
            inline: true,
        });
    });

    it('falls back to unavailable when the settled amount is null', () => {
        const payload = buildPaymentDiscordPayload({
            ...ITEM,
            actual_amount_krw: null,
        });

        expect(payload.embeds[0].fields[1]).toEqual({
            name: '💰 결제금액',
            value: '미제공',
            inline: true,
        });
    });

    it.each([
        ['김', '*'],
        ['김민', '김*'],
        ['é-가', 'é*'],
    ])('uses the existing grapheme-safe name masking for %s', (name, expected) => {
        const payload = buildPaymentDiscordPayload({ ...ITEM, buyer_name: name });
        expect(payload.embeds[0].fields[2]).toEqual({
            name: '👤 결제자',
            value: expected,
            inline: true,
        });
    });

    it('sends Cherry payments to the Cherry thread using the same embed', async () => {
        const cherry = { ...ITEM, plan_id: 'cherry', actual_amount_krw: 9900 };
        mocks.rpc.mockResolvedValueOnce({ data: [cherry], error: null }).mockResolvedValue({ error: null });
        const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));

        await expect(deliverCherryPaymentDiscordNotifications({ fetcher })).resolves.toBe(1);

        expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'claim_cherry_payment_discord_outbox', { p_limit: 1 });
        expect(fetcher).toHaveBeenCalledWith(
            'https://discord.com/api/v10/channels/1576629511699828807/messages',
            expect.objectContaining({ body: JSON.stringify(buildPaymentDiscordPayload(cherry)) }),
        );
        expect(buildPaymentDiscordPayload(cherry).embeds[0].fields[0].value).toBe('체리 월 이용권');
    });

    it('claims once, posts to the configured payment thread, and completes sent', async () => {
        mocks.rpc
            .mockResolvedValueOnce({ data: [ITEM], error: null })
            .mockResolvedValueOnce({ error: null });
        const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));

        await expect(deliverEarlybirdPaymentDiscordNotifications({ fetcher })).resolves.toBe(1);

        expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'claim_earlybird_payment_discord_outbox_v2', {
            p_limit: 1,
        });
        expect(fetcher).toHaveBeenCalledWith(
            'https://discord.com/api/v10/channels/1537327100254486611/messages',
            expect.objectContaining({
                method: 'POST',
                headers: {
                    Authorization: 'Bot test-bot-token',
                    'content-type': 'application/json',
                },
            }),
        );
        expect(mocks.rpc).toHaveBeenLastCalledWith(
            'complete_earlybird_payment_discord_outbox',
            expect.objectContaining({ p_outcome: 'sent', p_outbox_id: ITEM.id }),
        );
        expect(JSON.parse(fetcher.mock.calls[0][1].body).allowed_mentions).toEqual({ parse: [] });
    });

    it('does not call Supabase or Discord when payment notifications are disabled or incomplete', async () => {
        vi.stubEnv('PAYMENT_DISCORD_ENABLED', 'false');
        const fetcher = vi.fn();

        await expect(deliverEarlybirdPaymentDiscordNotifications({ fetcher })).resolves.toBe(0);

        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('retries only a bounded Discord 429', async () => {
        mocks.rpc
            .mockResolvedValueOnce({ data: [ITEM], error: null })
            .mockResolvedValueOnce({ error: null });
        const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ retry_after: 2.2 }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '2' },
        }));

        await deliverEarlybirdPaymentDiscordNotifications({ fetcher });

        expect(mocks.rpc).toHaveBeenLastCalledWith(
            'complete_earlybird_payment_discord_outbox',
            expect.objectContaining({
                p_outcome: 'retry',
                p_failure_code: 'RATE_LIMITED',
                p_retry_after_seconds: 3,
            }),
        );
    });

    it.each([
        ['5xx', () => Promise.resolve(new Response(null, { status: 503 })), 'DISCORD_5XX_AMBIGUOUS'],
        ['network', () => Promise.reject(new Error('network timeout')), 'DISCORD_TIMEOUT_OR_NETWORK_AMBIGUOUS'],
    ])('terminalizes ambiguous %s delivery without resending', async (_label, result, code) => {
        mocks.rpc
            .mockResolvedValueOnce({ data: [ITEM], error: null })
            .mockResolvedValueOnce({ error: null });
        const fetcher = vi.fn().mockImplementation(result);

        await expect(deliverEarlybirdPaymentDiscordNotifications({ fetcher })).resolves.toBe(1);

        expect(mocks.rpc).toHaveBeenLastCalledWith(
            'complete_earlybird_payment_discord_outbox',
            expect.objectContaining({ p_outcome: 'ambiguous_failed', p_failure_code: code }),
        );
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('keeps buyer data, bot credentials, and Discord response details out of observability', async () => {
        const privateName = '민감한 구매자';
        mocks.rpc
            .mockResolvedValueOnce({ data: [{ ...ITEM, buyer_name: privateName }], error: null })
            .mockResolvedValueOnce({ error: null });
        const fetcher = vi.fn().mockResolvedValue(new Response('discord-private-response', { status: 403 }));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await deliverEarlybirdPaymentDiscordNotifications({ fetcher });

        const observability = JSON.stringify([
            errorSpy.mock.calls,
            mocks.addBreadcrumb.mock.calls,
            mocks.captureMessage.mock.calls,
        ]);
        expect(observability).not.toContain(privateName);
        expect(observability).not.toContain('test-bot-token');
        expect(observability).not.toContain('discord-private-response');
    });

    it('waits ten seconds before aborting a delivery and terminalizes it', async () => {
        vi.useFakeTimers();
        mocks.rpc
            .mockResolvedValueOnce({ data: [ITEM], error: null })
            .mockResolvedValueOnce({ error: null });
        const fetcher = vi.fn().mockImplementation((_url: string, init: RequestInit) => (
            new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            })
        ));

        const delivery = deliverEarlybirdPaymentDiscordNotifications({ fetcher });
        await vi.advanceTimersByTimeAsync(9_999);
        expect(mocks.rpc).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await expect(delivery).resolves.toBe(1);
        expect(mocks.rpc).toHaveBeenLastCalledWith(
            'complete_earlybird_payment_discord_outbox',
            expect.objectContaining({
                p_outcome: 'ambiguous_failed',
                p_failure_code: 'DISCORD_TIMEOUT_OR_NETWORK_AMBIGUOUS',
            }),
        );
    });

    it('reconciles stale claims through the service-role RPC', async () => {
        mocks.rpc.mockResolvedValueOnce({ data: 2, error: null });

        await expect(reconcileStaleEarlybirdPaymentDiscordClaims()).resolves.toBe(2);

        expect(mocks.rpc).toHaveBeenCalledWith(
            'reconcile_stale_earlybird_payment_discord_claims',
        );
    });
});

const ISSUE = {
    eventType: 'payment.completed' as const,
    disposition: 'mismatch',
    orderId: '223e4567-e89b-42d3-a456-426614174000',
    orderStatus: 'payment_failed',
    productPlanId: 'basic',
    amountKrw: 10_900,
    occurredAt: '2026-12-10T15:49:00.000Z',
};
const ISSUE_ENV = {
    RESULT_FEEDBACK_DISCORD_ENABLED: 'true',
    RESULT_FEEDBACK_DISCORD_BOT_TOKEN: 'issue-bot-token',
} as unknown as NodeJS.ProcessEnv;

function fieldValues(payload: ReturnType<typeof buildPaymentIssueDiscordPayload>) {
    return Object.fromEntries(payload.embeds[0].fields.map(field => [field.name, field.value]));
}

function orderLookup(result: { data: unknown; error: unknown }) {
    const maybeSingle = vi.fn().mockResolvedValue(result);
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    mocks.from.mockReturnValue({ select });
    return { select, eq };
}

describe('earlybird payment issue Discord alert', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('alerts only on webhook outcomes an operator must settle', () => {
        for (const disposition of ['accepted', 'duplicate_event', 'duplicate_payment']) {
            expect(isPaymentIssueDisposition('payment.completed', disposition)).toBe(false);
        }
        for (const disposition of [
            'mismatch', 'unmatched', 'ambiguous_buyer',
            'late_cancelled_payment', 'cancel_before_payment', 'overflow_refund_required',
        ]) {
            expect(isPaymentIssueDisposition('payment.completed', disposition)).toBe(true);
        }
        expect(isPaymentIssueDisposition('payment.refunded', 'refund_mismatch')).toBe(true);
        expect(isPaymentIssueDisposition('payment.refunded', 'refund_unmatched')).toBe(true);
        for (const disposition of ['refunded', 'refund_duplicate_event', 'partial_refund_recorded']) {
            expect(isPaymentIssueDisposition('payment.refunded', disposition)).toBe(false);
        }
        expect(isPaymentIssueDisposition('payment.cancel_requested', 'cancel_mismatch')).toBe(false);
    });

    it('shows the order prefix and status, plan, both amounts, disposition and KST time only', () => {
        expect(buildPaymentIssueDiscordPayload(ISSUE, {
            plan_id: 'basic', expected_amount_krw: 3_900, status: 'payment_failed',
        })).toEqual({
            embeds: [{
                title: '🚨 결제를 승인하지 못했어요',
                color: 0xED4245,
                fields: [
                    { name: '🧾 주문', value: '`223e4567`', inline: true },
                    { name: '📌 주문 상태', value: '`payment_failed` 결제 실패', inline: true },
                    { name: '📦 플랜', value: 'Basic', inline: true },
                    { name: '🏷️ 처리 결과', value: '`mismatch` 금액·상품 불일치', inline: true },
                    { name: '💰 예상 금액', value: '₩3,900', inline: true },
                    { name: '💳 실제 결제 금액', value: '₩10,900', inline: true },
                    { name: '📅 결제 시각', value: '2026-12-11 00:49 (KST)', inline: false },
                ],
                footer: { text: '운영 콘솔에서 주문 상태를 확인하세요.' },
            }],
            allowed_mentions: { parse: [] },
        });
    });

    it('falls back to the product plan without an order and labels refunds', () => {
        expect(fieldValues(buildPaymentIssueDiscordPayload({
            ...ISSUE, disposition: 'unmatched', orderId: null, productPlanId: 'standard',
        }, null))).toMatchObject({
            '🧾 주문': '없음',
            '📌 주문 상태': '-',
            '📦 플랜': 'Standard',
            '🏷️ 처리 결과': '`unmatched` 맞는 주문 없음',
            '💰 예상 금액': '-',
        });

        const refund = buildPaymentIssueDiscordPayload({
            ...ISSUE, eventType: 'payment.refunded', disposition: 'refund_mismatch', productPlanId: null,
        }, { plan_id: 'plus', expected_amount_krw: 10_900, status: 'payment_failed' });
        expect(refund.embeds[0].title).toBe('🚨 환불을 주문에 반영하지 못했어요');
        expect(fieldValues(refund)).toMatchObject({
            '📦 플랜': 'Plus',
            '🏷️ 처리 결과': '`refund_mismatch` 환불이 주문에 반영 안 됨',
            '📅 환불 시각': '2026-12-11 00:49 (KST)',
        });
    });

    it('describes a refund for a payment no order holds with amount, product, time and disposition', () => {
        const refund = buildPaymentIssueDiscordPayload({
            eventType: 'payment.refunded',
            disposition: 'refund_unmatched',
            orderId: null,
            orderStatus: null,
            productPlanId: 'basic',
            amountKrw: 3_900,
            occurredAt: '2026-12-10T17:30:00.000Z',
        }, null);
        expect(refund.embeds[0].title).toBe('🚨 환불을 주문에 반영하지 못했어요');
        expect(fieldValues(refund)).toEqual({
            '🧾 주문': '없음',
            '📌 주문 상태': '-',
            '📦 플랜': 'Basic',
            '🏷️ 처리 결과': '`refund_unmatched` 환불 결제와 맞는 주문 없음',
            '💰 예상 금액': '-',
            '💳 실제 결제 금액': '₩3,900',
            '📅 환불 시각': '2026-12-11 02:30 (KST)',
        });
    });

    it('posts to the issue thread with only the order plan, expected amount and status read from the order', async () => {
        const { select, eq } = orderLookup({
            data: { plan_id: 'basic', expected_amount_krw: 3_900, status: 'payment_failed' },
            error: null,
        });
        const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));

        await expect(notifyEarlybirdPaymentIssue(ISSUE, { env: ISSUE_ENV, fetcher })).resolves.toBe(true);

        expect(mocks.from).toHaveBeenCalledWith('earlybird_orders');
        expect(select).toHaveBeenCalledWith('plan_id, expected_amount_krw, status');
        expect(eq).toHaveBeenCalledWith('id', ISSUE.orderId);
        const [url, init] = fetcher.mock.calls[0];
        expect(url).toBe('https://discord.com/api/v10/channels/1579140348037435492/messages');
        expect(init.headers).toEqual({ Authorization: 'Bot issue-bot-token', 'content-type': 'application/json' });
        expect(fieldValues(JSON.parse(init.body))).toMatchObject({
            '💰 예상 금액': '₩3,900',
            '📌 주문 상태': '`payment_failed` 결제 실패',
        });
        expect(init.body).not.toContain(ISSUE.orderId);
    });

    it('sends nothing while off and never throws on lookup or Discord failures', async () => {
        const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        await expect(notifyEarlybirdPaymentIssue(ISSUE, { env: {} as NodeJS.ProcessEnv, fetcher })).resolves.toBe(false);
        expect(mocks.from).not.toHaveBeenCalled();
        expect(fetcher).not.toHaveBeenCalled();

        orderLookup({ data: null, error: { message: 'lookup detail' } });
        await expect(notifyEarlybirdPaymentIssue(ISSUE, { env: ISSUE_ENV, fetcher })).resolves.toBe(true);
        // Without the order row, the status falls back to what the finalize RPC returned.
        expect(fieldValues(JSON.parse(fetcher.mock.calls[0][1].body))).toMatchObject({
            '💰 예상 금액': '-',
            '📌 주문 상태': '`payment_failed` 결제 실패',
        });

        orderLookup({ data: null, error: null });
        fetcher.mockResolvedValueOnce(new Response('{"message":"secret detail"}', { status: 500 }));
        await expect(notifyEarlybirdPaymentIssue(ISSUE, { env: ISSUE_ENV, fetcher })).resolves.toBe(false);
        fetcher.mockRejectedValueOnce(new Error('network'));
        await expect(notifyEarlybirdPaymentIssue(ISSUE, { env: ISSUE_ENV, fetcher })).resolves.toBe(false);

        expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(
            /issue-bot-token|secret detail|lookup detail|223e4567/
        );
    });
});
