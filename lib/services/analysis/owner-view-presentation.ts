import type { ProgressEventV1, ProgressSnapshotV1 } from '@/lib/contracts/analysis-v2';
import { PLAN_IDS, type PlanId } from '@/lib/domain/analysis/plan-catalog';

export type OwnerProgressStatus =
    | 'queued'
    | 'processing'
    | 'completed'
    | 'failed'
    | 'upgrade_required';

export interface OwnerProgressPresentationInput {
    status: OwnerProgressStatus;
    tracks: Record<string, { state: string; stageCode: string }>;
    events: Array<{ copyCode: string }>;
    activeProfile: { maskedUsername: string } | null;
}

const V2_PROGRESS_COPY: Readonly<Record<string, string>> = {
    TARGET_PROFILE_READY: '대상 계정 프로필을 확인했습니다.',
    RELATIONSHIPS_COLLECTING: '팔로워와 팔로잉 목록을 수집하고 있습니다.',
    RELATIONSHIPS_COLLECTED: '맞팔 관계를 정리했습니다.',
    PUBLIC_PROFILES_COLLECTING: '공개 프로필을 확인하고 있습니다.',
    PROFILE_SCREENING: '맞팔 계정을 판독하고 있습니다.',
    PROFILES_SCREENED: '계정 특징 판독을 진행했습니다.',
    PRIVATE_NAMES_SCREENING: '수집한 단서를 정리하고 있습니다.',
    EVIDENCE_JOINING: '수집한 단서를 서로 맞춰보고 있습니다.',
    TARGET_INTERACTIONS_COLLECTING: '대상 계정의 상호작용을 확인하고 있습니다.',
    SHORTLIST_INTERACTIONS_COLLECTING: '주요 후보와의 상호작용을 비교하고 있습니다.',
    PARTNER_CONTEXT_CHECKING: '연애 관계로 보이는 맥락을 확인하고 있습니다.',
    SHORTLIST_READY: '정밀 판독할 후보를 추렸습니다.',
    CANDIDATES_RANKING: '위험도 순위를 계산하고 있습니다.',
    FINAL_SCORE_CALCULATING: '최종 위험도 점수를 계산하고 있습니다.',
    HIGH_RISK_CONFIRMED: '고위험 후보를 확인했습니다.',
    HIGH_RISK_NARRATIVES_WRITING: '고위험 후보의 총평을 정리하고 있습니다.',
    RESULT_FINALIZING: '최종 판독 결과를 정리하고 있습니다.',
    ANALYSIS_COMPLETED: '판독이 완료됐습니다.',
    POTENTIAL_HIGH_RISK_FOUND: '고위험 여성 후보 발견. AI가 단서를 더 맞춰보고 있어요.',
    FINDING_CORRECTED: '의심 신호 하나는 재판독으로 바로잡았어요.',
    FINDING_CONFIRMED: '의심 신호가 교차 확인됐어요. 증거는 계속 합산 중입니다.',
    RELATIONSHIP_AI_QUEUED: '관계 분석을 준비하고 있습니다.',
    RELATIONSHIP_AI_RUNNING: '맞팔 계정의 특징을 확인하고 있습니다.',
    RELATIONSHIP_AI_COMPLETE: '맞팔 계정 판독을 마쳤습니다.',
    INTERACTIONS_QUEUED: '상호작용 분석을 준비하고 있습니다.',
    INTERACTIONS_RUNNING: '좋아요와 댓글 단서를 확인하고 있습니다.',
    INTERACTIONS_COMPLETE: '상호작용 분석을 마쳤습니다.',
    FINALIZATION_QUEUED: '최종 정리를 준비하고 있습니다.',
    FINALIZATION_RUNNING: '최종 결과를 정리하고 있습니다.',
    FINALIZATION_COMPLETE: '최종 결과 정리를 마쳤습니다.',
};

const GENERIC_RUNNING_STAGE_CODES = new Set([
    'RELATIONSHIP_AI_RUNNING',
    'INTERACTIONS_RUNNING',
    'FINALIZATION_RUNNING',
]);

export function analysisV2EventCopy(copyCode: string): string {
    return V2_PROGRESS_COPY[copyCode] ?? '새로운 판독 단서를 확인하고 있습니다.';
}

