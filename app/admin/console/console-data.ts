'use client';

import { z } from 'zod';
import { adminExtendedOrderTimelineSchema, adminOrderTimelineSchema, adminPrecisionReviewHistorySchema } from '@/lib/contracts/admin-order-timeline';
import { adminAnalysisWaitSchema } from '@/lib/contracts/admin-analysis-wait';
import { ADMIN_ORDER_HOLD_REASON_LABEL, adminOrderHoldSchema } from '@/lib/contracts/admin-order-hold';
import { adminOrderFailureCauseSchema } from '@/lib/contracts/admin-order-failure-cause';
import { paidAnalysisQueueEstimateSchema } from '@/lib/contracts/paid-analysis-queue';
import {
    apifyAccountCreditInventorySchema,
    type ApifyAccountCreditInventoryRow,
} from '@/lib/contracts/apify-account-credit-inventory';
import type { OrderAuditListRow } from '@/lib/services/analysis/order-audit-list';
import { accountStatus } from '@/lib/services/analysis/operator-console-model';

export const PAGE_SIZE = 25;

export type Tone = 'ok' | 'warn' | 'block' | 'none';
export type ChipTone = Tone | 'info' | 'restricted';

export class ConsoleRequestError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

function messageFor(status: number): string {
    if (status === 401) return '운영자 세션이 만료됐습니다. 다시 로그인해 주세요.';
    if (status === 403) return '운영자 권한이 없습니다.';
    if (status === 404) return '데이터를 찾지 못했습니다.';
    if (status === 400) return '요청 조건이 올바르지 않습니다.';
    return '운영 데이터를 불러오지 못했습니다.';
}

export async function requestJson<T>(
    url: string,
    schema: { parse(value: unknown): T },
    init: RequestInit = {},
): Promise<T> {
    const response = await fetch(url, {
        ...init,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Cache-Control': 'private, no-store', ...init.headers },
    });
    if (!response.ok) throw new ConsoleRequestError(response.status, messageFor(response.status));
    try {
        return schema.parse(await response.json());
    } catch {
        throw new ConsoleRequestError(502, '운영 데이터 형식이 올바르지 않습니다.');
    }
}

export function errorMessage(caught: unknown, fallback = '운영 데이터를 불러오지 못했습니다.'): string {
    if (caught instanceof DOMException && caught.name === 'AbortError') return '';
    return caught instanceof Error && caught.message ? caught.message : fallback;
}

/* ---------- response schemas for the console-only APIs ---------- */

const usd = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();

const overviewBucketSchema = z.object({
    start: z.string(),
    signups: count.optional(),
    /** Cherry only: everyone who had joined by the bucket's end. */
    cumulativeSignups: count.optional(),
    payers: count,
    basicPayers: count,
    standardPayers: count,
    standardOnlyPayers: count.optional(),
    plusPayers: count.optional(),
    proPayers: count.optional(),
    knownCostUsd: usd,
    conservativeCostUsd: usd,
    apifyConservativeCostUsd: usd.optional(),
    apifyKnownCostUsd: usd.optional(),
    preflightCostUsd: usd,
    analysisCostUsd: usd,
    aiCostUsd: usd,
    unsettledCalls: count,
    visitors: count.nullable(),
    preflightRequests: count.nullable().default(null),
    revenueKrw: count.nullable().default(null),
});

export const overviewSchema = z.object({
    generatedAt: z.string(),
    conversionSince: z.string(),
    activeUsersNow: count.nullable(),
    analysisWait: adminAnalysisWaitSchema.nullable().default(null),
    customerQueue: paidAnalysisQueueEstimateSchema.nullable().default(null),
    signups: z.object({ total: count, today: count, last7Days: count }).nullable(),
    /** Cherry only: paid subscriptions running now. */
    subscribers: z.object({ total: count, canceling: count }).nullable().default(null),
    conversion: z.object({
        payers: count, visitors: count.nullable(), ratePercent: z.number().nullable(),
        // Cherry divides by plan-card viewers; an older response without these reads as the visitor rate.
        planViewers: count.nullable().optional(), base: z.enum(['visitors', 'plan_viewers']).optional(),
    }),
    revenue: z.object({ since: z.string(), totalKrw: count }).nullable().default(null),
    today: overviewBucketSchema,
    daily: z.array(overviewBucketSchema),
    weekly: z.array(overviewBucketSchema),
    visitorSource: z.enum(['amplitude', 'unavailable']),
});

