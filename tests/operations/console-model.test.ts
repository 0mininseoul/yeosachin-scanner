import { describe, expect, it } from "vitest";

describe("order-audit-console-contract", () => {
    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    const hash = 'a'.repeat(64);
    const timestamp = '2026-09-05T00:00:00.000Z';

    const summary = {
        requestId,
        version: 1,
        bundleHash: hash,
        previousVersionHash: null,
        sourceSetHash: hash,
        status: 'complete',
        completeness: 'complete',
        gapCodes: [],
        pipelineVersion: 'v2',
        pipelinePolicy: {},
        riskPolicyVersion: 'risk-v1',
        aiPolicyVersion: 'ai-v1',
        schedulerPolicyVersion: 'scheduler-v1',
        planId: 'basic',
        accessMode: 'production',
        orderId: null,
        targetInstagramId: 'target.account',
        targetProfileAvailable: true,
        targetPostsAvailable: true,
        targetPostCount: 12,
        followers: { declared: 100, collected: 100 },
        following: { declared: 80, collected: 80 },
        mutuals: {
            total: 10,
            public: 8,
            private: 2,
            screened: 8,
            declared: 10,
            collected: 10,
            listHash: hash,
            keyCoverage: { expected: [], observed: [], complete: true, missing: [], extra: [] },
        },
        gender: { initialResolved: 8, finalResolved: 7 },
        risk: { declared: 7, collected: 7 },
        interactions: {
            declared: 5,
            collected: 5,
            targetLikes: { declared: 3, collected: 3 },
            targetComments: { declared: 2, collected: 2 },
            candidateLikes: { declared: null, collected: null, evidenceCollected: null },
            tags: { declared: null, collected: null },
            mentions: { declared: null, collected: null },
        },
        providerRuns: [],
        stageStatus: {
            relationships: true,
            targetEvidence: true,
            candidateFeatures: true,
            riskScores: true,
            finalized: true,
            cost: 'complete',
            costSourceHash: hash,
            candidateKeyCoverage: { expected: [], observed: [], missing: [], extra: [], complete: true },
            targetLikes: true,
            targetComments: true,
            candidateLikes: false,
            tags: false,
            mentions: false,
            retainedEvidenceSourceSetHash: hash,
        },
        retention: {
            state: 'retained',
            queueStatus: 'completed',
            version: 1,
            assembledAt: timestamp,
            purgeFencedAt: null,
            purgeFenceReason: null,
            purgedAt: timestamp,
            queueUpdatedAt: timestamp,
        },
        assembledAt: timestamp,
        cost: {
            currency: 'USD',
            status: 'complete',
            knownUsd: 0.12,
            conservativeUsd: 0.14,
            totalKnownCostUsd: 0.12,
            totalConservativeCostUsd: 0.14,
            usageUnknown: false,
            missingSourceCodes: [],
            provenance: {},
        },
        usageUnknown: false,
    };

    describe('operator console audit payload contracts', () => {
        it('exports strict summary and section row schemas for real RPC payloads', async () => {
            const contractModule = await import('../../lib/services/analysis/order-audit-bundle');
            const summarySchema = contractModule.orderAuditSummarySchema;
            const rowSchemas = [
                contractModule.mutualAuditRowSchema,
                contractModule.genderAuditRowSchema,
                contractModule.interactionAuditRowSchema,
                contractModule.riskAuditRowSchema,
            ];

            expect(summarySchema).toBeDefined();
            expect(rowSchemas.every(Boolean)).toBe(true);
            expect(summarySchema.safeParse(summary).success).toBe(true);
            expect(summarySchema.safeParse({ ...summary, unexpected: true }).success).toBe(false);
        });

        it('accepts a Pro order with the widened 1,500 relationship and 1,200 detailed counts', async () => {
            const contractModule = await import('../../lib/services/analysis/order-audit-bundle');
            const listModule = await import('../../lib/services/analysis/order-audit-list');
            const pro = {
                ...summary,
                planId: 'pro',
                followers: { declared: 1_500, collected: 1_500 },
                following: { declared: 1_500, collected: 1_500 },
                mutuals: { ...summary.mutuals, total: 1_500, public: 1_200, private: 300, screened: 1_200, declared: 1_500, collected: 1_500 },
            };

            expect(contractModule.orderAuditSummarySchema.safeParse(pro).success).toBe(true);
            expect(contractModule.orderAuditSummarySchema.safeParse({ ...pro, planId: 'enterprise' }).success).toBe(false);
            expect(listModule.orderAuditListRowSchema.shape.planId.safeParse('pro').success).toBe(true);
            expect(listModule.orderAuditListRowSchema.shape.planId.safeParse('enterprise').success).toBe(false);
        });

        it('keeps independently paginated section payloads typed and rejects row shape drift', async () => {
            const contractModule = await import('../../lib/services/analysis/order-audit-bundle');
            const payloadSchema = contractModule.orderAuditLoadPayloadSchema;
            const mutual = {
                candidateId: 'candidate:1',
                username: 'candidate.one',
                mutualOrdinal: 1,
                followingOrdinal: 2,
                isPrivate: false,
                isVerified: false,
                profileAvailable: true,
                profileImageAvailable: true,
                profileFailureCode: null,
                finalInclusionState: 'included',
                completeness: 'complete',
            };

            expect(payloadSchema.safeParse({
                summary,
                section: 'mutuals',
                rows: [mutual],
                total: 1,
                nextCursor: null,
            }).success).toBe(true);
            expect(payloadSchema.safeParse({
                summary,
                section: 'mutuals',
                rows: [{ ...mutual, leakedToken: 'no' }],
                total: 1,
                nextCursor: null,
            }).success).toBe(false);
        });
    });
});