export function analysisV2ProgressCopy(input: OwnerProgressPresentationInput): string {
    if (input.status === 'completed') return V2_PROGRESS_COPY.ANALYSIS_COMPLETED;
    if (input.status === 'failed') return '판독 처리 중 오류가 발생했습니다.';
    if (input.status === 'upgrade_required') {
        return '현재 계정 규모에 맞는 플랜을 다시 확인해주세요.';
    }
    // A completed/previously-running track may remain in the snapshot while a
    // concrete stage is active elsewhere. Prefer that concrete stage, then use
    // the same finalization/interactions/relationship fallback as the ring.
    const trackIds = ['relationshipAi', 'interactions', 'finalization'] as const;
    const concreteTrackId = trackIds.find(trackId => {
        const track = input.tracks[trackId];
        return track?.state === 'running'
            && !GENERIC_RUNNING_STAGE_CODES.has(track.stageCode);
    });
    const activeTrackId = concreteTrackId
        ?? [...trackIds].reverse().find(trackId => input.tracks[trackId]?.state === 'running');
    const activeStageCode = activeTrackId
        ? input.tracks[activeTrackId]?.stageCode
        : undefined;
    const activeStageCopy = activeStageCode
        ? V2_PROGRESS_COPY[activeStageCode]
        : null;
    if (input.activeProfile) {
        return `@${input.activeProfile.maskedUsername} · ${
            activeStageCopy || '프로필을 확인하고 있습니다.'
        }`;
    }
    if (activeStageCode) {
        return activeStageCopy || '서버에서 판독을 진행하고 있습니다.';
    }

    const latestCopyCode = input.events.at(-1)?.copyCode;
    return (latestCopyCode && analysisV2EventCopy(latestCopyCode))
        || '서버에서 판독을 진행하고 있습니다.';
}

export function analysisV2MutualReviewProgressCopy(
    events: readonly ProgressEventV1[],
    review: ProgressSnapshotV1['mutualReview'],
): string | null {
    let mutualCount = review?.mutualCount ?? 0;
    let reviewedCount = review?.reviewedCount ?? 0;
    if (!review) {
        for (const event of events) {
            const count = event.aggregateCount;
            if (event.state !== 'confirmed' || count === null || count < 1) continue;
            if (event.eventCode === 'RELATIONSHIP_PROGRESS' && event.copyCode === 'RELATIONSHIPS_COLLECTED') {
                mutualCount = Math.max(mutualCount, count);
            } else if (event.eventCode === 'PROFILE_SCREENED' && event.copyCode === 'PROFILES_SCREENED') {
                // Concurrent checkpoints may arrive with an older cumulative total.
                reviewedCount = Math.max(reviewedCount, count);
            }
        }
    }

    if (!review && mutualCount === 0) return null;
    const mutual = `맞팔 ${mutualCount.toLocaleString('ko-KR')}명`;
    if (reviewedCount === 0 || reviewedCount > mutualCount) return `${mutual} 확인`;
    return `${mutual} 중 공개 계정 ${reviewedCount.toLocaleString('ko-KR')}명 검토 완료`;
}

export function analysisDurationProgressCopy(isDevPresentation: boolean, expectedMaxMinutes?: number | null): string {
    if (isDevPresentation) return '테스트 분석은 약 45초 동안 진행돼요';
    if (expectedMaxMinutes === 60) return '분석 시작 후 완료까지 최대 1시간이 걸릴 수 있어요.';
    if (typeof expectedMaxMinutes === 'number' && Number.isSafeInteger(expectedMaxMinutes) && expectedMaxMinutes > 0) {
        return `분석 시작 후 완료까지 최대 ${expectedMaxMinutes}분이 걸릴 수 있어요.`;
    }
    return '계정 규모와 수집 상황에 따라 판독 시간이 달라질 수 있어요';
}

export const OWNER_RESULT_PAGE_SIZE = 50;

export function boundedOwnerResultPage<T>(items: readonly T[]): T[] {
    return items.slice(0, OWNER_RESULT_PAGE_SIZE);
}

export type OwnerRecentMutualLimit = 3 | 5;

export function ownerRecentMutualLimit(
    publicFemaleCount: number,
    hasMultiplePublicPages: boolean,
): OwnerRecentMutualLimit {
    return publicFemaleCount <= 5 && !hasMultiplePublicPages ? 3 : 5;
}

export function ownerRecentMutualBadgeLabel(limit: OwnerRecentMutualLimit): string {
    return `가장 최근 맞팔한 여성 TOP${limit}`;
}

/* ---- result summary counts ---- */

