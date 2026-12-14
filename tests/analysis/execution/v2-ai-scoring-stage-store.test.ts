import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
    calculateV2FinalScores,
    calculateV2PreliminaryScores,
} from '../../../lib/services/analysis/v2-candidate-scoring';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));

import {
    ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES,
    AnalysisV2AiScoringStageConflictError,
    AnalysisV2AiScoringStageFenceError,
    createSupabaseAnalysisV2AiScoringStageStore,
    type AnalysisV2AiScoringStageSupabaseClient,
} from '../../../lib/services/analysis/v2-ai-scoring-stage-store';
import { analysisV2CandidateId } from '../../../lib/services/analysis/v2-candidate-identity';
import { analysisV2CandidateBundleId, type AnalysisV2ProfileAiOutcome } from '../../../lib/services/analysis/v2-ai-scoring-executors';
import { analysisV2MediaBundleArtifactKey } from '../../../lib/services/analysis/v2-media-artifact-store';
import { analysisV2CanonicalAiResultHash } from '../../../lib/services/analysis/v2-ai-stage-runtime';
import { normalizeAnalysisV2MediaSelections } from '../../../lib/services/analysis/v2-media-normalization';
import { AnalysisImagePreparationError } from '../../../lib/services/ai/image-preprocessing';
import { selectAnalysisMedia } from '../../../lib/domain/analysis/media-policy';

// gitleaks:allow -- UUID fixture
const requestId = '7df77338-2672-4ef2-93fe-13a0683ec9b4';
// gitleaks:allow -- UUID fixture
const claimToken = '51b42f42-204d-4dfb-86f8-9658d21c78f1';
const inputHash = 'a'.repeat(64);

function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function claim(jobKey = 'coordinator:candidate-screening') {
    return { requestId, jobKey, claimToken, jobInputHash: inputHash };
}

function clientWith(...responses: Array<{
    data: unknown;
    error: null | { code?: string; message?: string };
}>) {
    const rpc = vi.fn(async () => responses.shift() ?? { data: null, error: null });
    return {
        rpc,
        client: { rpc } as AnalysisV2AiScoringStageSupabaseClient,
    };
}

function preliminary() {
    return calculateV2PreliminaryScores({
        candidates: [{
            candidateId: 'candidate:one',
            username: 'woman.one',
            appearanceGrade: 4,
            exposureScore: 2,
            accountContext: 'personal',
            hasWeakPartnerEvidence: false,
            hasStrongPartnerEvidence: false,
            uniqueTargetPostsLikedByCandidate: 1,
            boundedCandidateCommentsOnTarget: 2,
            hasCandidateToTargetTagOrCaptionMention: false,
            hasTargetToCandidateTagOrCaptionMention: false,
        }],
        orderedMutualUsernames: ['woman.one'],
        excludedUsername: null,
    });
}

function legacyPreliminary() {
    const [candidate] = preliminary();
    if (!candidate) throw new Error('fixture missing candidate');
    const {
        hasCandidateToTargetTagOrCaptionMention: candidateToTargetMention,
        hasTargetToCandidateTagOrCaptionMention: targetToCandidateMention,
        ...legacy
    } = candidate;
    return {
        ...legacy,
        hasTagOrCaptionMention: candidateToTargetMention || targetToCandidateMention,
    };
}

function legacyFinal() {
    const candidate = legacyPreliminary();
    return {
        ...candidate,
        reverseLikeStatus: 'not_collected' as const,
        risk: {
            policyVersion: 'risk-policy-v2.3' as const,
            components: {
                candidateToTargetLikes: 0,
                candidateToTargetComments: 0,
                targetToCandidateLike: 0,
                tagOrCaptionMention: 0,
                recentMutual: 0,
                appearanceExposure: 0,
            },
            softContextBeforeBusinessAdjustment: { recentMutual: 0, appearanceExposure: 0 },
            softContextMultiplier: 1 as const,
            weakPartnerAdjustment: 0 as const,
            preScore: candidate.preScore,
            rawScore: candidate.preScore,
            possibleUpperBound: candidate.preScore,
            publicScore: 1,
            displayScore: 1,
            possibleUpperPublicScore: 1,
            possibleUpperDisplayScore: 1,
            riskBand: 'normal' as const,
            partnerCapApplied: false,
        },
        displayScore: 1,
        riskBand: 'normal' as const,
        relativeTierApplied: false,
        featuredRank: null,
        relativeWatchRank: null,
    };
}

function v28ProfileOutcome(): AnalysisV2ProfileAiOutcome {
    const selectionId = 'profile:screening-fixture';
    return {
        candidateId: `candidate:${'1'.repeat(40)}`,
        instagramId: 'screening.fixture',
        status: 'verified_female',
        unavailableReason: null,
        profile: {
            username: 'screening.fixture',
            fullName: 'Screening Fixture Band',
            bio: 'Official band · new single out now',
            profilePicUrl: 'https://cdn.example/screening.jpg',
            followersCount: 10,
            followingCount: 10,
            postsCount: 0,
            isPrivate: false,
            isVerified: false,
            latestPosts: [],
        },
        triage: {
            assessment: {
                inferredGender: 'female',
                confidence: 'high',
                ownerConsistency: 'same_person',
                evidenceSelectionIds: [selectionId],
            },
            routingDecision: 'route_to_feature_analysis',
            routingReason: 'conserve_female_recall',
            analyzedSelectionIds: [selectionId],
        },
        feature: {
            features: {
                gender: 'female',
                genderConfidence: 'high',
                ownerConsistency: 'same_person',
                appearanceGrade: 1,
                exposureScore: 0,
                businessClassification: 'business',
                businessConfidence: 'high',
                accountContext: 'official_group_or_brand',
                marriageEvidence: 'none',
                partnerEvidence: 'none',
                partnerExclusionContext: 'none',
                evidenceSelectionIds: {
                    gender: [selectionId],
                    appearance: [],
                    exposure: [],
                    business: [selectionId],
                    accountContext: [selectionId],
                    marriagePartner: [],
                },
                oneLineOverview:
                    '공식 밴드와 신곡 발매 문구가 함께 보여 개인 계정보다 조직 활동을 먼저 볼 만합니다.',
            },
            finalGenderDecision: 'verified_female',
            analyzedSelectionIds: [selectionId],
        },
        normalizedSelectionIds: [selectionId],
        captions: [],
        mediaCoverage: { selectedCount: 1, normalizedCount: 1, failures: [] },
        genderOperationKey: `gender-triage:${digest('gender')}`,
        genderResultHash: digest('gender-result'),
        featureOperationKey: `feature-analysis:${digest('feature')}`,
        featureResultHash: digest('feature-result'),
        baselineClassification: 'verified_female',
        classificationSource: 'feature',
        genderResolutionStatus: 'not_eligible',
        genderResolutionOperationKey: null,
        genderResolutionResultHash: null,
        mediaBundlePersisted: true,
        aiStagePolicyVersion: 'ai-stage-policy-v2.8',
        inputQualityPolicy: 'input-quality-v2.8',
        mediaSelectionProvenance: {
            triageSelectedCount: 1,
            featureSelectedCount: 1,
            selectedKinds: {
                profile: 1,
                postRepresentative: 0,
                carouselContext: 0,
            },
        },
        accountContextOverride: 'official_group_or_brand',
        officialScreeningStatus: 'corroborated_official',
        officialExclusionReason: 'model_group_context_plus_profile_signals',
    };
}