describe("order-audit-console-model", () => {
    describe('operator console presentation model', () => {
        it('identifies the first count divergence while leaving unknown counts explicit', async () => {
            const model = await import('../../lib/services/analysis/operator-console-model');

            expect(model.deriveFirstDivergence([
                { key: 'mutuals', declared: 10, collected: 10 },
                { key: 'gender-initial', declared: 10, collected: 8 },
                { key: 'gender-final', declared: 8, collected: 8 },
            ])).toEqual({ key: 'gender-initial', kind: 'divergence', missing: 2 });

            expect(model.deriveFirstDivergence([
                { key: 'mutuals', declared: 10, collected: 10 },
                { key: 'gender-initial', declared: null, collected: 8 },
                { key: 'gender-final', declared: 8, collected: 8 },
            ])).toEqual({ key: 'gender-initial', kind: 'unknown' });
        });

        it('counts as missing only what a step should have produced and did not', async () => {
            const model = await import('../../lib/services/analysis/operator-console-model');
            const counts = {
                followers: { declared: 312, collected: 310 }, following: { declared: 287, collected: 271 },
                mutuals: { declared: 183, collected: 183, public: 104, private: 79, screened: 104 },
                gender: { initialResolved: 61, finalResolved: 84, publicNonpersonalConfirmed: 3, publicUnresolved: 17, publicUnavailable: 6 },
                interactions: { targetLikes: { declared: 71, collected: 71 }, targetComments: { declared: null, collected: null } },
                risk: { declared: 22, collected: 22 },
            };
            const steps = model.deriveEvidenceSteps(counts);
            const state = Object.fromEntries(steps.map(step => [step.key, [step.state, step.missing]]));

            expect(steps.map(step => step.key)).toEqual([
                'relationships', 'mutuals', 'gender-initial', 'gender-final', 'target-likes', 'target-comments', 'risk',
            ]);
            expect(state.relationships).toEqual(['missing', 18]);
            // An ambiguous first pass moves on to the final pass: never a miss.
            expect(state['gender-initial']).toEqual(['ok', 0]);
            // Only profiles that could not be read count; undecided brand or pet accounts do not.
            expect(state['gender-final']).toEqual(['missing', 6]);
            expect(steps[3]!.parts.find(part => part.label === '성별 미확정')?.value).toBe(11);
            expect(state['target-comments']).toEqual(['unknown', null]);
            expect(state.risk).toEqual(['ok', 0]);

            const accepted = model.deriveEvidenceSteps(counts, { relationshipGapWithinTolerance: true })[0]!;
            expect([accepted.state, accepted.accepted, accepted.missing]).toEqual(['ok', true, 18]);
            // An order assembled before the unavailable count existed is unknown, not complete.
            const older = model.deriveEvidenceSteps({ ...counts, gender: { initialResolved: 61, finalResolved: 84 } })[3]!;
            expect([older.state, older.missing]).toEqual(['unknown', null]);
        });

        it('never renders stale or missing credit as a numeric current balance', async () => {
            const model = await import('../../lib/services/analysis/operator-console-model');

            expect(model.displayCreditUsd({ freshnessState: 'fresh', effectiveRemainingUsd: 1.25 })).toBe('$1.25');
            expect(model.displayCreditUsd({ freshnessState: 'stale', effectiveRemainingUsd: null })).toBe('미상');
            expect(model.displayCreditUsd({ freshnessState: 'missing', effectiveRemainingUsd: null })).toBe('미상');
            expect(model.displayCreditUsd({ freshnessState: 'fresh', effectiveRemainingUsd: null })).toBe('미상');
        });
    });
});

