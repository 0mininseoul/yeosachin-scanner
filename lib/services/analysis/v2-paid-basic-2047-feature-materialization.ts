import { createHash } from 'node:crypto';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { retryPostgresAbortedRpc } from '@/lib/supabase/rpc-retry';
import {
    PAID_BASIC_2047_FEATURE_REPLAY_PROMPT_VERSION, paidBasic2047FeatureReplayPromptVersion, restorePaidFeatureReplayResult, type FeatureAnalysisInput,
} from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2CanonicalAiResultHash } from './v2-ai-stage-runtime';
import { analysisV2CandidateBundleId } from './v2-ai-scoring-executors';
import { buildPaidBasic2047FeatureEvidenceRow } from './v2-ai-scoring-stage-store';
import {
    analysisV2MediaBundleArtifactKey, analysisV2MediaBundleArtifactKeyV2, createConfiguredAnalysisV2MediaArtifactStore, serializeAnalysisV2MediaBundle,
    type AnalysisV2MediaArtifactStore,
} from './v2-media-artifact-store';
import type { ClaimedAnalysisV2Job } from './v2-job-store';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const featureKey = z.string().regex(/^feature-analysis:[a-f0-9]{64}$/);
const receiptSchema = z.object({
    candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/), sourceOperationKey: featureKey,
    operationKey: featureKey, triageOperationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/),
    resultHash: digest, result: z.record(z.string(), z.unknown()), originalOutcome: z.record(z.string(), z.unknown()),
    triageOrigin: z.enum(['checkpoint', 'safe_fallback']),
    historicalInput: z.record(z.string(), z.unknown()).nullable(),
}).strict();

interface Dependencies {
    restoreInput(data: unknown): Promise<FeatureAnalysisInput>;
    mediaStore: Pick<AnalysisV2MediaArtifactStore, 'persistBundle'>;
}

// Restore both the recorded source and its selected image bytes on every delivery,
// including a redelivery that finds the follow-up attempts already settled.
export async function preparePaidBasic2047FeatureMaterialization(
    claim: ClaimedAnalysisV2Job, rawReceipts: unknown,
    followups: ReadonlyMap<string, unknown>, deps: Dependencies,
) {
    const expected = claim.generation === 9 ? 6 : 7;
    const receipts = z.array(receiptSchema).length(expected).parse(rawReceipts);
    if (claim.jobKey !== 'track:approved-feature-recovery:2047' || claim.kind !== 'approved_feature_recovery'
        || followups.size !== expected - 5 || receipts.filter(row => row.historicalInput).length !== 5
        || new Set(receipts.map(row => row.candidateId)).size !== expected
        || new Set(receipts.map(row => row.operationKey)).size !== expected) {
        throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_SCOPE');
    }
    const proofs = [];
    // Serialize bounded media IO. Earlier immutable registrations can be reused
    // after interruption. A partial list can never activate the review.
    for (const row of receipts) {
        const source = row.historicalInput ?? followups.get(row.operationKey);
        if (!source || Boolean(row.historicalInput) === followups.has(row.operationKey)) {
            throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_SCOPE');
        }
        const repeat = typeof source === 'object' && 'repeatFeatureReplay' in source && source.repeatFeatureReplay === true;
        const expectedRepeat = claim.generation === 8 && !row.historicalInput && row.triageOrigin === 'safe_fallback';
        if (repeat !== expectedRepeat) {
            throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_SCOPE');
        }
        const input = await deps.restoreInput(source);
        const triageResultHash = analysisV2CanonicalAiResultHash(input.triage.assessment);
        const feature = restorePaidFeatureReplayResult(input, row.sourceOperationKey, row.operationKey, row.result,
            paidBasic2047FeatureReplayPromptVersion(repeat ? true : undefined));
        if (analysisV2CanonicalAiResultHash(feature.features) !== row.resultHash) {
            throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_DRIFT');
        }
        const bundleId = analysisV2CandidateBundleId(row.candidateId);
        const media = input.media.map(part => ({ selectionId: part.selectionId, normalizedJpeg: Buffer.from(part.normalizedJpegBase64, 'base64') }));
        if (media.length !== feature.analyzedSelectionIds.length
            || media.some((part, index) => part.selectionId !== feature.analyzedSelectionIds[index])) {
            throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_BUNDLE_DRIFT');
        }
        const contentSha256 = createHash('sha256').update(serializeAnalysisV2MediaBundle(media)).digest('hex');
        const evidence = {
            scope: PAID_BASIC_2047_FEATURE_REPLAY_PROMPT_VERSION, candidateId: row.candidateId,
            sourceOperationKey: row.sourceOperationKey, operationKey: row.operationKey, resultHash: row.resultHash,
            triageOperationKey: row.triageOperationKey, triageResultHash, triageOrigin: row.triageOrigin,
            triage: input.triage, feature, bundleArtifactKey: analysisV2MediaBundleArtifactKeyV2(bundleId, feature.analyzedSelectionIds),
        };
        const projection = buildPaidBasic2047FeatureEvidenceRow(row.originalOutcome, evidence);
        const nativeProfile = z.object({
            fullName: z.string().nullish(), bio: z.string().nullish(), profilePicUrl: z.string().nullish(),
        }).parse(row.originalOutcome.profile);
        if ((nativeProfile.fullName ?? null) !== input.accountProfile?.fullName
            || (nativeProfile.bio ?? null) !== input.bio || input.bio !== input.accountProfile?.bio
            || Boolean(nativeProfile.profilePicUrl?.trim()) !== input.accountProfile?.hasProfileImage
            || analysisV2CanonicalAiResultHash(projection.mediaContext.captions) !== analysisV2CanonicalAiResultHash(input.captions)) {
            throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_PROFILE_DRIFT');
        }
        const artifact = await deps.mediaStore.persistBundle({
            requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken, bundleId, media,
        });
        if (artifact.contentSha256 !== contentSha256 || (artifact.artifactKey !== evidence.bundleArtifactKey
            && artifact.artifactKey !== analysisV2MediaBundleArtifactKey(bundleId))) {
            throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_BUNDLE_DRIFT');
        }
        proofs.push({ evidence: { ...evidence, bundleArtifactKey: artifact.artifactKey }, contentSha256, ...projection });
    }
    return proofs;
}


export async function sealPaidBasic2047FeaturesIfReady(
    claim: ClaimedAnalysisV2Job, deliveredRows: readonly { recoveryOperationKey: string }[],
    restoreInput: Dependencies['restoreInput'],
) {
    const args = { p_request: claim.requestId, p_job: claim.jobKey, p_token: claim.claimToken, p_hash: claim.inputHash };
    const receipt = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('load_paid_basic_2047_feature_materialization', args));
    if (receipt.error) throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_LOAD_FAILED');
    if (receipt.data === null) {
        if (claim.generation === 9) throw new Error('PAID_BASIC_2047_SAVED_FEATURES_INCOMPLETE');
        return;
    }
    const proofs = await preparePaidBasic2047FeatureMaterialization(claim, receipt.data,
        new Map(deliveredRows.map(row => [row.recoveryOperationKey, row])),
        { restoreInput, mediaStore: createConfiguredAnalysisV2MediaArtifactStore() });
    const sealed = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('seal_paid_basic_2047_feature_materialization',
        { ...args, p_proofs: proofs }), { retryLockTimeout: true });
    if (sealed.error || sealed.data !== true) throw new Error('PAID_BASIC_2047_FEATURE_MATERIALIZATION_SEAL_FAILED');
}
