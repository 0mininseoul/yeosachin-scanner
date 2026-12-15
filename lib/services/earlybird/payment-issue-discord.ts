import 'server-only';

import { formatKst } from '@/lib/services/identity/kakao-signup-discord';
import { issueAlertDiscordConfig, postIssueAlertDiscord } from '@/lib/services/operations/issue-alert-discord';
import { supabaseAdmin } from '@/lib/supabase/admin';

// Operator ping to '[위여] 이슈 알림' when the Groble webhook takes money it cannot
// settle on an order (for example a price above the order's expected amount), or
// when a refund cannot be applied to an order. It carries order reference and status,
// plan, amounts, disposition and time only: never buyer contact, Instagram handle or
// user id.

export type PaymentIssueEventType = 'payment.completed' | 'payment.refunded';

const SETTLED_PAYMENT_DISPOSITIONS: ReadonlySet<string> = new Set([
    'accepted',
    'duplicate_event',
    'duplicate_payment',
]);

const DISPOSITION_LABELS: Readonly<Record<string, string>> = {
    mismatch: '금액·상품 불일치',
    unmatched: '맞는 주문 없음',
    ambiguous_buyer: '주문 특정 불가',
    late_cancelled_payment: '취소된 주문에 결제',
    cancel_before_payment: '결제 전 취소 요청',
    overflow_refund_required: '환불 필요',
    refund_mismatch: '환불이 주문에 반영 안 됨',
    refund_unmatched: '환불 결제와 맞는 주문 없음',
};

const ORDER_STATUS_LABELS: Readonly<Record<string, string>> = {
    payment_pending: '결제 대기',
    paid: '결제 완료',
    payment_failed: '결제 실패',
    cancelled: '취소',
    refund_pending: '환불 대기',
    refunded: '환불 완료',
    analysis_in_progress: '분석 중',
    completed: '분석 완료',
};

const PLAN_NAMES: Readonly<Record<string, string>> = {
    basic: 'Basic',
    standard: 'Standard',
    plus: 'Plus',
    pro: 'Pro',
};

/**
 * True for a webhook outcome an operator must act on. The finalize RPCs record every
 * such outcome against the Groble event, so a retried delivery of the same event comes
 * back as duplicate_event / refund_duplicate_event and never alerts twice.
 */
export function isPaymentIssueDisposition(
    eventType: string,
    disposition: string,
): eventType is PaymentIssueEventType {
    if (eventType === 'payment.completed') return !SETTLED_PAYMENT_DISPOSITIONS.has(disposition);
    if (eventType === 'payment.refunded') {
        return disposition === 'refund_mismatch' || disposition === 'refund_unmatched';
    }
    return false;
}

export interface PaymentIssueNotice {
    eventType: PaymentIssueEventType;
    disposition: string;
    orderId: string | null;
    /** Order status the finalize RPC returned, used when the order cannot be read. */
    orderStatus: string | null;
    /** Plan of the paid Groble product, used when no order is matched. */
    productPlanId: string | null;
    amountKrw: number;
    /** Groble's paid_at for a payment, refunded_at for a refund. */
    occurredAt: string;
}

export interface PaymentIssueOrder {
    plan_id: string | null;
    expected_amount_krw: number | null;
    status: string | null;
}

function won(value: unknown): string {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '-';
    return `₩${new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 }).format(value)}`;
}

function kst(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '-' : formatKst(date);
}

function orderReference(orderId: string | null): string {
    const prefix = orderId?.replace(/[^0-9a-f]/gi, '').slice(0, 8);
    return prefix ? `\`${prefix}\`` : '없음';
}

function codeText(value: string | null, labels: Readonly<Record<string, string>>): string {
    const code = value?.replace(/[^a-z_]/g, '').slice(0, 40);
    if (!code) return '-';
    const label = labels[code];
    return label ? `\`${code}\` ${label}` : `\`${code}\``;
}

export function buildPaymentIssueDiscordPayload(
    notice: PaymentIssueNotice,
    order: PaymentIssueOrder | null,
) {
    const refund = notice.eventType === 'payment.refunded';
    const planId = order?.plan_id ?? notice.productPlanId;
    const orderStatus = notice.orderId ? order?.status ?? notice.orderStatus : null;
    return {
        embeds: [{
            title: refund ? '🚨 환불을 주문에 반영하지 못했어요' : '🚨 결제를 승인하지 못했어요',
            color: 0xED4245,
            fields: [
                { name: '🧾 주문', value: orderReference(notice.orderId), inline: true },
                { name: '📌 주문 상태', value: codeText(orderStatus, ORDER_STATUS_LABELS), inline: true },
                { name: '📦 플랜', value: (planId && PLAN_NAMES[planId]) ?? '-', inline: true },
                { name: '🏷️ 처리 결과', value: codeText(notice.disposition, DISPOSITION_LABELS), inline: true },
                { name: '💰 예상 금액', value: won(order?.expected_amount_krw), inline: true },
                { name: '💳 실제 결제 금액', value: won(notice.amountKrw), inline: true },
                { name: refund ? '📅 환불 시각' : '📅 결제 시각', value: kst(notice.occurredAt), inline: false },
            ],
            footer: { text: '운영 콘솔에서 주문 상태를 확인하세요.' },
        }],
        allowed_mentions: { parse: [] },
    };
}

function operationalFailure(code: string): void {
    // Never log the token, the thread, Discord's response body or buyer data here.
    console.error('[payment-issue-discord] delivery failed', { code });
}

async function loadOrder(orderId: string): Promise<PaymentIssueOrder | null> {
    try {
        const { data, error } = await supabaseAdmin
            .from('earlybird_orders')
            .select('plan_id, expected_amount_krw, status')
            .eq('id', orderId)
            .maybeSingle();
        if (error) {
            operationalFailure('ORDER_LOOKUP_FAILED');
            return null;
        }
        return (data as PaymentIssueOrder | null) ?? null;
    } catch {
        operationalFailure('ORDER_LOOKUP_FAILED');
        return null;
    }
}

/**
 * Best-effort, at-most-once: a failure is logged and never retried, and it never
 * changes the webhook response or the payment outcome. True when Discord took it.
 */
export async function notifyEarlybirdPaymentIssue(
    notice: PaymentIssueNotice,
    options: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {},
): Promise<boolean> {
    const config = issueAlertDiscordConfig(options.env ?? process.env);
    if (!config) return false;

    const order = notice.orderId ? await loadOrder(notice.orderId) : null;
    const result = await postIssueAlertDiscord(
        config,
        buildPaymentIssueDiscordPayload(notice, order),
        options.fetcher,
    );
    if (!result.sent) operationalFailure(result.code);
    return result.sent;
}