describe('published relationship count tolerance', () => {
    const auditStatus = {
        completenessStatus: 'inconsistent',
        costStatus: 'unknown',
        retentionState: 'retained',
    } as const;

    it('shows a warning for a verified in-tolerance relationship count gap', async () => {
        const { orderStatus } = await import('../../app/admin/console/console-data');
        expect(orderStatus({ ...auditStatus, relationshipCountGapWithinTolerance: true })).toMatchObject({
            tone: 'warn',
            label: '주의',
            reason: expect.stringContaining('팔로워·팔로잉 수집 기준 충족'),
        });
    });

    it('keeps unverified gaps and retention fences blocked', async () => {
        const { orderStatus } = await import('../../app/admin/console/console-data');
        expect(orderStatus(auditStatus).label).toBe('차단');
        expect(orderStatus({
            ...auditStatus,
            retentionState: 'fenced',
            relationshipCountGapWithinTolerance: true,
        }).label).toBe('차단');
    });
});

describe('preflight outcome distribution', () => {
    it('groups checked outcomes into the chart segments and lists excluded reasons', async () => {
        const { summarizePreflightDistribution } = await import('../../app/admin/console/preflight-distribution');
        const summary = summarizePreflightDistribution({
            checked: [
                { status: 'failed', code: 'TARGET_PRIVATE', count: 3358, inputs: 3841 },
                { status: 'completed', code: null, count: 7895, inputs: 8921 },
                { status: 'failed', code: 'INTERNAL_ERROR', count: 11, inputs: 12 },
                { status: 'failed', code: 'PLAN_CAPACITY_EXCEEDED', count: 882, inputs: 1012 },
                { status: 'failed', code: 'NEW_UNSEEN_CODE', count: 2, inputs: 2 },
                { status: 'failed', code: 'PROVIDER_TEMPORARY_FAILURE', count: 69, inputs: 78 },
            ],
            excluded: [
                { reason: 'requestRejected', count: 345, inputs: 365 },
                { reason: 'notRequested', count: 6300, inputs: 7232 },
                { reason: 'notStarted', count: 973, inputs: 1506 },
                { reason: 'processing', count: 0, inputs: 0 },
            ],
        });
        expect(summary.total).toBe(7895 + 3358 + 882 + 11 + 2 + 69);
        expect(summary.inputs).toBe(8921 + 3841 + 1012 + 12 + 2 + 78);
        expect(summary.segments.map(segment => [segment.key, segment.label, segment.count])).toEqual([
            ['completed', '완료', 7895],
            ['private', '비공개 계정', 3358],
            ['capacity', '수용 한도 초과', 882],
            ['other', '그 외 실패', 82],
        ]);
        expect(summary.segments.at(-1)?.detail).toEqual([
            { label: '수집 업체 일시 오류', count: 69 },
            { label: '내부 오류', count: 11 },
            { label: 'NEW_UNSEEN_CODE', count: 2 },
        ]);
        expect(summary.excluded).toEqual([
            { label: '연결 기록 없음', count: 6300 },
            { label: '요청 단계 차단', count: 345 },
            { label: '점검 미시작(장애)', count: 973 },
        ]);
        expect(summary.excludedTotal).toBe(6300 + 345 + 973);
    });

    it('reports an empty period without segments', async () => {
        const { summarizePreflightDistribution } = await import('../../app/admin/console/preflight-distribution');
        expect(summarizePreflightDistribution({ checked: [], excluded: [] })).toEqual({
            total: 0, inputs: 0, segments: [], excluded: [], excludedTotal: 0,
        });
    });
});
