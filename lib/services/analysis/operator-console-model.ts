export type ConsoleCountPair = {
    key: string;
    declared: number | null;
    collected: number | null;
};

export type FirstDivergence =
    | { key: string; kind: 'divergence'; missing: number }
    | { key: string; kind: 'unknown' };

/** Returns the first stage that cannot prove its declared count was collected. */
export function deriveFirstDivergence(
    stages: readonly ConsoleCountPair[],
): FirstDivergence | null {
    for (const stage of stages) {
        if (stage.declared === null || stage.collected === null) {
            return { key: stage.key, kind: 'unknown' };
        }
        if (stage.collected !== stage.declared) {
            return {
                key: stage.key,
                kind: 'divergence',
                missing: Math.max(0, stage.declared - stage.collected),
            };
        }
    }
    return null;
}

export function displayCreditUsd(input: {
    freshnessState: 'fresh' | 'stale' | 'missing';
    effectiveRemainingUsd: number | null;
}): string {
    if (input.freshnessState !== 'fresh' || input.effectiveRemainingUsd === null) return '미상';
    return `$${input.effectiveRemainingUsd.toFixed(2)}`;
}

export function displayUsd(value: number | null): string {
    return value === null ? '미상' : `$${value.toFixed(value < 1 ? 3 : 2)}`;
}

export function displayCostKnownUsd(value: number | null, status: string): string {
    if (status === 'not_available') return '원장 없음';
    return value === null ? '미확정' : displayUsd(value);
}

export function accountStatus(row: {
    healthState: 'healthy' | 'unhealthy' | 'missing';
    freshnessState: 'fresh' | 'stale' | 'missing';
    effectiveRemainingUsd: number | null;
    manuallyExcluded: boolean;
}): 'healthy' | 'warning' | 'blocked' | 'excluded' {
    if (row.manuallyExcluded) return 'excluded';
    if (row.healthState === 'missing' || row.freshnessState === 'missing') return 'blocked';
    if (row.healthState === 'unhealthy' || row.freshnessState === 'stale') return 'warning';
    if (row.effectiveRemainingUsd === null || row.effectiveRemainingUsd <= 0) return 'blocked';
    return 'healthy';
}

export type EvidenceStepKey =
    | 'relationships' | 'mutuals' | 'gender-initial' | 'gender-final' | 'target-likes' | 'target-comments' | 'risk';

export type EvidenceStepState = 'ok' | 'missing' | 'empty' | 'unknown';

export interface EvidenceStep {
    key: EvidenceStepKey;
    title: string;
    /** What the two numbers are: "수집 / 표시 수", "확정 / 판정 대상". */
    measure: string;
    done: number | null;
    expected: number | null;
    /** Rows the pipeline should have produced and did not. Null when a count is unknown. */
    missing: number | null;
    state: EvidenceStepState;
    /** A missing count that is expected and accepted, so it is shown but not flagged. */
    accepted: boolean;
    note: string;
    parts: readonly { label: string; value: number | null }[];
}

export interface EvidenceSummaryCounts {
    followers: { declared: number | null; collected: number | null };
    following: { declared: number | null; collected: number | null };
    mutuals: { declared: number; collected: number; public: number; private: number; screened: number };
    gender: {
        initialResolved: number; finalResolved: number;
        publicNonpersonalConfirmed?: number; publicUnresolved?: number; publicUnavailable?: number;
    };
    interactions: {
        targetLikes: { declared: number | null; collected: number | null };
        targetComments: { declared: number | null; collected: number | null };
    };
    risk: { declared: number; collected: number };
}

function shortfall(declared: number | null, collected: number | null): number | null {
    return declared === null || collected === null ? null : Math.max(0, declared - collected);
}

function countedStep(
    key: EvidenceStepKey, title: string, measure: string, pair: { declared: number | null; collected: number | null },
    notes: { ok: string; missing: (count: number) => string; empty: string },
    parts: EvidenceStep['parts'] = [],
): EvidenceStep {
    const missing = shortfall(pair.declared, pair.collected);
    const state: EvidenceStepState = missing === null ? 'unknown' : missing > 0 ? 'missing' : pair.declared === 0 ? 'empty' : 'ok';
    return {
        key, title, measure, done: pair.collected, expected: pair.declared, missing, state, accepted: false, parts,
        note: state === 'unknown' ? '기록된 수가 없어 누락 여부를 알 수 없습니다.'
            : state === 'missing' ? notes.missing(missing ?? 0) : state === 'empty' ? notes.empty : notes.ok,
    };
}

/**
 * The order's evidence steps in run order, each with the rows it should have produced and did not ("누락").
 * A gender step is missing only what could not be judged at all (조회 불가): an ambiguous first pass moves on to the
 * second pass by design, and a brand or pet account stays undecided by design, so neither is a miss.
 */