export type ConsoleOverview = z.infer<typeof overviewSchema>;
export type OverviewBucket = z.infer<typeof overviewBucketSchema>;

// The paid refresh POST also returns `secondary`; only `inventory` is read here.
export const inventoryEnvelopeSchema = z.object({ inventory: apifyAccountCreditInventorySchema });

// Longest valid label: "UTM: " plus a 40-character utm_source.
const attributionLabel = z.string().max(45).nullable();

export const leadInputsSchema = z.object({
    rows: z.array(z.object({
        inputAt: z.string(),
        mappingStatus: z.enum(['legacy_unlinked', 'anonymous_device', 'authenticated_user', 'unlinked_after_deletion']),
        userName: z.string().nullable(),
        attributionLabel,
        attributionOrigin: z.string().max(260).nullable().optional(),
        visitorKey: z.string().max(8).nullable().optional(),
        targetInstagramId: z.string(),
        excludedInstagramId: z.string().nullable(),
        preflightId: z.string().uuid().nullable(),
        preflightStatus: z.enum(['processing', 'completed', 'failed']).nullable(),
        preflightRestricted: z.boolean().optional(),
        preflightStage: z.string().nullable(),
        preflightErrorCode: z.string().nullable(),
        preflightOutcomeAt: z.string().nullable(),
        preflightFollowersCount: z.number().int().nullable(),
        preflightFollowingCount: z.number().int().nullable(),
        preflightIsPrivate: z.boolean().nullable(),
        preflightRequiredPlanId: z.string().nullable(),
        preflightScreenAvailable: z.boolean().nullable(),
    })).max(50),
    nextCursor: z.string().nullable(),
});

export type LeadInputRow = z.infer<typeof leadInputsSchema>['rows'][number];

export const PREFLIGHT_FAILURE_LABEL: Record<string, string> = {
    TARGET_PRIVATE: '비공개 계정',
    TARGET_NOT_FOUND: '존재하지 않는 계정',
    TARGET_UNSUPPORTED: '분석할 수 없는 계정',
    HANDLE_FORMAT_INVALID: '아이디 형식 오류',
    OVER_PLUS_CAPACITY: '요금제 수용 한도 초과',
    PLAN_CAPACITY_EXCEEDED: '요금제 수용 한도 초과',
    EXCLUSION_RULE_VIOLATION: '제외 계정 규칙 위반',
    PROVIDER_TEMPORARY_FAILURE: '수집 업체 일시 오류',
    RATE_LIMITED: '요청 한도 초과',
    UNAUTHORIZED: '인증·계정 접근 제한',
    INTERNAL_ERROR: '내부 오류',
    PREFLIGHT_EXPIRED: '완료 전 만료',
    ANALYSIS_FAILED: '사전 점검 실패',
};

export const orderCustomersSchema = z.object({
    rows: z.array(z.object({
        requestId: z.string().uuid(),
        userName: z.string().nullable(),
        gender: z.string().nullable(),
        birthyear: z.string().nullable(),
        deviceLabel: z.string().nullable(),
        attributionLabel,
        paidAmountKrw: z.number().int().nullable(),
    })),
});

export type OrderCustomer = z.infer<typeof orderCustomersSchema>['rows'][number] & { userId?: string | null };

const nullableUsd = z.number().finite().nonnegative().nullable();