function v29PreFeatureSkipOutcome(): AnalysisV2ProfileAiOutcome {
    const outcome = v28ProfileOutcome();
    return {
        ...outcome,
        status: 'unresolved',
        feature: null,
        featureOperationKey: null,
        featureResultHash: null,
        baselineClassification: 'unresolved',
        classificationSource: 'unknown',
        mediaBundlePersisted: false,
        aiStagePolicyVersion: 'ai-stage-policy-v2.9',
        v29FeatureAdmission: 'unsupported_unknown',
        inputQualityPolicy: undefined,
        mediaSelectionProvenance: undefined,
        accountContextOverride: undefined,
        officialScreeningStatus: undefined,
        officialExclusionReason: undefined,
    };
}

function v29FeatureCompletedResolverOutcome(): AnalysisV2ProfileAiOutcome {
    const outcome = v28ProfileOutcome();
    return {
        ...outcome,
        aiStagePolicyVersion: 'ai-stage-policy-v2.9',
        // This is the resolver-eligible ambiguity that PR #191 completes
        // through feature analysis. It is not a pre-feature skip.
        v29FeatureAdmission: 'unsupported_unknown',
    };
}

describe('analysis V2 AI/scoring stage store', () => {
    const v28FieldNames = [
        'aiStagePolicyVersion',
        'inputQualityPolicy',
        'mediaSelectionProvenance',
        'accountContextOverride',
        'officialScreeningStatus',
        'officialExclusionReason',
    ] as const satisfies readonly (keyof AnalysisV2ProfileAiOutcome)[];

    async function expectIncompleteV28Rejected(outcome: AnalysisV2ProfileAiOutcome) {
        const store = createSupabaseAnalysisV2AiScoringStageStore(clientWith().client);
        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            outcomes: [outcome],
        })).rejects.toThrow('v2.8 input-quality');
    }

    it.each(v28FieldNames)(
        'rejects a v2.8 profile checkpoint missing only %s',
        async missingField => {
            const outcome = v28ProfileOutcome();
            delete outcome[missingField];
            await expectIncompleteV28Rejected(outcome);
        },
    );

    it.each(v28FieldNames)(
        'rejects a profile checkpoint containing only v2.8 field %s',
        async presentField => {
            const complete = v28ProfileOutcome();
            const value = complete[presentField];
            for (const field of v28FieldNames) delete complete[field];
            Object.assign(complete, { [presentField]: value });
            await expectIncompleteV28Rejected(complete);
        },
    );

    it('rejects the three screening fields without the marker and media provenance', async () => {
        const outcome = v28ProfileOutcome();
        delete outcome.inputQualityPolicy;
        delete outcome.mediaSelectionProvenance;
        await expectIncompleteV28Rejected(outcome);
    });

    it('rejects forged coherent provenance when persisted source evidence disagrees', async () => {
        const outcome = v28ProfileOutcome();
        outcome.profile = {
            ...outcome.profile!,
            fullName: 'Personal photo diary',
            bio: 'coffee and weekend walks',
        };
        const store = createSupabaseAnalysisV2AiScoringStageStore(clientWith().client);
        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            outcomes: [outcome],
        })).rejects.toThrow(
            'v2.8 input-quality provenance does not match persisted source evidence'
        );
    });

    it('binds a valid v2.8 outcome to the exact persisted batch policy', async () => {
        const outcome = v28ProfileOutcome();
        const payload = {
            aiStagePolicyVersion: 'ai-stage-policy-v2.8' as const,
            outcomes: [outcome],
        };
        const fake = clientWith({
            data: {
                stageKind: 'profile_ai_batch',
                batch: 0,
                revision: 1,
                resultHash: digest('profile-v28'),
                itemCount: 1,
                payload,
            },
            error: null,
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            aiStagePolicyVersion: 'ai-stage-policy-v2.8',
            outcomes: [outcome],
        })).resolves.toMatchObject({ itemCount: 1 });
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({
                p_payload: payload,
            }),
        );
    });

    it('keeps image failure phase in diagnostics while saving a valid partial profile batch', async () => {
        const outcome = v28ProfileOutcome();
        const diagnostic = vi.fn();
        const posts = Array.from({ length: 4 }, (_, index) => ({
            id: `post-${index}`, shortCode: `post_${index}`, caption: '', type: 'image' as const,
            imageUrl: `https://cdn.example/post-${index}.jpg`, likesCount: 0, commentsCount: 0,
            timestamp: new Date(Date.UTC(2026, 6, 10 - index)).toISOString(), taggedUsers: [], mentionedUsers: [],
        }));
        const profile = { ...outcome.profile!, postsCount: posts.length, latestPosts: posts };
        outcome.profile = profile;
        const selected = selectAnalysisMedia({
            profile: { id: profile.username, imageUrl: profile.profilePicUrl }, posts,
        }, { carouselDiversity: true });
        const failedSelectionId = selected.feature.media.at(-1)!.selectionId;
        const normalized = await normalizeAnalysisV2MediaSelections(selected.feature.media, async item => {
            if (item.selectionId === failedSelectionId) {
                throw new AnalysisImagePreparationError('source_rejected', 'permanent', 'direct_download');
            }
            return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        }, 'ai-stage-policy-v2.8', diagnostic);
        const failure = { selectionId: failedSelectionId, reason: 'source_rejected', disposition: 'permanent' };
        expect(diagnostic).toHaveBeenCalledExactlyOnceWith([{ ...failure, phase: 'direct_download' }]);
        expect(normalized.coverage).toEqual({ selectedCount: 5, normalizedCount: 4, failures: [failure] });
        outcome.normalizedSelectionIds = normalized.media.map(item => item.selectionId);
        outcome.mediaCoverage = normalized.coverage;
        outcome.mediaSelectionProvenance = {
            triageSelectedCount: selected.triage.media.length,
            featureSelectedCount: selected.feature.media.length,
            selectedKinds: { profile: 1, postRepresentative: 4, carouselContext: 0 },
        };
        const payload = { aiStagePolicyVersion: 'ai-stage-policy-v2.8' as const, outcomes: [outcome] };
        const fake = clientWith({ data: {
            stageKind: 'profile_ai_batch', batch: 0, revision: 1,
            resultHash: digest('profile-partial-media'), itemCount: 1, payload,
        }, error: null });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);
        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'), batch: 0, ...payload,
        })).resolves.toMatchObject({ itemCount: 1 });
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({ p_payload: payload }),
        );
    });

    describe('profile-text gender rule markers', () => {
        function displayNameOutcome(fullName = '신지아', bio = ''): AnalysisV2ProfileAiOutcome {
            const outcome = v28ProfileOutcome();
            const features = outcome.feature!.features;
            return {
                ...outcome,
                profile: { ...outcome.profile!, fullName, bio },
                triage: {
                    ...outcome.triage!,
                    assessment: { ...outcome.triage!.assessment, inferredGender: 'unknown', confidence: 'low' },
                },
                feature: {
                    ...outcome.feature!,
                    features: {
                        ...features, gender: 'unknown', genderConfidence: 'low', ownerConsistency: 'not_visible',
                        businessClassification: 'personal', accountContext: 'personal',
                    },
                    finalGenderDecision: 'unresolved',
                },
                classificationSource: 'display_name',
                accountContextOverride: 'personal',
                officialScreeningStatus: 'not_model_official',
                officialExclusionReason: null,
            };
        }

        async function checkpoint(outcome: AnalysisV2ProfileAiOutcome) {
            const payload = { aiStagePolicyVersion: 'ai-stage-policy-v2.8' as const, outcomes: [outcome] };
            const store = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
                data: {
                    stageKind: 'profile_ai_batch', batch: 0, revision: 1,
                    resultHash: digest('profile-text-rule'), itemCount: 1, payload,
                },
                error: null,
            }).client);
            return store.checkpointProfileAiBatch({
                ...claim('track:profile-ai:batch:0'),
                batch: 0,
                aiStagePolicyVersion: 'ai-stage-policy-v2.8',
                outcomes: [outcome],
            });
        }

        it('keeps a display-name woman whose stored name is a listed female given name', async () => {
            await expect(checkpoint(displayNameOutcome())).resolves.toMatchObject({ itemCount: 1 });
        });

        it.each([
            ['an unlisted name', displayNameOutcome('김민호')],
            ['a feature result that read a man', (() => {
                const outcome = displayNameOutcome();
                outcome.feature!.features.gender = 'male';
                return outcome;
            })()],
            ['a feature result that already settled her', (() => {
                const outcome = displayNameOutcome();
                outcome.feature!.finalGenderDecision = 'verified_female';
                return outcome;
            })()],
            ['an applied resolver result', {
                ...displayNameOutcome(),
                genderResolutionStatus: 'ready_applied' as const,
                genderResolutionOperationKey: `gender-resolution:${digest('resolver')}`,
                genderResolutionResultHash: digest('resolver-result'),
            }],
            ['a corroborated official account', {
                ...displayNameOutcome(), accountContextOverride: 'official_group_or_brand' as const,
            }],
            ['a screened pet subject that still stands', (() => {
                const outcome = displayNameOutcome();
                outcome.feature!.features.subjectKind = 'pet';
                outcome.feature!.features.evidenceSelectionIds = {
                    ...outcome.feature!.features.evidenceSelectionIds,
                    subjectKind: [outcome.feature!.analyzedSelectionIds[0]!],
                };
                return outcome;
            })()],
        ])('rejects a display-name source with %s', async (_label, outcome) => {
            await expect(checkpoint(outcome)).rejects.toThrow('Display-name source');
        });

        function petOverride(bio: string, subjectKind: 'pet' | 'uncertain' = 'pet'): AnalysisV2ProfileAiOutcome {
            const outcome = displayNameOutcome('최서진', bio);
            const features = outcome.feature!.features;
            features.subjectKind = subjectKind;
            features.evidenceSelectionIds = {
                ...features.evidenceSelectionIds, subjectKind: [outcome.feature!.analyzedSelectionIds[0]!],
            };
            return { ...outcome, nonpersonalSubjectOverride: 'pet_without_profile_text' };
        }

        it('keeps a dropped pet subject only when the stored username, name and bio show no pet', async () => {
            await expect(checkpoint(petOverride(''))).resolves.toMatchObject({ itemCount: 1 });
            await expect(checkpoint(petOverride('강아지 산책 일기'))).rejects.toThrow('Only a pet subject');
            await expect(checkpoint(petOverride('', 'uncertain'))).rejects.toThrow('Only a pet subject');
            const dogUsername = petOverride('');
            dogUsername.profile = { ...dogUsername.profile!, username: 'coco_dog' };
            await expect(checkpoint(dogUsername)).rejects.toThrow('Only a pet subject');
            // A dropped pet subject settles as a woman only in the surname form.
            const bareName = petOverride('');
            bareName.profile = { ...bareName.profile!, fullName: '서진' };
            await expect(checkpoint(bareName)).rejects.toThrow('Display-name source');
        });
    });

    it('rejects v2.8 outcome provenance under a legacy or missing batch policy', async () => {
        const store = createSupabaseAnalysisV2AiScoringStageStore(clientWith().client);
        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            outcomes: [v28ProfileOutcome()],
        })).rejects.toThrow('v2.8 outcome requires a v2.8 batch policy');
    });

    it('logs only allowlisted field paths when a rich profile checkpoint is rejected', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fake = clientWith();
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);
        try {
            await expect(store.checkpointProfileAiBatch({
                ...claim('track:profile-ai:batch:0'),
                batch: 0,
                outcomes: [{
                    ...v28ProfileOutcome(),
                    instagramId: 'DO-NOT-LOG-THIS-VALUE',
                }],
            })).rejects.toThrow();
            expect(fake.rpc).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledOnce();
            const line = warn.mock.calls[0]![0];
            expect(JSON.parse(line)).toMatchObject({
                event: 'analysis_v2.profile_checkpoint_validation_rejected',
                phase: 'outcomes',
                issues: [{ path: ['#', '?'] }],
            });
            expect(line).not.toContain('DO-NOT-LOG-THIS-VALUE');
        } finally {
            warn.mockRestore();
        }
    });

    it('logs malformed rich checkpoint receipts while preserving the persistence error', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fake = clientWith({ data: { itemCount: 'DO-NOT-LOG-THIS-VALUE' }, error: null });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);
        try {
            await expect(store.checkpointProfileAiBatch({
                ...claim('track:profile-ai:batch:0'), batch: 0, aiStagePolicyVersion: 'ai-stage-policy-v2.8',
                outcomes: [v28ProfileOutcome()],
            })).rejects.toThrow('ANALYSIS_V2_AI_SCORING_STAGE_PERSISTENCE_ERROR: invalid response.');
            expect(warn).toHaveBeenCalledOnce();
            const line = warn.mock.calls[0]![0];
            expect(JSON.parse(line)).toMatchObject({ phase: 'receipt', issue_count: expect.any(Number) });
            expect(line).not.toContain('DO-NOT-LOG-THIS-VALUE');
        } finally {
            warn.mockRestore();
        }
    });

    it('can resume an exact legacy profile checkpoint after a source revision was added', async () => {
        const legacy = v28ProfileOutcome();
        const sourceMediaArchive = {
            triageSha256: digest('archived triage'),
            featureRemainderSha256: null,
        };
        const payload = { aiStagePolicyVersion: 'ai-stage-policy-v2.8', outcomes: [legacy] };
        const fake = clientWith({
            data: {
                stageKind: 'profile_ai_batch',
                batch: 0,
                revision: 1,
                resultHash: digest('legacy-profile-without-source-ref'),
                itemCount: 1,
                payload,
            },
            error: null,
        });
        fake.rpc.mockResolvedValueOnce({
            data: null,
            error: { code: 'P0001', message: 'ANALYSIS_V2_AI_SCORING_STAGE_CONFLICT' },
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            aiStagePolicyVersion: 'ai-stage-policy-v2.8',
            outcomes: [{ ...legacy, sourceMediaArchive }],
        })).resolves.toMatchObject({ itemCount: 1, resultHash: digest('legacy-profile-without-source-ref') });
        expect(fake.rpc).toHaveBeenCalledTimes(2);
        expect(fake.rpc).toHaveBeenNthCalledWith(1,
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({
                p_payload: { ...payload, outcomes: [{ ...legacy, sourceMediaArchive }] },
            }),
        );
        expect(fake.rpc).toHaveBeenNthCalledWith(2,
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({ p_payload: payload }),
        );
    });

    it('persists a v2.9 source-bound pre-feature exclusion without a feature operation', async () => {
        const outcome = v29PreFeatureSkipOutcome();
        const payload = {
            aiStagePolicyVersion: 'ai-stage-policy-v2.9' as const,
            outcomes: [outcome],
        };
        const fake = clientWith({
            data: {
                stageKind: 'profile_ai_batch',
                batch: 0,
                revision: 1,
                resultHash: digest('profile-v29-skipped'),
                itemCount: 1,
                payload,
            },
            error: null,
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            aiStagePolicyVersion: 'ai-stage-policy-v2.9',
            outcomes: [outcome],
        })).resolves.toMatchObject({ itemCount: 1 });
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({ p_payload: payload }),
        );
    });

    it('accepts a v2.9 resolver outcome that completed feature analysis after an unsupported initial admission', async () => {
        const outcome = v29FeatureCompletedResolverOutcome();
        const payload = {
            aiStagePolicyVersion: 'ai-stage-policy-v2.9' as const,
            outcomes: [outcome],
        };
        const fake = clientWith({
            data: {
                stageKind: 'profile_ai_batch',
                batch: 0,
                revision: 1,
                resultHash: digest('profile-v29-resolver-feature'),
                itemCount: 1,
                payload,
            },
            error: null,
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            aiStagePolicyVersion: 'ai-stage-policy-v2.9',
            outcomes: [outcome],
        })).resolves.toMatchObject({ itemCount: 1 });
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({ p_payload: payload }),
        );
    });

    it('validates and checkpoints a fully typed screening payload behind the live claim', async () => {
        const candidates = preliminary();
        const shortlistHash = digest('shortlist');
        const resultHash = digest('screening');
        const fake = clientWith({
            data: {
                stageKind: 'screening',
                batch: null,
                revision: 1,
                resultHash,
                itemCount: 1,
                payload: { riskPolicyVersion: 'risk-policy-v2.4', shortlistHash, candidates },
            },
            error: null,
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        const stored = await store.checkpointScreening({
            ...claim(),
            shortlistHash,
            candidates,
            riskPolicyVersion: 'risk-policy-v2.4',
        });

        expect(stored).toEqual({
            revision: 1,
            resultHash,
            riskPolicyVersion: 'risk-policy-v2.4',
            shortlistHash,
            candidates,
        });
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({
                p_request_id: requestId,
                p_job_key: 'coordinator:candidate-screening',
                p_stage_kind: 'screening',
                p_batch: null,
                p_item_count: 1,
                p_payload: { riskPolicyVersion: 'risk-policy-v2.4', shortlistHash, candidates },
            })
        );
    });

    it('persists calibrated v2.4 fields and rejects v2.2 final-score replay', async () => {
        const candidates = calculateV2FinalScores({
            preliminary: calculateV2PreliminaryScores({
                candidates: preliminary().map(row => ({
                    candidateId: row.candidateId,
                    username: row.username,
                    appearanceGrade: row.appearanceGrade,
                    exposureScore: row.exposureScore,
                    accountContext: row.accountContext,
                    hasWeakPartnerEvidence: row.hasWeakPartnerEvidence,
                    hasStrongPartnerEvidence: row.hasStrongPartnerEvidence,
                    uniqueTargetPostsLikedByCandidate:
                        row.uniqueTargetPostsLikedByCandidate,
                    boundedCandidateCommentsOnTarget:
                        row.boundedCandidateCommentsOnTarget,
                    hasCandidateToTargetTagOrCaptionMention:
                        row.hasCandidateToTargetTagOrCaptionMention,
                    hasTargetToCandidateTagOrCaptionMention:
                        row.hasTargetToCandidateTagOrCaptionMention,
                })),
                orderedMutualUsernames: ['woman.one'],
                excludedUsername: null,
                riskPolicyVersion: 'risk-policy-v2.4',
            }),
            observedReverseLikeCandidateIds: new Set(),
            riskPolicyVersion: 'risk-policy-v2.4',
        });
        const narrativeBatchHash = digest('narrative-batch');
        const resultHash = digest('final-score');
        const payload = {
            riskPolicyVersion: 'risk-policy-v2.4' as const,
            candidates,
            narrativeCandidateIds: [],
            narrativeBatchHash,
        };
        const accepted = clientWith({
            data: {
                stageKind: 'final_score',
                batch: null,
                revision: 1,
                resultHash,
                itemCount: 1,
                payload,
            },
            error: null,
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(accepted.client);

        await expect(store.checkpointFinalScores({
            ...claim('track:final-score'),
            ...payload,
        })).resolves.toMatchObject({
            resultHash,
            candidates: [expect.objectContaining({
                displayScore: expect.any(Number),
                riskBand: expect.any(String),
                relativeTierApplied: false,
                risk: expect.objectContaining({ policyVersion: 'risk-policy-v2.4' }),
            })],
        });

        const legacyPayload = structuredClone(payload);
        Object.assign(legacyPayload.candidates[0]!.risk, {
            policyVersion: 'risk-policy-v2.2',
        });
        const rejected = clientWith({
            data: {
                stageKind: 'final_score',
                batch: null,
                revision: 1,
                resultHash,
                itemCount: 1,
                payload: legacyPayload,
            },
            error: null,
        });
        await expect(createSupabaseAnalysisV2AiScoringStageStore(rejected.client)
            .loadFinalScores(claim('track:final-score')))
            .rejects.toThrow('invalid payload');
    });

    it('keeps a screened nonpersonal subject only on an official-context final candidate', async () => {
        const base = preliminary()[0]!;
        const candidates = calculateV2FinalScores({
            preliminary: calculateV2PreliminaryScores({
                candidates: [{
                    candidateId: base.candidateId,
                    username: base.username,
                    appearanceGrade: base.appearanceGrade,
                    exposureScore: base.exposureScore,
                    accountContext: 'official_group_or_brand',
                    hasWeakPartnerEvidence: base.hasWeakPartnerEvidence,
                    hasStrongPartnerEvidence: base.hasStrongPartnerEvidence,
                    uniqueTargetPostsLikedByCandidate: base.uniqueTargetPostsLikedByCandidate,
                    boundedCandidateCommentsOnTarget: base.boundedCandidateCommentsOnTarget,
                    hasCandidateToTargetTagOrCaptionMention: base.hasCandidateToTargetTagOrCaptionMention,
                    hasTargetToCandidateTagOrCaptionMention: base.hasTargetToCandidateTagOrCaptionMention,
                    nonpersonalSubject: { kind: 'pet', modelAccountContext: 'personal' },
                }],
                orderedMutualUsernames: [base.username],
                excludedUsername: null,
                riskPolicyVersion: 'risk-policy-v2.6',
            }),
            observedReverseLikeCandidateIds: new Set(),
            riskPolicyVersion: 'risk-policy-v2.6',
        });
        expect(candidates[0]).toMatchObject({
            accountContext: 'official_group_or_brand',
            nonpersonalSubject: { kind: 'pet', modelAccountContext: 'personal' },
        });
        const payload = {
            riskPolicyVersion: 'risk-policy-v2.6' as const,
            candidates,
            narrativeCandidateIds: [],
            narrativeBatchHash: digest('narrative-batch'),
        };
        const load = (finalPayload: unknown) => createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: {
                stageKind: 'final_score', batch: null, revision: 1,
                resultHash: digest('final-score'), itemCount: 1, payload: finalPayload,
            },
            error: null,
        }).client).loadFinalScores(claim('track:final-score'));

        await expect(load(payload)).resolves.toMatchObject({
            candidates: [expect.objectContaining({
                nonpersonalSubject: { kind: 'pet', modelAccountContext: 'personal' },
            })],
        });
        const personal = structuredClone(payload);
        Object.assign(personal.candidates[0]!, { accountContext: 'personal' });
        await expect(load(personal)).rejects.toThrow('invalid payload');
        const forged = structuredClone(payload);
        Object.assign(forged.candidates[0]!, {
            nonpersonalSubject: { kind: 'pet', modelAccountContext: 'official_group_or_brand' },
        });
        await expect(load(forged)).rejects.toThrow('invalid payload');
    });

    it('rejects a hybrid v2.5 payload carrying v2.4 candidate results', async () => {
        const candidates = calculateV2FinalScores({
            preliminary: preliminary(),
            observedReverseLikeCandidateIds: new Set(),
            riskPolicyVersion: 'risk-policy-v2.4',
        });
        const payload = {
            riskPolicyVersion: 'risk-policy-v2.5',
            candidates,
            narrativeCandidateIds: [],
            narrativeBatchHash: digest('v25-hybrid'),
        };
        const fake = clientWith({
            data: {
                stageKind: 'final_score',
                batch: null,
                revision: 1,
                resultHash: digest('v25-hybrid-result'),
                itemCount: 1,
                payload,
            },
            error: null,
        });

        await expect(createSupabaseAnalysisV2AiScoringStageStore(fake.client)
            .loadFinalScores(claim('track:final-score')))
            .rejects.toThrow('invalid payload');
    });

    it('recovers an exact v2.3 screening checkpoint without converting its policy snapshot', async () => {
        const shortlistHash = digest('legacy-shortlist');
        const resultHash = digest('legacy-screening');
        const candidates = [legacyPreliminary()];
        const store = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: {
                stageKind: 'screening', batch: null, revision: 1, resultHash, itemCount: 1,
                payload: { shortlistHash, candidates },
            },
            error: null,
        }).client);

        await expect(store.loadScreening(claim('track:reverse-likes:collect'))).resolves.toEqual({
            revision: 1,
            resultHash,
            riskPolicyVersion: 'risk-policy-v2.3',
            shortlistHash,
            candidates,
        });
    });

    it('recovers an exact v2.3 final checkpoint and rejects hybrid policy payloads', async () => {
        const narrativeBatchHash = digest('legacy-narrative');
        const resultHash = digest('legacy-final');
        const candidates = [legacyFinal()];
        const legacyStore = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: {
                stageKind: 'final_score', batch: null, revision: 1, resultHash, itemCount: 1,
                payload: { candidates, narrativeCandidateIds: [], narrativeBatchHash },
            },
            error: null,
        }).client);
        await expect(legacyStore.loadFinalScores(claim('track:final-score'))).resolves.toEqual({
            revision: 1,
            resultHash,
            riskPolicyVersion: 'risk-policy-v2.3',
            candidates,
            narrativeCandidateIds: [],
            narrativeBatchHash,
        });

        const hybridStore = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: {
                stageKind: 'screening', batch: null, revision: 1,
                resultHash: digest('hybrid-screening'), itemCount: 1,
                payload: {
                    riskPolicyVersion: 'risk-policy-v2.4',
                    shortlistHash: digest('hybrid-shortlist'),
                    candidates: [legacyPreliminary()],
                },
            },
            error: null,
        }).client);
        await expect(hybridStore.loadScreening(claim('track:reverse-likes:collect')))
            .rejects.toThrow('invalid payload');
    });

    it('uses the applied review for the consumer without changing the saved feature evidence', async () => {
        const outcome = v28ProfileOutcome();
        const envelope = {
            stageKind: 'profile_ai_batch', batch: 0, revision: 1,
            resultHash: digest('saved-profile'), itemCount: 1,
            payload: { aiStagePolicyVersion: 'ai-stage-policy-v2.8', outcomes: [outcome] },
            paidGenderReview: {
                rosterSize: 88, minimumDetermined: 46,
                decisions: { [outcome.candidateId]: 'male' },
            },
        };
        const store = createSupabaseAnalysisV2AiScoringStageStore(
            clientWith({ data: [envelope], error: null }).client,
        );

        const [effective] = await store.loadProfileAiOutcomes(claim());
        expect(effective).toMatchObject({
            status: 'verified_non_female',
            feature: outcome.feature,
            featureResultHash: outcome.featureResultHash,
            paidGenderReviewThreshold: { rosterSize: 88, minimumDetermined: 46 },
        });
        expect(effective.paidGenderReviewDecision).toBe('male');
        expect(effective.officialScreeningStatus).toBe(outcome.officialScreeningStatus);
        expect(envelope.payload.outcomes[0].status).toBe('verified_female');
        expect(envelope.resultHash).toBe(digest('saved-profile'));
    });

    it('adopts exactly seven sealed 2047 outcomes from their three signed batches', async () => {
        const fixture = v28ProfileOutcome();
        const rows = Array.from({ length: 88 }, (_, index) => {
            const username = `fixture.${index}`;
            const candidateId = analysisV2CandidateId(username);
            const profile = { ...fixture.profile!, username };
            const selectionId = `profile:${username}`;
            const triage = { ...fixture.triage!, analyzedSelectionIds: [selectionId],
                assessment: { ...fixture.triage!.assessment, evidenceSelectionIds: [selectionId] } };
            const feature = { ...fixture.feature!, analyzedSelectionIds: [selectionId], features: {
                ...fixture.feature!.features, evidenceSelectionIds: {
                    gender: [selectionId], appearance: [], exposure: [], business: [selectionId], accountContext: [selectionId], marriagePartner: [],
                },
            } };
            const outcome = { candidateId, instagramId: username, profile, status: 'analysis_unavailable',
                unavailableReason: 'ai_response', feature: null, triage: null, normalizedSelectionIds: [], captions: [],
                mediaCoverage: { selectedCount: 0, normalizedCount: 0, failures: [] }, genderOperationKey: null,
                genderResultHash: null, featureOperationKey: null, featureResultHash: null, mediaBundlePersisted: false };
            const supplement = {
                scope: 'paid-basic-2047-feature-replay-v1', candidateId, feature, triage, triageOrigin: 'checkpoint',
                sourceOperationKey: `feature-analysis:${digest('source' + index)}`,
                operationKey: `feature-analysis:${digest('verified' + index)}`,
                resultHash: analysisV2CanonicalAiResultHash(feature.features),
                triageOperationKey: `gender-triage:${digest('triage' + index)}`, triageResultHash: analysisV2CanonicalAiResultHash(triage.assessment),
                bundleArtifactKey: analysisV2MediaBundleArtifactKey(analysisV2CandidateBundleId(candidateId)),
            };
            return { outcome, supplement };
        });
        const groups = [rows.slice(0, 30), rows.slice(30, 60), rows.slice(60)];
        const envelopes = groups.map((batch, index) => {
            const approved = batch.slice(0, [1, 5, 1][index]);
            return {
                stageKind: 'profile_ai_batch', batch: index, revision: 1, resultHash: digest(`unchanged${index}`), itemCount: batch.length,
                payload: { outcomes: batch.map(row => row.outcome) },
                paidGenderReview: { rosterSize: 88, minimumDetermined: 46,
                    decisions: Object.fromEntries(approved.map(row => [row.outcome.candidateId, 'female'])),
                    recovered2047Features: approved.map(row => row.supplement) },
            };
        });
        const read = (data: typeof envelopes) => createSupabaseAnalysisV2AiScoringStageStore(
            clientWith({ data, error: null }).client).loadProfileAiOutcomes(claim());
        const result = await read(envelopes);
        expect(result.filter(row => row.status === 'verified_female')).toHaveLength(7);
        expect(result.filter(row => row.status === 'analysis_unavailable')).toHaveLength(81);
        expect(rows.every(row => row.outcome.feature === null)).toBe(true);
        const damaged = structuredClone(envelopes);
        damaged[1].paidGenderReview.recovered2047Features.pop();
        await expect(read(damaged)).rejects.toThrow('PAID_BASIC_2047_FEATURE_EVIDENCE_DRIFT');
        const repeated = structuredClone(envelopes);
        repeated[0].paidGenderReview.recovered2047Features = repeated[2].paidGenderReview.recovered2047Features;
        await expect(read(repeated)).rejects.toThrow('PAID_BASIC_2047_FEATURE_EVIDENCE_DRIFT');
        const crossed = structuredClone(envelopes);
        [crossed[0].paidGenderReview.recovered2047Features, crossed[2].paidGenderReview.recovered2047Features]
            = [crossed[2].paidGenderReview.recovered2047Features, crossed[0].paidGenderReview.recovered2047Features];
        await expect(read(crossed)).rejects.toThrow('PAID_BASIC_2047_FEATURE_EVIDENCE_DRIFT');
        const wrongFallback = structuredClone(envelopes);
        wrongFallback[1].paidGenderReview.recovered2047Features[0].triageOrigin = 'safe_fallback';
        await expect(read(wrongFallback)).rejects.toThrow('PAID_BASIC_2047_FEATURE_EVIDENCE_DRIFT');
        const changedBundle = structuredClone(envelopes);
        changedBundle[1].paidGenderReview.recovered2047Features[0].bundleArtifactKey = digest('wrong');
        await expect(read(changedBundle)).rejects.toThrow('PAID_BASIC_2047_FEATURE_EVIDENCE_DRIFT');
    });

    it('uses the one settled signed-feature supplement without rewriting the original unavailable outcome', async () => {
        const fixture = v28ProfileOutcome();
        const profile = {
            ...fixture.profile!, postsCount: 3,
            latestPosts: Array.from({ length: 3 }, (_, index) => ({
                id: `feed-${index}`, shortCode: `feed-${index}`, imageUrl: `https://cdn.example/feed-${index}.jpg`, type: 'image' as const,
                likesCount: 1, commentsCount: 0, timestamp: new Date(Date.UTC(2026, 11, index + 1)).toISOString(), taggedUsers: [], mentionedUsers: [],
            })),
        };
        const selections = selectAnalysisMedia({
            profile: { id: profile.username, imageUrl: profile.profilePicUrl }, posts: profile.latestPosts,
        }, { carouselDiversity: true }).feature.selectionIds;
        const feature = { ...fixture.feature!, analyzedSelectionIds: selections };
        const triage = {
            ...fixture.triage!, evidenceBasis: 'display_name_only', analyzedSelectionIds: [], v29AccountContext: 'uncertain',
            assessment: { ...fixture.triage!.assessment, evidenceSelectionIds: [], ownerConsistency: 'not_visible', confidence: 'low' },
        };
        const outcome = {
            candidateId: fixture.candidateId, instagramId: fixture.instagramId, profile,
            status: 'analysis_unavailable', unavailableReason: 'ai_response', feature: null, triage: null,
            normalizedSelectionIds: [], captions: [], mediaCoverage: { selectedCount: 0, normalizedCount: 0, failures: [] },
            genderOperationKey: null, genderResultHash: null, featureOperationKey: null, featureResultHash: null, mediaBundlePersisted: false,
        };
        const recoveredFeature = {
            scope: 'paid-basic-1601-feature-replay-v1', candidateId: outcome.candidateId,
            sourceOperationKey: `feature-analysis:${digest('historical-rejected')}`, operationKey: `feature-analysis:${digest('new-operations')}`,
            resultHash: analysisV2CanonicalAiResultHash(feature.features), triageOperationKey: `gender-triage:${digest('original-triage')}`,
            triageResultHash: analysisV2CanonicalAiResultHash(triage.assessment),
            bundleArtifactKey: analysisV2MediaBundleArtifactKey(analysisV2CandidateBundleId(outcome.candidateId)), feature, triage,
        };
        const envelope = {
            stageKind: 'profile_ai_batch', batch: 0, revision: 1,
            resultHash: digest('unchanged-profile'), itemCount: 1, payload: { outcomes: [outcome] },
            paidGenderReview: { rosterSize: 107, minimumDetermined: 59, decisions: { [outcome.candidateId]: 'female' }, recoveredFeature },
        };
        const store = createSupabaseAnalysisV2AiScoringStageStore(clientWith({ data: [envelope], error: null }).client);
        const [effective] = await store.loadProfileAiOutcomes(claim());
        expect(effective).toMatchObject({ status: 'verified_female', featureOperationKey: recoveredFeature.operationKey,
            featureResultHash: recoveredFeature.resultHash, normalizedSelectionIds: selections, mediaBundlePersisted: true,
            genderOperationKey: recoveredFeature.triageOperationKey });
        expect(outcome).toMatchObject({ status: 'analysis_unavailable', feature: null, normalizedSelectionIds: [] });
        const wrongBundle = { ...envelope, paidGenderReview: { ...envelope.paidGenderReview,
            recoveredFeature: { ...recoveredFeature, bundleArtifactKey: digest('mismatched-bundle') },
        } };
        await expect(createSupabaseAnalysisV2AiScoringStageStore(clientWith({ data: [wrongBundle], error: null }).client)
            .loadProfileAiOutcomes(claim())).rejects.toThrow('PAID_BASIC_1601_FEATURE_EVIDENCE_DRIFT');
    });

    it('loads profile batches in batch order and retains media failure coverage', async () => {
        const unavailable = (candidateId: string, instagramId: string) => ({
            candidateId,
            instagramId,
            status: 'fetch_unavailable' as const,
            profile: null,
            triage: null,
            feature: null,
            normalizedSelectionIds: [],
            mediaCoverage: { selectedCount: 0, normalizedCount: 0, failures: [] },
            captions: [],
            genderOperationKey: null,
            genderResultHash: null,
            featureOperationKey: null,
            featureResultHash: null,
            mediaBundlePersisted: false,
        });
        const batch0 = {
            ...unavailable('candidate:zero', 'zero'),
            status: 'media_unavailable' as const,
            profile: {
                username: 'zero',
                followersCount: 0,
                followingCount: 0,
                postsCount: 0,
                isPrivate: false,
                isVerified: false,
            },
        };
        const batch1 = unavailable('candidate:one', 'one');
        const fake = clientWith({
            data: [
                {
                    stageKind: 'profile_ai_batch', batch: 1, revision: 1,
                    resultHash: digest('one'), itemCount: 1,
                    payload: { outcomes: [batch1] },
                },
                {
                    stageKind: 'profile_ai_batch', batch: 0, revision: 1,
                    resultHash: digest('zero'), itemCount: 1,
                    payload: { outcomes: [batch0] },
                },
            ],
            error: null,
        });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        const loaded = await store.loadProfileAiOutcomes(claim());

        expect(loaded.map(row => row.instagramId)).toEqual(['zero', 'one']);
        expect(loaded.map(row => row.status)).toEqual([
            'media_unavailable',
            'fetch_unavailable',
        ]);
        expect(loaded.every(row => row.mediaCoverage.selectedCount === 0)).toBe(true);
        expect(loaded.map(row => ({
            baseline: row.baselineClassification,
            source: row.classificationSource,
            resolver: row.genderResolutionStatus,
        }))).toEqual([
            { baseline: 'media_unavailable', source: 'unavailable', resolver: 'disabled' },
            { baseline: 'fetch_unavailable', source: 'unavailable', resolver: 'disabled' },
        ]);
    });

    it('round-trips an analysis-unavailable profile without AI or media data', async () => {
        const outcome = {
            candidateId: 'candidate:analysis-unavailable',
            instagramId: 'analysis.unavailable',
            status: 'analysis_unavailable' as const,
            unavailableReason: 'ai_response' as const,
            profile: {
                username: 'analysis.unavailable',
                fullName: '분석 불가 계정',
                followersCount: 10,
                followingCount: 20,
                postsCount: 0,
                isPrivate: false,
                isVerified: false,
            },
            triage: null,
            feature: null,
            normalizedSelectionIds: [],
            mediaCoverage: { selectedCount: 0, normalizedCount: 0, failures: [] },
            captions: [],
            genderOperationKey: null,
            genderResultHash: null,
            featureOperationKey: null,
            featureResultHash: null,
            baselineClassification: 'analysis_unavailable' as const,
            classificationSource: 'unavailable' as const,
            genderResolutionStatus: 'disabled' as const,
            genderResolutionOperationKey: null,
            genderResolutionResultHash: null,
            mediaBundlePersisted: false,
        };
        const envelope = {
            stageKind: 'profile_ai_batch',
            batch: 0,
            revision: 1,
            resultHash: digest('analysis-unavailable'),
            itemCount: 1,
            payload: { outcomes: [outcome] },
        };
        const fake = clientWith(
            { data: envelope, error: null },
            { data: [envelope], error: null }
        );
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);

        await expect(store.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            outcomes: [outcome],
        })).resolves.toEqual({
            revision: 1,
            resultHash: digest('analysis-unavailable'),
            itemCount: 1,
        });
        await expect(store.loadProfileAiOutcomes(claim())).resolves.toEqual([outcome]);
        expect(fake.rpc).toHaveBeenNthCalledWith(
            1,
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.checkpointRpc,
            expect.objectContaining({ p_payload: { outcomes: [outcome] } })
        );

        const invalid = createSupabaseAnalysisV2AiScoringStageStore(clientWith().client);
        await expect(invalid.checkpointProfileAiBatch({
            ...claim('track:profile-ai:batch:0'),
            batch: 0,
            outcomes: [{
                ...outcome,
                genderResolutionStatus: 'ready_inconclusive',
            }],
        })).rejects.toThrow('Ready gender resolution provenance is incomplete');
    });

    it('rejects inconsistent analysis-unavailable outcomes before persistence', async () => {
        const base = {
            candidateId: 'candidate:analysis-unavailable',
            instagramId: 'analysis.unavailable',
            status: 'analysis_unavailable' as const,
            unavailableReason: 'ai_response' as const,
            profile: {
                username: 'analysis.unavailable',
                followersCount: 10,
                followingCount: 20,
                postsCount: 0,
                isPrivate: false,
                isVerified: false,
            },
            triage: null,
            feature: null,
            normalizedSelectionIds: [],
            mediaCoverage: { selectedCount: 0, normalizedCount: 0, failures: [] },
            captions: [],
            genderOperationKey: null,
            genderResultHash: null,
            featureOperationKey: null,
            featureResultHash: null,
            baselineClassification: 'analysis_unavailable' as const,
            classificationSource: 'unavailable' as const,
            genderResolutionStatus: 'disabled' as const,
            genderResolutionOperationKey: null,
            genderResolutionResultHash: null,
            mediaBundlePersisted: false,
        };

        for (const inconsistent of [
            { ...base, unavailableReason: 'profile_fetch' as const },
            { ...base, profile: null },
            {
                ...base,
                normalizedSelectionIds: ['profile:analysis.unavailable'],
                mediaCoverage: { selectedCount: 1, normalizedCount: 1, failures: [] },
            },
            {
                ...base,
                captions: [{
                    evidenceRefId: 'caption:one',
                    selectionId: 'profile:analysis.unavailable',
                    text: 'retained caption',
                }],
            },
        ]) {
            const fake = clientWith();
            const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);
            await expect(store.checkpointProfileAiBatch({
                ...claim('track:profile-ai:batch:0'),
                batch: 0,
                outcomes: [inconsistent],
            })).rejects.toThrow();
            expect(fake.rpc).not.toHaveBeenCalled();
        }
    });

    it('maps immutable replay and lease failures to distinct typed errors', async () => {
        const conflict = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: null,
            error: { code: 'P0001', message: 'ANALYSIS_V2_AI_SCORING_STAGE_CONFLICT' },
        }).client);
        await expect(conflict.checkpointScreening({
            ...claim(),
            shortlistHash: digest('shortlist'),
            candidates: preliminary(),
        })).rejects.toBeInstanceOf(AnalysisV2AiScoringStageConflictError);

        const fenced = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: null,
            error: { code: 'P0001', message: 'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH' },
        }).client);
        await expect(fenced.loadScreening(claim('track:reverse-likes:collect')))
            .rejects.toBeInstanceOf(AnalysisV2AiScoringStageFenceError);
    });

    it('rejects malformed checkpoint payloads and validates terminal purge counts', async () => {
        const malformed = createSupabaseAnalysisV2AiScoringStageStore(clientWith({
            data: {
                stageKind: 'screening', batch: null, revision: 1,
                resultHash: digest('bad'), itemCount: 1,
                payload: { shortlistHash: digest('shortlist'), candidates: [{}] },
            },
            error: null,
        }).client);
        await expect(malformed.loadScreening(claim('track:reverse-likes:collect')))
            .rejects.toThrow('invalid payload');

        const fake = clientWith({ data: 7, error: null });
        const store = createSupabaseAnalysisV2AiScoringStageStore(fake.client);
        await expect(store.purgeTerminal(claim('coordinator:finalize'))).resolves.toBe(7);
        expect(fake.rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_AI_SCORING_STAGE_DATABASE_NAMES.purgeRpc,
            expect.objectContaining({ p_job_key: 'coordinator:finalize' })
        );
    });
});
