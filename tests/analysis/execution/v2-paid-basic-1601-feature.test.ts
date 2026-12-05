import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import {
    createFeatureAnalysisResultIdentity, createPaidBasic1601FeatureReplayIdentity, prepareGenderTriagePlanAccount,
    type FeatureAnalysisResult, type GenderTriageResult,
} from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2CandidateId } from '@/lib/services/analysis/v2-candidate-identity';
import { analysisV2CandidateBundleId } from '@/lib/services/analysis/v2-ai-scoring-executors';
import { analysisV2MediaBundleArtifactKey, serializeAnalysisV2MediaBundle, type AnalysisV2MediaArtifactStore, type AnalysisV2NormalizedMediaBundleItem } from '@/lib/services/analysis/v2-media-artifact-store';
import { PAID_BASIC_1601_FEATURE_RECOVERY_JOB, runPaidBasic1601FeatureRecovery } from '@/lib/services/analysis/v2-paid-basic-1601-feature-recovery';
import type { AnalysisV2CheckpointProfile } from '@/lib/services/analysis/v2-profile-fetch-store';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));
vi.mock('@/lib/observability/server', () => ({ operationalLogger: { emit: vi.fn() } }));

const orderId = '00000000-0000-4000-8000-000000000001';
const claim = {
    requestId: '00000000-0000-4000-8000-000000000002',
    claimToken: '00000000-0000-4000-8000-000000000003',
    reservationToken: '00000000-0000-4000-8000-000000000004',
    inputHash: 'a'.repeat(64), generation: 1, attemptCount: 1,
    jobKey: PAID_BASIC_1601_FEATURE_RECOVERY_JOB, kind: 'approved_feature_recovery', track: 'relationship_ai', batch: null,
};
const policy = 'ai-stage-policy-v2.11';
const username = 'fixture';
const candidateId = analysisV2CandidateId(username);
const profile: AnalysisV2CheckpointProfile = {
    username, fullName: '테스트', bio: '공개 여행 기록', profilePicUrl: 'https://example.invalid/profile.jpg',
    followersCount: 50, followingCount: 50, postsCount: 3, isPrivate: false, isVerified: false,
    latestPosts: Array.from({ length: 3 }, (_, i) => ({
        id: `feed-${i}`, shortCode: `feed-${i}`, type: 'image', imageUrl: `https://example.invalid/feed-${i}.jpg`, caption: '여행 사진',
        likesCount: 1, commentsCount: 0, timestamp: new Date(Date.UTC(2026, 11, i + 1)).toISOString(), taggedUsers: [], mentionedUsers: [],
    })),
};
const triage: GenderTriageResult = {
    assessment: { inferredGender: 'unknown', confidence: 'low', ownerConsistency: 'not_visible', evidenceSelectionIds: [] },
    routingDecision: 'route_to_feature_analysis', routingReason: 'conserve_female_recall', analyzedSelectionIds: [],
    evidenceBasis: 'display_name_only', v29AccountContext: 'uncertain',
};
const plan = selectAnalysisMedia({ profile: { id: username, imageUrl: profile.profilePicUrl }, posts: profile.latestPosts! }, { carouselDiversity: true });
const bundle = plan.feature.media.map(({ selectionId }, i) => ({ selectionId, normalizedJpeg: Buffer.from([0xff, 0xd8, i, 0xff, 0xd9]) }));
const bundleDigest = (input: readonly AnalysisV2NormalizedMediaBundleItem[]) => createHash('sha256').update(serializeAnalysisV2MediaBundle(input)).digest('hex');
const featureInput = {
    triage, bio: profile.bio!, media: plan.feature.media.map((row, i) => ({
        selectionId: row.selectionId, kind: row.role === 'profile' ? 'profile' as const : 'feed' as const,
        normalizedJpegBase64: bundle[i].normalizedJpeg.toString('base64'), ...(row.postId ? { postId: row.postId } : {}),
    })),
    accountProfile: { fullName: profile.fullName ?? null, hasProfileImage: true, bio: profile.bio ?? null },
    captions: buildCarouselCaptionPolicy({ targetUsername: username, profile, featureSelections: plan.feature.media,
        partnerSelections: plan.partnerSafetyContactSheetCandidates.media }).featureCaptions,
};
const original = createFeatureAnalysisResultIdentity(featureInput, policy);
const alias = createPaidBasic1601FeatureReplayIdentity(featureInput, original.operationKey);
const feature: FeatureAnalysisResult['features'] = {
    gender: 'female', genderConfidence: 'high', ownerConsistency: 'same_person', appearanceGrade: 4, exposureScore: 2,
    businessClassification: 'personal', businessConfidence: 'high', accountContext: 'personal', marriageEvidence: 'none',
    partnerEvidence: 'none', partnerExclusionContext: 'none', oneLineOverview: '여행에서 찍은 풍경 사진과 짧은 기록을 주로 올려요.',
    evidenceSelectionIds: { gender: [], appearance: [], exposure: [], business: [], accountContext: [], marriagePartner: [] },
};
const row = {
    orderId, candidateId, profile, triage, sourceOperationKey: original.operationKey, recoveryOperationKey: alias.operationKey,
    triageAccountId: prepareGenderTriagePlanAccount({ media: [], displayNameOnly: { candidateId, fullName: profile.fullName! } }, policy).accountId,
    triageOperationKey: `gender-triage:${'a'.repeat(64)}`, archiveSha256: bundleDigest(bundle),
    unavailableOutcome: {
        candidateId, instagramId: username, profile, status: 'analysis_unavailable', unavailableReason: 'ai_response',
        feature: null, triage: null, normalizedSelectionIds: [], captions: [], mediaCoverage: { selectedCount: 0, normalizedCount: 0, failures: [] },
        genderOperationKey: null, genderResultHash: null, featureOperationKey: null, featureResultHash: null, mediaBundlePersisted: false,
    },
};
const recovered = { ...row, action: 'restore', checkpoint: feature };
const generate = { ...row, action: 'generate', checkpoint: null };