export interface ResultSummaryCounts {
    mutual: number;
    publicCount: number;
    privateCount: number;
    screened: number;
}

export type OwnerRiskGrade = 'high_risk' | 'caution' | 'normal';

/**
 * Counts only the canonical grade returned by the V1 result service.
 *
 * This intentionally does not use rank: ranking is presentation order and is
 * not the result's risk classification.
 */
export function countHighRiskGrades(
    accounts: readonly { riskGrade: OwnerRiskGrade }[],
): number {
    return accounts.filter(account => account.riskGrade === 'high_risk').length;
}

/**
 * Counts only the canonical band returned by the V2 result service.
 *
 * Keep this separate from the V1 helper so a future contract change cannot
 * silently make the UI count a derived score or featured rank instead.
 */
export function countHighRiskBands(
    accounts: readonly { riskBand: OwnerRiskGrade }[],
): number {
    return accounts.filter(account => account.riskBand === 'high_risk').length;
}

// The contract guarantees publicMutuals + privateMutuals === detectedMutuals and
// that the gender totals sum to screenedMutuals (the screened public count). These
// are surfaced verbatim so the header numbers stay internally consistent.
export function resultSummaryCounts(summary: {
    detectedMutuals: number;
    publicMutuals: number;
    privateMutuals: number;
    screenedMutuals: number;
}): ResultSummaryCounts {
    return {
        mutual: summary.detectedMutuals,
        publicCount: summary.publicMutuals,
        privateCount: summary.privateMutuals,
        screened: summary.screenedMutuals,
    };
}

/* ---- cursor-safe page-number pagination ---- */

export interface ResultPageCursorState {
    cursors: ReadonlyArray<string | null>;
    frontierNextCursor: string | null;
}

export type ResultPageCursorResolution =
    | { kind: 'known'; cursor: string | null }
    | { kind: 'frontier'; cursor: string }
    | { kind: 'unreachable' };

// The result API is cursor-paginated, so we can only land on a page whose fetch
// cursor we already hold: any visited page (cursors[i]) or exactly one page past
// the furthest visited page (the frontier cursor). Everything else is unreachable.
export function resolveResultPageCursor(
    state: ResultPageCursorState,
    targetPageIndex: number,
): ResultPageCursorResolution {
    if (!Number.isSafeInteger(targetPageIndex) || targetPageIndex < 0) {
        return { kind: 'unreachable' };
    }
    if (targetPageIndex < state.cursors.length) {
        return { kind: 'known', cursor: state.cursors[targetPageIndex] };
    }
    if (targetPageIndex === state.cursors.length && state.frontierNextCursor !== null) {
        return { kind: 'frontier', cursor: state.frontierNextCursor };
    }
    return { kind: 'unreachable' };
}

export type ResultPaginationItem =
    | { type: 'page'; pageIndex: number; label: string; current: boolean }
    | { type: 'ellipsis'; key: string };

export interface ResultPaginationView {
    items: ResultPaginationItem[];
    hasPrevious: boolean;
    hasNext: boolean;
}

// Builds a compact numbered pager. Reachable pages are the visited pages plus,
// when a frontier cursor exists, one page beyond them. Far pages collapse into a
// single ellipsis so the control stays compact on the 480px mobile layout.
export function resultPaginationModel(input: {
    pageIndex: number;
    knownPageCount: number;
    hasFrontier: boolean;
}): ResultPaginationView | null {
    const { pageIndex, knownPageCount, hasFrontier } = input;
    if (
        !Number.isSafeInteger(pageIndex)
        || pageIndex < 0
        || !Number.isSafeInteger(knownPageCount)
        || knownPageCount < 1
    ) {
        return null;
    }
    const lastIndex = knownPageCount - 1 + (hasFrontier ? 1 : 0);
    if (lastIndex <= 0) return null;

    const anchors = new Set<number>();
    for (const candidate of [0, lastIndex, pageIndex - 1, pageIndex, pageIndex + 1]) {
        if (candidate >= 0 && candidate <= lastIndex) anchors.add(candidate);
    }
    const ordered = [...anchors].sort((a, b) => a - b);

    const items: ResultPaginationItem[] = [];
    let previous = -1;
    for (const index of ordered) {
        if (previous >= 0 && index - previous > 1) {
            items.push({ type: 'ellipsis', key: `gap-${previous}-${index}` });
        }
        items.push({
            type: 'page',
            pageIndex: index,
            label: String(index + 1),
            current: index === pageIndex,
        });
        previous = index;
    }

    return {
        items,
        hasPrevious: pageIndex > 0,
        hasNext: pageIndex < lastIndex,
    };
}