export const adminOrdersSchema = z.object({
    rows: z.array(z.object({
        orderId: z.string().uuid(),
        userId: z.string().uuid().nullish(),
        requestId: z.string().uuid().nullable(),
        orderStatus: z.enum([
            'payment_pending', 'payment_failed', 'paid', 'analysis_in_progress', 'completed',
            'overflow_refund_required', 'cancelled', 'refund_pending', 'refunded',
        ]),
        recoveryWaiting: z.boolean().optional(),
        hold: adminOrderHoldSchema.nullable().optional(),
        holdable: z.boolean().optional(),
        precisionReviewRequired: z.literal(true).optional(),
        failureCause: adminOrderFailureCauseSchema.optional(),
        appliedAnalysisStatus: z.enum(['analysis_in_progress', 'analysis_delayed', 'precision_review']).optional(),
        resultPublished: z.boolean().optional(),
        preflightId: z.string().uuid().nullable(),
        preflightScreenArchived: z.boolean(),
        planId: z.string(),
        targetInstagramId: z.string(),
        excludedInstagramId: z.string().nullable(),
        paidAt: z.string(),
        completedAt: z.string().nullable().optional(),
        paidAmountKrw: z.number().int().nullable(),
        userName: z.string().nullable(),
        gender: z.string().nullable(),
        birthyear: z.string().nullable(),
        attributionLabel,
        deviceLabel: z.string().nullable(),
        bundle: z.object({
            version: z.number().int(),
            completenessStatus: z.enum(['complete', 'partial', 'inconsistent', 'failed']),
            gapCodes: z.array(z.string()),
            relationshipCountGapWithinTolerance: z.boolean().optional(),
            costStatus: z.enum(['complete', 'partial', 'unknown', 'not_available']),
            knownUsd: nullableUsd,
            conservativeUsd: nullableUsd,
            assembledAt: z.string(),
            retentionState: z.enum(['retained', 'pending', 'fenced', 'unknown']),
        }).nullable(),
        timeline: adminOrderTimelineSchema.optional(),
        extendedTimeline: adminExtendedOrderTimelineSchema.optional(),
        precisionReviewHistory: adminPrecisionReviewHistorySchema.optional(),
        precisionReviewTimeUnknown: z.boolean().optional(),
        timelineRequestId: z.string().uuid().nullish(),
        retainedOrder: z.boolean().optional(),
        costSnapshot: z.object({
            knownUsd: nullableUsd,
            conservativeUsd: nullableUsd,
            complete: z.boolean(),
            usageUnknown: z.boolean(),
            costStatus: z.enum(['complete', 'partial', 'unknown', 'not_available']).optional(),
        }).nullable(),
    })).max(50),
    nextCursor: z.string().nullable(),
});

export type AdminOrderRow = z.infer<typeof adminOrdersSchema>['rows'][number];

export function orderCustomerOf(row: AdminOrderRow): OrderCustomer {
    return {
        requestId: row.requestId ?? row.orderId,
        userId: row.userId,
        userName: row.userName,
        gender: row.gender,
        birthyear: row.birthyear,
        deviceLabel: row.deviceLabel,
        attributionLabel: row.attributionLabel,
        paidAmountKrw: row.paidAmountKrw,
    };
}

/** Order cost from the audit bundle, else the durable V2 cost snapshot. */
export function orderCost(row: AdminOrderRow): { known: string; conservative: string | null } {
    if (row.bundle) {
        return {
            known: knownCostLabel(row.bundle.knownUsd, row.bundle.costStatus),
            conservative: row.bundle.costStatus === 'complete' ? null : formatUsd(row.bundle.conservativeUsd),
        };
    }
    if (row.costSnapshot) {
        return {
            known: knownCostLabel(row.costSnapshot.knownUsd, row.costSnapshot.costStatus ?? 'unknown'),
            conservative: row.costSnapshot.complete ? null : formatUsd(row.costSnapshot.conservativeUsd),
        };
    }
    return { known: '미상', conservative: null };
}

const REFUND_LABEL: Partial<Record<AdminOrderRow['orderStatus'], string>> = {
    refunded: '환불 완료', refund_pending: '환불 대기', overflow_refund_required: '환불 필요', cancelled: '취소',
};