function mocks() {
    return {
        archive: { loadBundle: vi.fn().mockResolvedValue(bundle), persistBundle: vi.fn() },
        mediaStore: { persistBundle: vi.fn(async (input: Parameters<AnalysisV2MediaArtifactStore['persistBundle']>[0]) => ({
            requestId: claim.requestId, artifactKey: analysisV2MediaBundleArtifactKey(input.bundleId), artifactKind: 'media_bundle' as const,
            contentSha256: bundleDigest(input.media), contentType: 'application/octet-stream' as const,
            objectName: 'fixture', objectGeneration: '1', byteSize: 123,
        })) },
        budget: {} as never, reload: vi.fn().mockResolvedValue(recovered), save: vi.fn().mockResolvedValue(undefined),
        reasonForRetry: vi.fn().mockResolvedValue(false), runFeature: vi.fn().mockResolvedValue({ features: feature }), createAudit: vi.fn(),
    };
}

it('runs the one alias with its original archive and seals the same four bytes and validated saved response', async () => {
    const deps = mocks();
    await runPaidBasic1601FeatureRecovery(claim, generate, 1234, deps);
    expect(deps.runFeature).toHaveBeenCalledOnce();
    expect(deps.createAudit).toHaveBeenCalledWith(expect.objectContaining({
        singleProviderCall: true, resultIdentity: alias, budgetOrderId: orderId,
    }));
    expect(deps.mediaStore.persistBundle).toHaveBeenCalledWith(expect.objectContaining({
        bundleId: analysisV2CandidateBundleId(candidateId), media: bundle,
    }));
    expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({
        operationKey: alias.operationKey, feature: expect.objectContaining({ analyzedSelectionIds: plan.feature.selectionIds }),
    }), expect.objectContaining({ mediaContext: expect.objectContaining({ selectionIds: plan.feature.selectionIds }) }));
});

it('restores a settled result on redelivery without another model call and leaves a sealed request alone', async () => {
    const deps = mocks();
    await runPaidBasic1601FeatureRecovery({ ...claim, attemptCount: 2 }, recovered, 1234, deps);
    await runPaidBasic1601FeatureRecovery({ ...claim, attemptCount: 3 }, { ...row, action: 'done', checkpoint: null }, 1234, deps);
    expect(deps.runFeature).not.toHaveBeenCalled();
    expect(deps.archive.loadBundle).toHaveBeenCalledOnce();
    expect(deps.save).toHaveBeenCalledOnce();
});

it('blocks a changed historical input before the model and rejects a changed native bundle before sealing', async () => {
    const deps = mocks();
    deps.archive.loadBundle.mockResolvedValueOnce(bundle.map((item, index) => index ? item : { ...item, normalizedJpeg: Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]) }));
    await expect(runPaidBasic1601FeatureRecovery(claim, generate, 1234, deps)).rejects.toThrow('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    expect(deps.runFeature).not.toHaveBeenCalled();
    const store = deps.mediaStore.persistBundle;
    deps.mediaStore.persistBundle = vi.fn(async input => ({ ...await store(input), contentSha256: '0'.repeat(64) }));
    await expect(runPaidBasic1601FeatureRecovery(claim, recovered, 1234, deps)).rejects.toThrow('PAID_BASIC_1601_FEATURE_BUNDLE_DRIFT');
    expect(deps.save).not.toHaveBeenCalled();
});

it('requests redelivery only for a recognized before-wire failure with an empty alias ledger', async () => {
    const deps = mocks();
    deps.runFeature.mockRejectedValue(new Error('AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR: fixture before wire'));
    deps.reasonForRetry.mockResolvedValueOnce(true);
    await expect(runPaidBasic1601FeatureRecovery(claim, generate, 1234, deps)).rejects.toThrow('PAID_BASIC_1601_FEATURE_BEFORE_WIRE_RETRY');
    deps.reload.mockResolvedValueOnce({ ...row, action: 'done', checkpoint: null });
    await expect(runPaidBasic1601FeatureRecovery(claim, generate, 1234, deps)).resolves.toBeUndefined();
    expect(deps.save).not.toHaveBeenCalled();
});