export function deriveEvidenceSteps(
    summary: EvidenceSummaryCounts,
    options: { relationshipGapWithinTolerance?: boolean } = {},
): EvidenceStep[] {
    const count = (value: number) => value.toLocaleString('ko-KR');
    const followerGap = shortfall(summary.followers.declared, summary.followers.collected);
    const followingGap = shortfall(summary.following.declared, summary.following.collected);
    const relationshipGap = followerGap === null || followingGap === null ? null : followerGap + followingGap;
    const relationshipAccepted = Boolean(relationshipGap && options.relationshipGapWithinTolerance);
    const relationships: EvidenceStep = {
        key: 'relationships', title: '팔로워·팔로잉 수집', measure: '수집 / 프로필 표시 수',
        done: summary.followers.collected === null || summary.following.collected === null
            ? null : summary.followers.collected + summary.following.collected,
        expected: summary.followers.declared === null || summary.following.declared === null
            ? null : summary.followers.declared + summary.following.declared,
        missing: relationshipGap,
        state: relationshipGap === null ? 'unknown' : relationshipGap > 0 && !relationshipAccepted ? 'missing' : 'ok',
        accepted: relationshipAccepted,
        note: relationshipGap === null ? '기록된 수가 없어 누락 여부를 알 수 없습니다.'
            : relationshipGap === 0 ? '프로필에 표시된 수만큼 모두 읽었습니다.'
            : relationshipAccepted ? `팔로워 ${count(followerGap ?? 0)}명, 팔로잉 ${count(followingGap ?? 0)}명을 읽지 못했지만 허용 범위 안입니다.`
            : `팔로워 ${count(followerGap ?? 0)}명, 팔로잉 ${count(followingGap ?? 0)}명을 읽지 못했습니다. 이 계정들의 맞팔 여부는 확인되지 않았습니다.`,
        parts: [
            { label: '팔로워 수집', value: summary.followers.collected }, { label: '팔로워 표시', value: summary.followers.declared },
            { label: '팔로잉 수집', value: summary.following.collected }, { label: '팔로잉 표시', value: summary.following.declared },
        ],
    };

    const screened = summary.mutuals.screened;
    const { initialResolved, finalResolved, publicNonpersonalConfirmed, publicUnresolved, publicUnavailable } = summary.gender;
    const initial: EvidenceStep = {
        key: 'gender-initial', title: '1차 성별 판정', measure: '1차 확정 / 판정 대상',
        done: initialResolved, expected: screened, missing: 0, state: screened === 0 ? 'empty' : 'ok', accepted: false,
        note: screened === 0 ? '판정할 공개 맞팔이 없습니다.'
            : `${count(initialResolved)}명을 1차에서 확정했고, 나머지 ${count(Math.max(0, screened - initialResolved))}명은 최종 판정으로 넘어갑니다. 넘어가는 건은 누락이 아닙니다.`,
        parts: [{ label: '1차 확정', value: initialResolved }, { label: '최종 판정으로', value: Math.max(0, screened - initialResolved) }],
    };
    const undecided = publicUnresolved === undefined ? null
        : publicUnavailable === undefined ? publicUnresolved : Math.max(0, publicUnresolved - publicUnavailable);
    const final: EvidenceStep = {
        key: 'gender-final', title: '최종 성별 판정', measure: '남·여 확정 / 판정 대상',
        done: finalResolved, expected: screened, missing: publicUnavailable ?? null,
        state: publicUnavailable !== undefined && publicUnavailable > 0 ? 'missing'
            : screened === 0 ? 'empty' : publicUnavailable === undefined ? 'unknown' : 'ok',
        accepted: false,
        note: screened === 0 && !publicUnavailable ? '판정할 공개 맞팔이 없습니다.'
            : publicUnavailable === undefined ? '프로필을 읽지 못한 건수가 따로 집계되지 않은 주문입니다. 아래 목록에서 조회 불가 건을 확인하세요.'
            : publicUnavailable > 0 ? `${count(publicUnavailable)}명은 프로필을 읽지 못해 판정하지 못했습니다. 성별 미확정(브랜드·반려동물 등)은 누락이 아닙니다.`
            : '판정 대상 전원을 판정했습니다. 성별 미확정(브랜드·반려동물 등)은 누락이 아닙니다.',
        parts: [
            { label: '남·여 확정', value: finalResolved },
            { label: '비개인 확인', value: publicNonpersonalConfirmed ?? null },
            { label: publicUnavailable === undefined ? '미확정(조회 불가 포함)' : '성별 미확정', value: undecided },
            { label: '조회 불가', value: publicUnavailable ?? null },
        ],
    };

    return [
        relationships,
        countedStep('mutuals', '맞팔 추출', '저장 / 추출', summary.mutuals, {
            ok: '추출한 맞팔 계정을 모두 저장했습니다.', empty: '맞팔 계정이 없습니다.',
            missing: missing => `맞팔 ${count(missing)}명이 저장되지 않았습니다.`,
        }, [{ label: '공개', value: summary.mutuals.public }, { label: '비공개', value: summary.mutuals.private }, { label: '판정 대상', value: screened }]),
        initial,
        final,
        countedStep('target-likes', '대상 게시물 좋아요', '수집 / 확인된 수', summary.interactions.targetLikes, {
            ok: '확인된 좋아요를 모두 저장했습니다.', empty: '맞팔이 누른 좋아요가 없습니다.',
            missing: missing => `좋아요 ${count(missing)}건이 저장되지 않았습니다.`,
        }),
        countedStep('target-comments', '대상 게시물 댓글', '수집 / 확인된 수', summary.interactions.targetComments, {
            ok: '확인된 댓글을 모두 저장했습니다.', empty: '맞팔이 단 댓글이 없습니다.',
            missing: missing => `댓글 ${count(missing)}건이 저장되지 않았습니다.`,
        }),
        countedStep('risk', '위험도 산출', '산출 / 공개 여성', summary.risk, {
            ok: '공개 여성 후보 전원의 점수를 산출했습니다.', empty: '공개 여성 후보가 없습니다.',
            missing: missing => `공개 여성 ${count(missing)}명의 점수가 없습니다.`,
        }),
    ];
}