// The threat meter renders as a fixed 10-segment gauge so that one filled
// segment maps to one point of the rounded 1-10 risk score.
export const DEFAULT_THREAT_METER_SEGMENTS = 10;

const GRADE_FILL_RATIOS: Readonly<Record<OwnerRiskGrade, number>> = {
    high_risk: 9 / 10,
    caution: 6 / 10,
    normal: 3 / 10,
};

export function threatMeterFillCount(input: {
    grade: OwnerRiskGrade;
    displayScore?: number;
    segments: number;
}): number {
    if (!Number.isSafeInteger(input.segments) || input.segments < 1) return 0;
    const ratio = typeof input.displayScore === 'number' && Number.isFinite(input.displayScore)
        ? Math.min(10, Math.max(1, input.displayScore)) / 10
        : GRADE_FILL_RATIOS[input.grade];
    return Math.min(input.segments, Math.max(1, Math.round(ratio * input.segments)));
}

// Owner-facing risk scores are shown without decimals; the same rounded value
// drives the filled segment count so the gauge and the number never disagree.
export function roundedOwnerScore(displayScore: number): number {
    return Math.round(displayScore);
}

/* The score as a percentage, on the same scale the meter fills to.
 *
 * `roundedOwnerScore` and the bar disagreed: a 3.8 printed as 4/10 while the bar
 * sat at 38%. Both now come off the same ratio, so the number is what the bar
 * shows rather than a rounding of it. */
export function ownerScorePercent(displayScore: number): number {
    if (!Number.isFinite(displayScore)) return 0;
    return Math.round(Math.min(10, Math.max(0, displayScore)) * 10);
}

export interface GenderBreakdownSlice {
    count: number;
    percentage: number;
}

export interface GenderBreakdown {
    male: GenderBreakdownSlice;
    female: GenderBreakdownSlice;
    unknown: GenderBreakdownSlice;
}

export function genderBreakdownTotal(breakdown: GenderBreakdown): number {
    return breakdown.male.count + breakdown.female.count + breakdown.unknown.count;
}

export const OWNER_GENDER_LABELS = {
    male: '남자',
    female: '여자',
    unknown: '기타(브랜드, 비활 등)',
} as const;

// Converts raw male/female/unknown counts into display slices with integer
// percentages. A zero total is reported as 0% everywhere instead of dividing.
export function genderBreakdownFromStats(stats: {
    male: number;
    female: number;
    unknown: number;
}): GenderBreakdown {
    const total = stats.male + stats.female + stats.unknown;
    const slice = (count: number): GenderBreakdownSlice => ({
        count,
        percentage: total > 0 ? Math.round((count / total) * 100) : 0,
    });
    return {
        male: slice(stats.male),
        female: slice(stats.female),
        unknown: slice(stats.unknown),
    };
}

export interface AnalysisPlanBadgePresentation {
    planId: PlanId;
    label: string;
    className: string;
}

// Every plan reads in the brand crimson. The tiers are already named in the
// label, so spending a second accent colour on them only competed with the
// status rail, which is the archive's actual scanning signal.
const PLAN_BADGES = {
    basic: {
        planId: 'basic',
        label: 'BASIC',
        className: 'text-blood-2',
    },
    standard: {
        planId: 'standard',
        label: 'STANDARD',
        className: 'text-blood-2',
    },
    plus: {
        planId: 'plus',
        label: 'PLUS',
        className: 'text-blood-2',
    },
    pro: {
        planId: 'pro',
        label: 'PRO',
        className: 'text-blood-2',
    },
} as const satisfies Readonly<Record<PlanId, AnalysisPlanBadgePresentation>>;

export function analysisPlanBadgePresentation(
    rawPlanId: string | null | undefined
): AnalysisPlanBadgePresentation {
    const planId = PLAN_IDS.find(candidate => candidate === rawPlanId) ?? 'basic';
    return PLAN_BADGES[planId];
}

export type V2ResultFailureAction = 'show_error' | 'show_progress';

export function v2ResultFailureAction(input: {
    resultStatus: number;
    progressStatus: OwnerProgressStatus | null;
}): V2ResultFailureAction {
    if (input.resultStatus !== 404) return 'show_error';
    return input.progressStatus !== null && input.progressStatus !== 'completed'
        ? 'show_progress'
        : 'show_error';
}
