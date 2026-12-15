import { describe, expect, it } from 'vitest';
import {
    PAID_RELATIONSHIP_COVERAGE_POLICY,
    RELATIONSHIP_COVERAGE_POLICY,
} from '@/lib/analysis/relationship-coverage-policy';
import {
    analysisResultPageV1Schema,
    analysisResultSummaryV1Schema,
    freshAdmissionErrorResponseV1Schema,
    planKeyedRecordSchema,
    preflightStatusV1Schema,
    progressSnapshotV1Schema,
    testEntitlementResponseV1Schema,
} from '../../lib/contracts/analysis-v2';
import { z } from 'zod';
import { encodeResultCursor } from '@/lib/domain/analysis/result-pagination';

const requestId = '123e4567-e89b-42d3-a456-426614174000';
const expiresAt = '2026-07-13T12:00:00.000Z';

describe('analysis V2 public contracts', () => {
    it('never exposes internal screening failure aggregates in the owner summary', () => {
        const legacy = {
            targetInstagramId: 'target',
            targetProfileImage: null,
            planId: 'basic',
            followers: {
                declared: 3,
                collected: 3,
                coverageRatio: 1,
                meetsCoverageGate: true,
                exactCountMatch: true,
            },
            following: {
                declared: 3,
                collected: 3,
                coverageRatio: 1,
                meetsCoverageGate: true,
                exactCountMatch: true,
            },
            detectedMutuals: 3,
            publicMutuals: 3,
            privateMutuals: 0,
            screenedMutuals: 3,
            genderStats: { male: 1, female: 1, unknown: 1 },
            successfullyScreenedMutuals: 1,
            fetchUnavailableMutuals: 1,
            mediaUnavailableMutuals: 1,
            notScreenedMutuals: 0,
            exclusionApplied: false,
            scorePolicyVersion: 'risk-policy-v2.2',
        };

        const parsed = analysisResultSummaryV1Schema.parse({
            ...legacy,
            analysisUnavailableMutuals: 1,
        });
        expect(parsed.targetFullName).toBeNull();
        expect(parsed).not.toHaveProperty('successfullyScreenedMutuals');
        expect(parsed).not.toHaveProperty('fetchUnavailableMutuals');
        expect(parsed).not.toHaveProperty('mediaUnavailableMutuals');
        expect(parsed).not.toHaveProperty('analysisUnavailableMutuals');
        expect(analysisResultSummaryV1Schema.safeParse({
            ...legacy,
            scorePolicyVersion: 'risk-policy-v2.3',
        }).success).toBe(true);
        const withoutGenderStats: Partial<typeof legacy> = { ...legacy };
        delete withoutGenderStats.genderStats;
        expect(analysisResultSummaryV1Schema.safeParse(withoutGenderStats).success)
            .toBe(false);
        expect(analysisResultSummaryV1Schema.safeParse({
            ...legacy,
            genderStats: { male: 1, female: 1, unknown: 0 },
        }).success).toBe(false);
        expect(analysisResultSummaryV1Schema.parse({
            ...legacy,
            targetFullName: '김준호',
        }).targetFullName).toBe('김준호');
        expect(analysisResultSummaryV1Schema.safeParse({
            ...legacy,
            targetFullName: '가'.repeat(201),
        }).success).toBe(false);
        const shareToken = 'a'.repeat(64);
        expect(analysisResultSummaryV1Schema.safeParse({
            ...legacy,
            targetProfileImage:
                `/api/share/${shareToken}/image?kind=target`,
        }).success).toBe(true);
        expect(analysisResultSummaryV1Schema.safeParse({
            ...legacy,
            targetProfileImage:
                `/api/share/${shareToken}/image?kind=target`
                + '&candidateId=unexpected',
        }).success).toBe(false);
        expect(analysisResultSummaryV1Schema.safeParse({
            ...legacy,
            targetProfileImage:
                `/api/share/${shareToken}/image?kind=female`,
        }).success).toBe(false);
    });

    it('accepts a PostgreSQL JSON-rounded coverage ratio when the counts are consistent', () => {
        const databaseRoundTrip = JSON.parse(JSON.stringify({
            targetInstagramId: 'target',
            targetProfileImage: null,
            planId: 'standard',
            followers: {
                declared: 664,
                collected: 663,
                coverageRatio: 0.998493975903614,
                meetsCoverageGate: true,
                exactCountMatch: false,
            },
            following: {
                declared: 3,
                collected: 3,
                coverageRatio: 1,
                meetsCoverageGate: true,
                exactCountMatch: true,
            },
            detectedMutuals: 3,
            publicMutuals: 3,
            privateMutuals: 0,
            screenedMutuals: 3,
            genderStats: { male: 1, female: 1, unknown: 1 },
            notScreenedMutuals: 0,
            exclusionApplied: false,
            scorePolicyVersion: 'risk-policy-v2.2',
        }));

        expect(analysisResultSummaryV1Schema.safeParse(databaseRoundTrip).success).toBe(true);
    });

    it('accepts the new coverage rule only when both stored directions use it', () => {
        const followers = {
            declared: 50, collected: 45, coverageRatio: 0.9, meetsCoverageGate: true, exactCountMatch: false,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        };
        const following = {
            declared: 160, collected: 150, coverageRatio: 150 / 160, meetsCoverageGate: true, exactCountMatch: false,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        };
        const summary = {
            targetInstagramId: 'target', targetProfileImage: null, planId: 'basic',
            followers, following, detectedMutuals: 3, publicMutuals: 2, privateMutuals: 1,
            screenedMutuals: 2, genderStats: { male: 1, female: 1, unknown: 0 },
            notScreenedMutuals: 0, exclusionApplied: false, scorePolicyVersion: 'risk-policy-v2.5',
        };

        expect(analysisResultSummaryV1Schema.parse(summary)).toMatchObject({
            publicMutuals: 2, genderStats: { male: 1, female: 1, unknown: 0 },
        });
        for (const bad of [
            { ...summary, following: { ...following, relationshipCoveragePolicy: undefined } },
            { ...summary, followers: { ...followers, collected: 44, coverageRatio: 0.88 } },
            { ...summary, following: { ...following, collected: 149, coverageRatio: 149 / 160 } },
        ]) {
            expect(analysisResultSummaryV1Schema.safeParse(bad).success).toBe(false);
        }
    });

    describe('paid 95 percent coverage policy', () => {
        const side = (declared: number, collected: number, policy: string | null = PAID_RELATIONSHIP_COVERAGE_POLICY) => ({
            declared, collected, coverageRatio: declared === 0 ? 1 : collected / declared,
            meetsCoverageGate: true, exactCountMatch: declared === collected,
            ...(policy ? { relationshipCoveragePolicy: policy } : {}),
        });
        const summaryOf = (planId: 'basic' | 'pro', followers: object, following: object) => ({
            targetInstagramId: 'target', targetProfileImage: null, planId,
            followers, following, detectedMutuals: 3, publicMutuals: 2, privateMutuals: 1,
            screenedMutuals: 2, genderStats: { male: 1, female: 1, unknown: 0 },
            notScreenedMutuals: 0, exclusionApplied: false, scorePolicyVersion: 'risk-policy-v2.6',
        });
        const parses = (value: unknown) => analysisResultSummaryV1Schema.safeParse(value).success;

        it('accepts a Pro side at 1,425 of 1,500 and rejects 1,424', () => {
            expect(parses(summaryOf('pro', side(1_500, 1_425), side(1_500, 1_500)))).toBe(true);
            expect(parses(summaryOf('pro', side(1_500, 1_424), side(1_500, 1_500)))).toBe(false);
            expect(parses(summaryOf('pro', side(1_500, 1_500), side(1_500, 1_425)))).toBe(true);
            expect(parses(summaryOf('pro', side(1_500, 1_500), side(1_500, 1_424)))).toBe(false);
        });

        it('applies the paid rule to Basic and keeps the old rule for the old policy', () => {
            expect(parses(summaryOf('basic', side(400, 380), side(400, 400)))).toBe(true);
            expect(parses(summaryOf('basic', side(400, 379), side(400, 400)))).toBe(false);
            const old = (collected: number) => side(400, collected, RELATIONSHIP_COVERAGE_POLICY);
            expect(parses(summaryOf('basic', old(390), old(400)))).toBe(true);
            expect(parses(summaryOf('basic', old(389), old(400)))).toBe(false);
            expect(parses(summaryOf('basic', old(380), old(400)))).toBe(false);
        });

        it('still requires both sides to name the same policy', () => {
            expect(parses(summaryOf('pro', side(1_500, 1_500), side(1_500, 1_500, RELATIONSHIP_COVERAGE_POLICY)))).toBe(false);
            expect(parses(summaryOf('pro', side(1_500, 1_500), side(1_500, 1_500, null)))).toBe(false);
        });

        it('needs no agreed-list waiver at 95 percent and rejects that waiver under the paid policy', () => {
            expect(parses(summaryOf('pro', side(1_500, 1_425), side(1_000, 950)))).toBe(true);
            const waived = { ...side(1_500, 1_424), meetsCoverageGate: false, coverageWaiver: 'agreed_provider_list' };
            expect(parses(summaryOf('pro', waived, side(1_500, 1_500)))).toBe(false);
        });
    });

    it.each([[380, 376, 357, 356], [193, 191, 343, 341]] as const)(
        'preserves the actual shortfall in the explicitly approved Basic result (%s followers declared)',
        (followersDeclared, followersCollected, followingDeclared, followingCollected) => {
            const followers = { declared: followersDeclared, collected: followersCollected,
                coverageRatio: followersCollected / followersDeclared,
                meetsCoverageGate: false, exactCountMatch: false, coverageWaiver: 'one_follower_shortfall' };
            const following = { declared: followingDeclared, collected: followingCollected,
                coverageRatio: followingCollected / followingDeclared,
                meetsCoverageGate: true, exactCountMatch: false };
            const summary = { targetInstagramId: 'target', targetProfileImage: null, planId: 'basic', followers, following,
                detectedMutuals: 0, publicMutuals: 0, privateMutuals: 0, screenedMutuals: 0,
                genderStats: { male: 0, female: 0, unknown: 0 }, notScreenedMutuals: 0,
                exclusionApplied: false, scorePolicyVersion: 'risk-policy-v2.5' };
            expect(analysisResultSummaryV1Schema.parse(summary).followers).toEqual(followers);
            for (const invalid of [
                { ...summary, followers: { ...followers, coverageWaiver: undefined } },
                { ...summary, followers: { ...followers, coverageRatio: 0.99, meetsCoverageGate: true } },
                { ...summary, followers: { ...followers, collected: followersCollected - 1,
                    coverageRatio: (followersCollected - 1) / followersDeclared } },
                { ...summary, following: { ...following, collected: followingCollected - 1,
                    coverageRatio: (followingCollected - 1) / followingDeclared } },
                { ...summary, following: { ...following, coverageWaiver: 'one_follower_shortfall' } },
                { ...summary, planId: 'standard' },
            ]) {
                expect(analysisResultSummaryV1Schema.safeParse(invalid).success).toBe(false);
            }
        },
    );

    it.each([
        { planId: 'standard', followersDeclared: 694, followersCollected: 660, followingDeclared: 318, followingCollected: 315 },
        { planId: 'plus', followersDeclared: 1080, followersCollected: 1044, followingDeclared: 340, followingCollected: 339 },
    ])('accepts the approved $planId follower union and preserves the missing counts', ({
        planId, followersDeclared, followersCollected, followingDeclared, followingCollected,
    }) => {
        const followers = {
            declared: followersDeclared, collected: followersCollected, coverageRatio: followersCollected / followersDeclared,
            meetsCoverageGate: false, exactCountMatch: false,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY, coverageWaiver: 'approved_follower_union',
        };
        const following = {
            declared: followingDeclared, collected: followingCollected, coverageRatio: followingCollected / followingDeclared,
            meetsCoverageGate: true, exactCountMatch: false,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        };
        const summary = {
            targetInstagramId: 'target', targetProfileImage: null, planId, followers, following,
            detectedMutuals: 3, publicMutuals: 2, privateMutuals: 1, screenedMutuals: 2,
            genderStats: { male: 1, female: 1, unknown: 0 }, notScreenedMutuals: 0,
            exclusionApplied: false, scorePolicyVersion: 'risk-policy-v2.5',
        };
        expect(analysisResultSummaryV1Schema.parse(summary)).toMatchObject({ followers, following });

        for (const invalid of [
            { ...summary, planId: planId === 'plus' ? 'standard' : 'plus' },
            { ...summary, followers: { ...followers, coverageWaiver: undefined } },
            { ...summary, followers: { ...followers, meetsCoverageGate: true } },
            { ...summary, followers: { ...followers, collected: followersCollected - 1, coverageRatio: (followersCollected - 1) / followersDeclared } },
            { ...summary, following: { ...following, collected: followingCollected - 1, coverageRatio: (followingCollected - 1) / followingDeclared } },
            { ...summary, following: { ...following, coverageWaiver: 'approved_follower_union' } },
        ]) {
            expect(analysisResultSummaryV1Schema.safeParse(invalid).success).toBe(false);
        }
    });

    it('accepts the approved 18:43 Basic following shortfall only at its exact counts', () => {
        const followers = {
            declared: 204, collected: 204, coverageRatio: 1, meetsCoverageGate: true, exactCountMatch: true,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
        };
        const following = {
            declared: 209, collected: 193, coverageRatio: 193 / 209, meetsCoverageGate: false, exactCountMatch: false,
            relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY, coverageWaiver: 'approved_following_shortfall',
        };
        const summary = {
            targetInstagramId: 'target', targetProfileImage: null, planId: 'basic', followers, following,
            detectedMutuals: 3, publicMutuals: 2, privateMutuals: 1, screenedMutuals: 2,
            genderStats: { male: 1, female: 1, unknown: 0 }, notScreenedMutuals: 0,
            exclusionApplied: false, scorePolicyVersion: 'risk-policy-v2.5',
        };
        expect(analysisResultSummaryV1Schema.parse(summary)).toMatchObject({ followers, following });

        for (const invalid of [
            { ...summary, planId: 'standard' },
            { ...summary, following: { ...following, coverageWaiver: undefined } },
            { ...summary, following: { ...following, relationshipCoveragePolicy: undefined } },
            { ...summary, following: { ...following, collected: 192, coverageRatio: 192 / 209 } },
            { ...summary, following: { ...following, declared: 210, coverageRatio: 193 / 210 } },
            { ...summary, followers: { ...followers, collected: 203, coverageRatio: 203 / 204, exactCountMatch: false } },
            { ...summary, followers: { ...followers, coverageWaiver: 'approved_following_shortfall' } },
        ]) {
            expect(analysisResultSummaryV1Schema.safeParse(invalid).success).toBe(false);
        }
    });

    it('accepts the verified 17:19 Basic correction only at the original relationship counts', () => {
        const summary = {
            targetInstagramId: 'target', targetProfileImage: null, planId: 'basic',
            followers: {
                declared: 123, collected: 112, coverageRatio: 112 / 123, meetsCoverageGate: false,
                exactCountMatch: false, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
                coverageWaiver: 'approved_follower_shortfall',
            },
            following: {
                declared: 145, collected: 145, coverageRatio: 1, meetsCoverageGate: true,
                exactCountMatch: true, relationshipCoveragePolicy: RELATIONSHIP_COVERAGE_POLICY,
            },
            detectedMutuals: 81, publicMutuals: 39, privateMutuals: 42, screenedMutuals: 39,
            genderStats: { male: 20, female: 12, unknown: 7 }, notScreenedMutuals: 0,
            exclusionApplied: false, scorePolicyVersion: 'risk-policy-v2.6',
        };
        expect(analysisResultSummaryV1Schema.safeParse(summary).success).toBe(true);
        expect(analysisResultSummaryV1Schema.safeParse({ ...summary, planId: 'standard' }).success).toBe(false);
        expect(analysisResultSummaryV1Schema.safeParse({
            ...summary, followers: { ...summary.followers, coverageWaiver: undefined },
        }).success).toBe(false);
    });

    it('rejects a materially wrong coverage ratio even when the other coverage fields match', () => {
        expect(analysisResultSummaryV1Schema.safeParse({
            targetInstagramId: 'target',
            targetProfileImage: null,
            planId: 'standard',
            followers: {
                declared: 664,
                collected: 663,
                coverageRatio: 0.998,
                meetsCoverageGate: true,
                exactCountMatch: false,
            },
            following: {
                declared: 3,
                collected: 3,
                coverageRatio: 1,
                meetsCoverageGate: true,
                exactCountMatch: true,
            },
            detectedMutuals: 3,
            publicMutuals: 3,
            privateMutuals: 0,
            screenedMutuals: 3,
            genderStats: { male: 1, female: 1, unknown: 1 },
            notScreenedMutuals: 0,
            exclusionApplied: false,
            scorePolicyVersion: 'risk-policy-v2.2',
        }).success).toBe(false);
    });

    it('recovers only a strictly bound consumed preflight request', () => {
        expect(preflightStatusV1Schema.parse({
            schemaVersion: 1,
            preflightId: requestId,
            status: 'consumed',
            exclusionDecision: 'exclude',
            requestId,
        })).toEqual({
            schemaVersion: 1,
            preflightId: requestId,
            status: 'consumed',
            exclusionDecision: 'exclude',
            requestId,
        });
        expect(preflightStatusV1Schema.safeParse({
            schemaVersion: 1,
            preflightId: requestId,
            status: 'consumed',
            exclusionDecision: 'exclude',
        }).success).toBe(false);
        expect(preflightStatusV1Schema.safeParse({
            schemaVersion: 1,
            preflightId: requestId,
            status: 'consumed',
            requestId,
            targetInstagramId: 'raw.target',
        }).success).toBe(false);
    });

    it('strictly validates fresh admission plan snapshots before client use', () => {
        const latestPlan = {
            followersCount: 620,
            followingCount: 710,
            capacityRequiredPlanId: 'standard',
            requiredPlanId: 'standard',
            selectedPlanId: 'basic',
            pricingVersion: 'deferred',
            refreshedAt: '2026-07-14T12:00:00.000Z',
            plans: [
                {
                    planId: 'basic',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 400, following: 400 },
                    detailedMutualLimit: 300,
                    selectionState: 'unavailable',
                    unavailableReason: 'below_required_plan',
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
                {
                    planId: 'standard',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 800, following: 800 },
                    detailedMutualLimit: 600,
                    selectionState: 'required',
                    unavailableReason: null,
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
                {
                    planId: 'plus',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 1_200, following: 1_200 },
                    detailedMutualLimit: 900,
                    selectionState: 'available_upgrade',
                    unavailableReason: null,
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
            ],
        } as const;
        const response = {
            error: '최신 계정 정보로 분석 가능 여부를 확인할 수 없습니다.',
            code: 'ANALYSIS_V2_PLAN_NOT_ALLOWED',
            latestPlan,
        } as const;

        expect(freshAdmissionErrorResponseV1Schema.safeParse(response).success).toBe(true);
        expect(freshAdmissionErrorResponseV1Schema.safeParse({
            ...response,
            latestPlan: { ...latestPlan, rawProfile: { username: 'target' } },
        }).success).toBe(false);
        expect(freshAdmissionErrorResponseV1Schema.safeParse({
            ...response,
            latestPlan: {
                ...latestPlan,
                plans: latestPlan.plans.map((plan, index) => index === 1
                    ? { ...plan, pricingVersion: 'tampered' }
                    : plan),
            },
        }).success).toBe(false);
        expect(freshAdmissionErrorResponseV1Schema.safeParse({
            ...response,
            latestPlan: { ...latestPlan, requiredPlanId: null },
        }).success).toBe(false);
        expect(freshAdmissionErrorResponseV1Schema.safeParse({
            ...response,
            latestPlan: {
                ...latestPlan,
                plans: [latestPlan.plans[1], latestPlan.plans[0], latestPlan.plans[2]],
            },
        }).success).toBe(false);
    });

    it('distinguishes durable admission polling from an accepted analysis request', () => {
        expect(testEntitlementResponseV1Schema.parse({
            schemaVersion: 1,
            preflightId: requestId,
            status: 'admission_pending',
            backgroundProcessing: true,
            retryAfterMs: 1_000,
        })).toMatchObject({ status: 'admission_pending', retryAfterMs: 1_000 });

        expect(testEntitlementResponseV1Schema.parse({
            schemaVersion: 1,
            requestId,
            status: 'queued',
            backgroundProcessing: true,
        })).toMatchObject({ status: 'queued', requestId });

        expect(testEntitlementResponseV1Schema.safeParse({
            schemaVersion: 1,
            preflightId: requestId,
            status: 'admission_pending',
            backgroundProcessing: false,
            retryAfterMs: 1_000,
        }).success).toBe(false);
    });

    it('keeps every plan visible and identifies the required plan', () => {
        const result = preflightStatusV1Schema.parse({
            schemaVersion: 1,
            preflightId: requestId,
            expiresAt,
            status: 'ready',
            exclusionDecision: 'exclude',
            target: {
                username: 'Target.Name',
                fullName: null,
                bio: null,
                profileImage: '/api/image-proxy?token=signed',
                followersCount: 650,
                followingCount: 500,
                isPrivate: false,
            },
            accessMode: 'test_entitlement',
            capacityRequiredPlan: 'standard',
            requiredPlan: 'standard',
            pricingVersion: 'deferred',
            plans: [
                {
                    planId: 'basic',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 400, following: 400 },
                    detailedMutualLimit: 300,
                    selectionState: 'unavailable',
                    unavailableReason: 'below_required_plan',
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
                {
                    planId: 'standard',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 800, following: 800 },
                    detailedMutualLimit: 600,
                    selectionState: 'required',
                    unavailableReason: null,
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
                {
                    planId: 'plus',
                    launchStatus: 'disabled',
                    relationshipCapacity: { followers: 1_200, following: 1_200 },
                    detailedMutualLimit: 900,
                    selectionState: 'unavailable',
                    unavailableReason: 'launch_gate',
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
            ],
        });

        expect(result.status).toBe('ready');
        if (result.status === 'ready') {
            expect(result.exclusionDecision).toBe('exclude');
            expect('excludedInstagramId' in result).toBe(false);
            expect(result.target.username).toBe('target.name');
            expect(result.plans).toHaveLength(3);
            expect(result.plans[2]).toMatchObject({
                launchStatus: 'disabled',
                selectionState: 'unavailable',
                unavailableReason: 'launch_gate',
            });
            const promoted = preflightStatusV1Schema.parse({
                ...result,
                requiredPlan: 'plus',
                plans: result.plans.map(plan => {
                    if (plan.planId === 'standard') {
                        return {
                            ...plan,
                            launchStatus: 'disabled',
                            selectionState: 'unavailable',
                            unavailableReason: 'launch_gate',
                        };
                    }
                    if (plan.planId === 'plus') {
                        return {
                            ...plan,
                            launchStatus: 'test_only',
                            selectionState: 'required',
                            unavailableReason: null,
                        };
                    }
                    return plan;
                }),
            });
            expect(promoted).toMatchObject({
                status: 'ready',
                capacityRequiredPlan: 'standard',
                requiredPlan: 'plus',
            });

            expect(preflightStatusV1Schema.safeParse({
                ...result,
                target: { ...result.target, isPrivate: true },
            }).success).toBe(false);
            expect(preflightStatusV1Schema.safeParse({
                ...result,
                requiredPlan: 'basic',
                plans: result.plans.map((plan, index) => ({
                    ...plan,
                    selectionState: index === 0 ? 'required' : 'available_upgrade',
                    unavailableReason: null,
                })),
            }).success).toBe(false);
            expect(preflightStatusV1Schema.safeParse({
                ...result,
                target: {
                    ...result.target,
                    profileImage: 'https://cdninstagram.com/raw.jpg',
                },
            }).success).toBe(false);
            expect(preflightStatusV1Schema.safeParse({
                ...result,
                plans: result.plans.map(plan => plan.planId === 'standard'
                    ? { ...plan, launchStatus: 'production' }
                    : plan),
            }).success).toBe(true);
            expect(preflightStatusV1Schema.safeParse({
                ...result,
                plans: result.plans.map(plan => plan.planId === 'plus'
                    ? { ...plan, unavailableReason: null }
                    : plan),
            }).success).toBe(false);
        }
    });

    describe('three-plan and four-plan snapshots', () => {
        const capacity = {
            basic: { followers: 400, following: 400 },
            standard: { followers: 800, following: 800 },
            plus: { followers: 1_200, following: 1_200 },
            pro: { followers: 1_500, following: 1_500 },
        } as const;
        const limits = { basic: 300, standard: 600, plus: 900, pro: 1_200 } as const;
        const deferredPrice = { status: 'deferred', currency: 'KRW', amountKrw: null } as const;

        function readyStatus(
            planIds: readonly ('basic' | 'standard' | 'plus' | 'pro')[],
            followersCount = 650
        ) {
            return {
                schemaVersion: 1,
                preflightId: requestId,
                expiresAt,
                status: 'ready',
                exclusionDecision: 'exclude',
                target: {
                    username: 'target.name',
                    fullName: null,
                    bio: null,
                    profileImage: '/api/image-proxy?token=signed',
                    followersCount,
                    followingCount: 500,
                    isPrivate: false,
                },
                accessMode: 'test_entitlement',
                capacityRequiredPlan: 'standard',
                requiredPlan: 'standard',
                pricingVersion: 'deferred',
                plans: planIds.map(planId => ({
                    planId,
                    launchStatus: 'test_only',
                    relationshipCapacity: capacity[planId],
                    detailedMutualLimit: limits[planId],
                    selectionState: planId === 'basic'
                        ? 'unavailable'
                        : planId === 'standard' ? 'required' : 'available_upgrade',
                    unavailableReason: planId === 'basic' ? 'below_required_plan' : null,
                    pricingVersion: 'deferred',
                    price: deferredPrice,
                })),
            };
        }

        it('accepts a ready status with three or four plans in canonical order', () => {
            const three = preflightStatusV1Schema.parse(readyStatus(['basic', 'standard', 'plus']));
            const four = preflightStatusV1Schema.parse(
                readyStatus(['basic', 'standard', 'plus', 'pro'])
            );
            expect(three.status === 'ready' && three.plans.map(plan => plan.planId))
                .toEqual(['basic', 'standard', 'plus']);
            expect(four.status === 'ready' && four.plans.map(plan => plan.planId))
                .toEqual(['basic', 'standard', 'plus', 'pro']);
        });

        it('rejects plan sequences that are neither the legacy nor the full catalog', () => {
            for (const planIds of [
                ['basic', 'standard', 'pro'],
                ['basic', 'standard'],
                ['basic', 'plus', 'standard', 'pro'],
                ['basic', 'standard', 'plus', 'pro', 'pro'],
            ] as const) {
                expect(preflightStatusV1Schema.safeParse(readyStatus(planIds)).success)
                    .toBe(false);
            }
        });

        it('requires a four-plan ready status to name a plan that exists in it', () => {
            const status = readyStatus(['basic', 'standard', 'plus']);
            expect(preflightStatusV1Schema.safeParse({
                ...status,
                capacityRequiredPlan: 'pro',
                requiredPlan: 'pro',
            }).success).toBe(false);
        });

        it('keeps a fresh admission snapshot to the same two plan shapes', () => {
            const fresh = (planIds: readonly ('basic' | 'standard' | 'plus' | 'pro')[]) => ({
                error: '최신 계정 정보로 분석 가능 여부를 확인할 수 없습니다.',
                code: 'ANALYSIS_V2_PLAN_NOT_ALLOWED',
                latestPlan: {
                    followersCount: 620,
                    followingCount: 710,
                    capacityRequiredPlanId: 'standard',
                    requiredPlanId: 'standard',
                    selectedPlanId: 'basic',
                    pricingVersion: 'deferred',
                    refreshedAt: '2026-07-14T12:00:00.000Z',
                    plans: readyStatus(planIds).plans,
                },
            });
            expect(freshAdmissionErrorResponseV1Schema.safeParse(
                fresh(['basic', 'standard', 'plus'])
            ).success).toBe(true);
            expect(freshAdmissionErrorResponseV1Schema.safeParse(
                fresh(['basic', 'standard', 'plus', 'pro'])
            ).success).toBe(true);
            expect(freshAdmissionErrorResponseV1Schema.safeParse(
                fresh(['basic', 'standard', 'pro'])
            ).success).toBe(false);
            const missingPro = fresh(['basic', 'standard', 'plus']);
            expect(freshAdmissionErrorResponseV1Schema.safeParse({
                ...missingPro,
                latestPlan: {
                    ...missingPro.latestPlan,
                    capacityRequiredPlanId: 'pro',
                    requiredPlanId: 'pro',
                },
            }).success).toBe(false);
        });

        it('parses a plan-keyed record only with the legacy keys or all four', () => {
            const schema = planKeyedRecordSchema(z.number());
            expect(schema.safeParse({ basic: 1, standard: 2, plus: 3 }).success).toBe(true);
            expect(schema.safeParse({ basic: 1, standard: 2, plus: 3, pro: 4 }).success).toBe(true);
            for (const value of [
                { basic: 1, standard: 2 },
                { basic: 1, standard: 2, pro: 4 },
                { basic: 1, standard: 2, plus: 3, other: 5 },
                { basic: 1, standard: 2, plus: 3, pro: 'x' },
                {},
            ]) {
                expect(schema.safeParse(value).success).toBe(false);
            }
        });
    });

    it('rejects hidden raw evidence fields from progress snapshots', () => {
        const track = {
            state: 'running',
            stageCode: 'PROFILE_TRIAGE',
            done: 1,
            total: 10,
            progressBp: 1_000,
        };
        const pendingTrack = {
            state: 'pending',
            stageCode: 'WAITING',
            done: 0,
            total: 10,
            progressBp: 0,
        };
        const snapshot = {
            schemaVersion: 1,
            requestId,
            revision: 2,
            status: 'processing',
            progressBp: 2_000,
            backgroundProcessing: true,
            tracks: {
                relationshipAi: track,
                interactions: pendingTrack,
                finalization: pendingTrack,
            },
            activeProfile: { maskedUsername: 'a***e', imageUrl: null },
            etaRange: { lowSeconds: 30, highSeconds: 90 },
            lastEventSeq: 4,
            comments: ['raw comment'],
        };

        expect(progressSnapshotV1Schema.safeParse(snapshot).success).toBe(false);
        delete (snapshot as { comments?: string[] }).comments;
        expect(progressSnapshotV1Schema.safeParse(snapshot).success).toBe(true);
        const activeProfileWithMedia = {
            ...snapshot,
            activeProfile: {
                maskedUsername: 'a***e',
                imageUrl: '/api/image-proxy?token=profile',
                feedImageUrls: [
                    '/api/image-proxy?token=feed-1',
                    '/api/image-proxy?token=feed-2',
                ],
            },
        };
        expect(progressSnapshotV1Schema.safeParse(activeProfileWithMedia).success).toBe(true);
        const activeProfileWithCandidateKey = {
            ...activeProfileWithMedia,
            activeProfile: {
                ...activeProfileWithMedia.activeProfile,
                candidateKey: 'b'.repeat(64),
            },
        };
        expect(progressSnapshotV1Schema.safeParse(activeProfileWithCandidateKey).success)
            .toBe(true);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithCandidateKey,
            activeProfile: {
                ...activeProfileWithCandidateKey.activeProfile,
                currentOrdinal: 4,
                totalCount: 10,
                callPhase: 'analyzing',
            },
            candidateMedia: [{
                maskedUsername: 'a***e',
                imageUrl: '/api/image-proxy?token=history-profile',
                feedImageUrls: ['/api/image-proxy?token=history-feed'],
                candidateKey: 'c'.repeat(64),
            }],
        }).success).toBe(true);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithCandidateKey,
            activeProfile: {
                ...activeProfileWithCandidateKey.activeProfile,
                currentOrdinal: 11,
                totalCount: 10,
                callPhase: 'fetching',
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithCandidateKey,
            candidateMedia: [{
                maskedUsername: 'candidate.name',
                imageUrl: 'https://raw.example/profile.jpg',
                feedImageUrls: [],
            }],
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithCandidateKey,
            activeProfile: {
                ...activeProfileWithCandidateKey.activeProfile,
                candidateKey: 'B'.repeat(64),
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithCandidateKey,
            activeProfile: {
                ...activeProfileWithCandidateKey.activeProfile,
                candidateKey: 'b'.repeat(63),
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithMedia,
            activeProfile: {
                ...activeProfileWithMedia.activeProfile,
                feedImageUrls: ['https://raw.example/feed.jpg'],
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithMedia,
            activeProfile: {
                ...activeProfileWithMedia.activeProfile,
                feedImageUrls: Array.from({ length: 4 }, (_, index) => (
                    `/api/image-proxy?token=feed-${index}`
                )),
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithMedia,
            activeProfile: {
                ...activeProfileWithMedia.activeProfile,
                feedImageUrls: [
                    '/api/image-proxy?token=duplicate',
                    '/api/image-proxy?token=duplicate',
                ],
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...activeProfileWithMedia,
            activeProfile: {
                ...activeProfileWithMedia.activeProfile,
                rawUrl: 'https://raw.example/profile.jpg',
            },
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...snapshot,
            backgroundProcessing: false,
        }).success).toBe(false);
        expect(progressSnapshotV1Schema.safeParse({
            ...snapshot,
            tracks: {
                ...snapshot.tracks,
                interactions: { ...pendingTrack, done: 1 },
            },
        }).success).toBe(false);
    });

    it('allows two-line narratives only on high-risk rows', () => {
        const base = {
            schemaVersion: 1,
            requestId,
            summary: {
                targetInstagramId: 'target',
                targetProfileImage: null,
                planId: 'basic',
                followers: {
                    declared: 100,
                    collected: 100,
                    coverageRatio: 1,
                    meetsCoverageGate: true,
                    exactCountMatch: true,
                },
                following: {
                    declared: 100,
                    collected: 99,
                    coverageRatio: 0.99,
                    meetsCoverageGate: true,
                    exactCountMatch: false,
                },
                detectedMutuals: 50,
                publicMutuals: 40,
                privateMutuals: 10,
                screenedMutuals: 40,
                genderStats: { male: 20, female: 10, unknown: 10 },
                successfullyScreenedMutuals: 38,
                fetchUnavailableMutuals: 1,
                mediaUnavailableMutuals: 1,
                notScreenedMutuals: 0,
                exclusionApplied: true,
                scorePolicyVersion: 'risk-policy-v2.2',
            },
            privateAccounts: [],
            femaleNextCursor: null,
            privateNextCursor: null,
        };
        const row = {
            instagramId: 'candidate',
            fullName: null,
            profileImage: null,
            bio: null,
            displayScore: 7.2,
            riskBand: 'high_risk',
            featuredRank: 1,
            recentMutualRank: 2,
            analysisDepth: 'narrative',
            oneLineOverview: '사진과 여행 기록이 많은 공개 계정.',
            highRiskNarrative: [
                '공개 프로필과 피드는 굳이 눈에 띄는 스타일입니다.',
                '댓글 내용은 제법 친절하지만 수집 표본 밖 누락 가능성은 남습니다.',
            ],
        };

        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [row],
        }).success).toBe(true);
        const internalAggregateInput = analysisResultPageV1Schema.safeParse({
            ...base,
            summary: {
                ...base.summary,
                successfullyScreenedMutuals: 39,
            },
            femaleAccounts: [row],
        });
        expect(internalAggregateInput.success).toBe(true);
        if (internalAggregateInput.success) {
            expect(internalAggregateInput.data.summary)
                .not.toHaveProperty('successfullyScreenedMutuals');
        }
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [{ ...row, riskBand: 'normal' }],
        }).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [{ ...row, highRiskNarrative: null }],
        }).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [{
                ...row,
                oneLineOverview: '좋아요 17회가 확인된 계정.',
            }],
        }).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [{
                ...row,
                oneLineOverview: '좋아요 두 번이 확인된 계정.',
            }],
        }).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [{
                ...row,
                highRiskNarrative: [
                    '사진 중심 공개 계정이라 굳이 눈에 띕니다.',
                    '댓글 흔적은 있지만 둘은 바람을 피우고 있다.',
                ],
            }],
        }).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [{ ...row, displayScore: 3.4 }],
        }).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [row],
            femaleNextCursor: 'raw-comment-or-evidence',
        }).success).toBe(false);

        const validCursor = encodeResultCursor({
            version: 1,
            list: 'public',
            direction: 'desc',
            sortKeyType: 'number',
            sortKey: 7.2,
            candidateId: 'candidate',
        });
        expect(analysisResultPageV1Schema.safeParse({
            ...base,
            femaleAccounts: [row],
            femaleNextCursor: validCursor,
        }).success).toBe(true);
    });

    it('rejects final results below coverage or above the selected detailed scope', () => {
        const summary = {
            targetInstagramId: 'target',
            targetProfileImage: null,
            planId: 'basic',
            followers: {
                declared: 400,
                collected: 400,
                coverageRatio: 1,
                meetsCoverageGate: true,
                exactCountMatch: true,
            },
            following: {
                declared: 400,
                collected: 400,
                coverageRatio: 1,
                meetsCoverageGate: true,
                exactCountMatch: true,
            },
            detectedMutuals: 400,
            publicMutuals: 390,
            privateMutuals: 10,
            screenedMutuals: 350,
            genderStats: { male: 150, female: 100, unknown: 100 },
            successfullyScreenedMutuals: 350,
            fetchUnavailableMutuals: 0,
            mediaUnavailableMutuals: 0,
            notScreenedMutuals: 40,
            exclusionApplied: true,
            scorePolicyVersion: 'risk-policy-v2.2',
        };
        const page = {
            schemaVersion: 1,
            requestId,
            summary,
            femaleAccounts: [],
            privateAccounts: [],
            femaleNextCursor: null,
            privateNextCursor: null,
        };

        expect(analysisResultPageV1Schema.safeParse(page).success).toBe(false);
        expect(analysisResultPageV1Schema.safeParse({
            ...page,
            summary: {
                ...summary,
                screenedMutuals: 300,
                successfullyScreenedMutuals: 300,
                notScreenedMutuals: 90,
                following: {
                    declared: 400,
                    collected: 395,
                    coverageRatio: 395 / 400,
                    meetsCoverageGate: false,
                    exactCountMatch: false,
                },
            },
        }).success).toBe(false);
    });

    it('rejects duplicated or inconsistent plan cards', () => {
        const parsed = preflightStatusV1Schema.safeParse({
            schemaVersion: 1,
            preflightId: requestId,
            expiresAt,
            status: 'ready',
            exclusionDecision: 'pending',
            target: {
                username: 'target',
                fullName: null,
                bio: null,
                profileImage: null,
                followersCount: 650,
                followingCount: 500,
                isPrivate: false,
            },
            accessMode: 'test_entitlement',
            capacityRequiredPlan: 'standard',
            requiredPlan: 'standard',
            pricingVersion: 'deferred',
            plans: [
                {
                    planId: 'basic',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 400, following: 400 },
                    detailedMutualLimit: 300,
                    selectionState: 'unavailable',
                    unavailableReason: 'below_required_plan',
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
                {
                    planId: 'basic',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 800, following: 800 },
                    detailedMutualLimit: 600,
                    selectionState: 'required',
                    unavailableReason: null,
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
                {
                    planId: 'plus',
                    launchStatus: 'test_only',
                    relationshipCapacity: { followers: 1_200, following: 1_200 },
                    detailedMutualLimit: 900,
                    selectionState: 'available_upgrade',
                    unavailableReason: null,
                    pricingVersion: 'deferred',
                    price: { status: 'deferred', currency: 'KRW', amountKrw: null },
                },
            ],
        });

        expect(parsed.success).toBe(false);
    });
});