/** One status per paid order: refunds, in-flight analysis, missing bundle, or the bundle verdict. */
export function adminOrderStatus(row: AdminOrderRow, now = Date.now()): OrderStatusSummary {
    if (row.orderStatus === 'payment_failed') {
        return { tone: 'block', label: '결제 실패', reason: '결제 처리 확인이 필요합니다.' };
    }
    const refund = REFUND_LABEL[row.orderStatus];
    if (refund) {
        const actionable = row.orderStatus === 'overflow_refund_required' || row.orderStatus === 'refund_pending';
        return { tone: actionable ? 'warn' : 'none', label: refund, reason: actionable ? '환불 처리가 남아 있습니다' : '환불·취소된 주문' };
    }
    if (row.hold && (row.orderStatus === 'paid' || row.orderStatus === 'analysis_in_progress')) {
        return {
            tone: 'none',
            label: '분석 보류',
            reason: `운영자가 보류함 · ${ADMIN_ORDER_HOLD_REASON_LABEL[row.hold.reason]} · 환불 없음`,
        };
    }
    if (row.orderStatus === 'paid' && row.recoveryWaiting) {
        return { tone: 'warn', label: '복구 대기', reason: '이전 분석이 중단돼 복구를 기다리고 있습니다.' };
    }
    if (row.orderStatus === 'analysis_in_progress' && (row.appliedAnalysisStatus === 'precision_review' || row.precisionReviewRequired)) {
        return {
            tone: 'warn',
            label: '정밀 분석 필요',
            reason: '수동으로 분석한 뒤 구매 시 입력한 이메일로 1영업일 이내에 결과를 보내 주세요.',
        };
    }
    if (row.orderStatus === 'paid' || row.orderStatus === 'analysis_in_progress') {
        const hours = Math.max(0, (now - Date.parse(row.paidAt)) / 3_600_000);
        if (row.appliedAnalysisStatus === 'analysis_delayed' || (!row.appliedAnalysisStatus && hours >= 24)) {
            const days = Math.max(1, Math.floor(hours / 24));
            return { tone: 'warn', label: row.orderStatus === 'paid' ? '분석 대기' : '분석 지연', reason: `결제 후 ${days}일째 ${row.orderStatus === 'paid' ? '분석 시작 전' : '분석 중'}` };
        }
        return row.orderStatus === 'paid'
            ? { tone: 'none', label: '분석 대기', reason: '결제 완료 · 분석 시작 전' }
            : { tone: 'none', badgeTone: 'info', label: '분석 중', reason: '분석 진행 중' };
    }
    const audit = row.bundle && orderStatus({
        completenessStatus: row.bundle.completenessStatus,
        relationshipCountGapWithinTolerance: row.bundle.relationshipCountGapWithinTolerance,
        costStatus: row.bundle.costStatus,
        retentionState: row.bundle.retentionState,
    });
    if (row.orderStatus === 'completed' && row.resultPublished === true) return publishedOrderStatus(audit);
    if (audit) return audit;
    return { tone: 'none', label: '번들 없음', reason: '완료 · 영구 감사 번들이 없는 주문' };
}

export async function loadOrderCustomers(
    requestIds: readonly string[],
    signal?: AbortSignal,
): Promise<Map<string, OrderCustomer>> {
    if (requestIds.length === 0) return new Map();
    const params = new URLSearchParams();
    for (const id of requestIds.slice(0, 50)) params.append('requestId', id);
    const body = await requestJson(`/api/admin/order-customers?${params.toString()}`, orderCustomersSchema, { signal });
    return new Map(body.rows.map(row => [row.requestId, row]));
}

/* ---------- formatting ---------- */

export function formatDateTime(value: string | null | undefined): string {
    if (!value) return '미상';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '미상';
    return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
}

export function formatCount(value: number | null | undefined): string {
    return value === null || value === undefined ? '미상' : value.toLocaleString('ko-KR');
}

export function formatUsd(value: number | null | undefined): string {
    return value === null || value === undefined ? '미상' : `$${value.toFixed(2)}`;
}

export function formatKrw(value: number | null | undefined): string {
    return value === null || value === undefined ? '미상' : `₩${value.toLocaleString('ko-KR')}`;
}

export function shortId(value: string | null | undefined): string {
    return value ? `${value.slice(0, 13)}…` : '미상';
}

/* ---------- order status (one unified column) ---------- */

const EVIDENCE_LABEL: Record<OrderAuditListRow['completenessStatus'], string> = {
    complete: '완전', partial: '부분', inconsistent: '불일치', failed: '실패',
};
const COST_LABEL: Record<OrderAuditListRow['cost']['status'], string> = {
    complete: '완전', partial: '부분', unknown: '미확정', not_available: '원장 없음',
};
const RETENTION_LABEL: Record<OrderAuditListRow['retention']['state'], string> = {
    retained: '영구 보관됨', pending: '보관 대기', fenced: '보관 차단', unknown: '보관 미상',
};

export type OrderStatusSummary = Readonly<{ tone: Tone; badgeTone?: ChipTone; label: string; reason: string }>;

export function publishedOrderStatus(audit: OrderStatusSummary | null): OrderStatusSummary {
    const warning = audit?.tone === 'ok' ? undefined : audit?.reason ?? '감사 번들 없음';
    return {
        tone: warning ? 'warn' : 'ok',
        badgeTone: 'ok',
        label: '완료',
        reason: warning ? `주의 · ${warning}` : '결과 공개 완료',
    };
}

type StatusInput = {
    completenessStatus: OrderAuditListRow['completenessStatus'];
    costStatus: OrderAuditListRow['cost']['status'];
    retentionState: OrderAuditListRow['retention']['state'];
    relationshipCountGapWithinTolerance?: boolean;
};

/** Evidence, cost and retention folded into one 정상/주의/차단 status. */
export function orderStatus(input: StatusInput): OrderStatusSummary {
    const tolerableRelationshipGap = input.completenessStatus === 'inconsistent'
        && input.relationshipCountGapWithinTolerance === true;
    const blocked = (input.completenessStatus === 'inconsistent' && !tolerableRelationshipGap)
        || input.completenessStatus === 'failed'
        || input.retentionState === 'fenced';
    const parts: string[] = [];
    if (tolerableRelationshipGap) parts.push('팔로워·팔로잉 수집 기준 충족');
    else if (input.completenessStatus !== 'complete') parts.push(`증거 ${EVIDENCE_LABEL[input.completenessStatus]}`);
    if (input.costStatus !== 'complete') parts.push(`원가 ${COST_LABEL[input.costStatus]}`);
    if (input.retentionState !== 'retained') parts.push(RETENTION_LABEL[input.retentionState]);
    const tone: Tone = blocked ? 'block' : parts.length > 0 ? 'warn' : 'ok';
    return {
        tone,
        label: tone === 'ok' ? '정상' : tone === 'warn' ? '주의' : '차단',
        reason: parts.length > 0 ? parts.join(' · ') : '증거·원가·보관 완전',
    };
}

export function listRowStatus(row: OrderAuditListRow): OrderStatusSummary {
    return orderStatus({
        completenessStatus: row.completenessStatus,
        costStatus: row.cost.status,
        retentionState: row.retention.state,
    });
}

export function knownCostLabel(knownUsd: number | null, status: OrderAuditListRow['cost']['status']): string {
    if (status === 'not_available') return '원장 없음';
    return knownUsd === null ? '미확정' : formatUsd(knownUsd);
}

/* ---------- Apify accounts ---------- */

export type AccountTone = Readonly<{ tone: Tone; label: string; reason: string }>;

export function accountTone(row: ApifyAccountCreditInventoryRow | undefined): AccountTone {
    if (!row) return { tone: 'block', label: '차단', reason: '스냅샷이 없습니다.' };
    const status = accountStatus(row);
    if (status === 'excluded') return { tone: 'none', label: '배차 제외', reason: '운영자가 배차에서 제외했습니다.' };
    let reason = '현재 스냅샷을 신뢰할 수 있습니다.';
    if (row.healthState === 'missing' || row.freshnessState === 'missing') reason = '잔액 스냅샷을 확인할 수 없습니다.';
    else if (row.healthState === 'unhealthy') reason = '마지막 조회가 실패했습니다.';
    else if (row.freshnessState === 'stale') reason = '오래된 스냅샷이라 현재 잔액을 확정하지 않습니다.';
    else if (row.effectiveRemainingUsd === null || row.effectiveRemainingUsd <= 0) reason = '현재 잔액이 없습니다.';
    if (status === 'healthy') return { tone: 'ok', label: '정상', reason };
    if (status === 'warning') return { tone: 'warn', label: '주의', reason };
    return { tone: 'block', label: '차단', reason };
}

export function remainingRatio(row: ApifyAccountCreditInventoryRow | undefined): number | null {
    if (!row || row.freshnessState !== 'fresh' || row.effectiveRemainingUsd === null
        || row.monthlyLimitUsd === null || row.monthlyLimitUsd <= 0) return null;
    return Math.max(0, Math.min(1, row.effectiveRemainingUsd / row.monthlyLimitUsd));
}

export const MAPPING_LABEL: Record<LeadInputRow['mappingStatus'], string> = {
    authenticated_user: '로그인 사용자',
    anonymous_device: '비로그인 · 익명 기기',
    legacy_unlinked: '기존 방식 입력',
    unlinked_after_deletion: '탈퇴 후 연결 해제',
};
