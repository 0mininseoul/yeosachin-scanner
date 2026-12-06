import { createHash } from 'node:crypto';
import { z } from 'zod';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import {
    createGenderTriageMicrobatchResponseSchema,
    createPaidBasic2047TriageReplayIdentity,
    genderTriageMicrobatch,
    prepareGenderTriagePlanAccount,
    type GenderTriageInput,
} from '@/lib/services/ai/v2-staged-analysis';
import { createAnalysisV2SelectedMediaNormalizer } from '@/lib/services/ai/image-preprocessing';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import type { VertexAiBudgetGuard } from '@/lib/services/ai/vertex-ai-cost-policy';
import { analysisV2CandidateId } from './v2-candidate-identity';
import { createAnalysisV2AiAuditAdapter } from './v2-ai-result-store';
import { analysisV2CheckpointProfileSchema } from './v2-profile-fetch-store';
import { analysisV2SourceMediaArchiveId, type AnalysisV2SourceMediaArchiveStore } from './v2-source-media-archive';
import type { ClaimedAnalysisV2Job } from './v2-job-store';

const policy = AI_STAGE_POLICY_V211_VERSION;
const operationKey = z.string().regex(/^gender-triage:[a-f0-9]{64}$/);
const inputRowsSchema = z.array(z.object({
    orderId: z.uuid(),
    candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
    sourceOperationKey: operationKey,
    recoveryOperationKey: operationKey,
    profile: analysisV2CheckpointProfileSchema,
    avatarSha: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()).length(1);

export const parsePaidBasic2047FirstTriageRows = (raw: unknown) => inputRowsSchema.parse(raw);

interface TriageDependencies {
    archive: AnalysisV2SourceMediaArchiveStore;
    budget: VertexAiBudgetGuard;
    unsentOperations: ReadonlySet<string>;
    normalize?: ReturnType<typeof createAnalysisV2SelectedMediaNormalizer>;
    runTriage?: typeof genderTriageMicrobatch;
    createAudit?: typeof createAnalysisV2AiAuditAdapter;
}

export async function runPaidBasic2047FirstTriage(
    claim: ClaimedAnalysisV2Job, rawInputs: unknown, deadline: number, dependencies: TriageDependencies,
) {
    if (claim.jobKey !== 'track:approved-feature-recovery:2047' || claim.kind !== 'approved_feature_recovery'
        || claim.generation !== 6) throw new Error('PAID_BASIC_2047_FIRST_TRIAGE_SCOPE_DRIFT');
    const [row] = parsePaidBasic2047FirstTriageRows(rawInputs);
    if (!row || row.sourceOperationKey === row.recoveryOperationKey
        || [...dependencies.unsentOperations].some(key => key !== row.recoveryOperationKey)) {
        throw new Error('PAID_BASIC_2047_FIRST_TRIAGE_SCOPE_DRIFT');
    }
    if (!dependencies.unsentOperations.size) return [];
    const { profile } = row;
    const posts = profile.latestPosts ?? [];
    if (profile.isPrivate || analysisV2CandidateId(profile.username) !== row.candidateId || profile.postsCount || posts.length) {
        throw new Error('PAID_BASIC_2047_FIRST_TRIAGE_PROFILE_DRIFT');
    }
    const selection = selectAnalysisMedia({
        profile: profile.profilePicUrl ? { id: profile.username, imageUrl: profile.profilePicUrl } : undefined,
        posts,
    }, { carouselDiversity: true });
    const [avatar] = selection.triage.media;
    if (!avatar || avatar.role !== 'profile' || selection.triage.media.length !== 1) {
        throw new Error('PAID_BASIC_2047_FIRST_TRIAGE_SELECTION_DRIFT');
    }
    const normalize = dependencies.normalize ?? createAnalysisV2SelectedMediaNormalizer();
    const normalizedJpeg = await normalize(avatar);
    if (createHash('sha256').update(normalizedJpeg).digest('hex') !== row.avatarSha) {
        throw new Error('PAID_BASIC_2047_FIRST_TRIAGE_AVATAR_DRIFT');
    }
    const input: GenderTriageInput = {
        media: [{ selectionId: avatar.selectionId, kind: 'profile', normalizedJpegBase64: normalizedJpeg.toString('base64') }],
        accountProfile: { fullName: profile.fullName ?? null, hasProfileImage: true, bio: profile.bio ?? null },
    };
    const accounts = [{ accountId: prepareGenderTriagePlanAccount(input, policy).accountId, input }];
    const identity = createPaidBasic2047TriageReplayIdentity(accounts, row.sourceOperationKey);
    if (identity.operationKey !== row.recoveryOperationKey) {
        throw new Error('PAID_BASIC_2047_FIRST_TRIAGE_OPERATION_DRIFT');
    }
    // The later feature gate may read the exact avatar only after a verified, settled triage.
    await dependencies.archive.persistBundle({
        requestId: claim.requestId,
        archiveId: analysisV2SourceMediaArchiveId({ candidateId: row.candidateId, stage: 'triage' }),
        media: [{ selectionId: avatar.selectionId, normalizedJpeg }],
    });
    const createAudit = dependencies.createAudit ?? createAnalysisV2AiAuditAdapter;
    const run = dependencies.runTriage ?? genderTriageMicrobatch;
    const [outcome] = await Promise.allSettled([run(accounts, createAudit({
        requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken,
        aiStagePolicyVersion: policy, resultIdentity: identity, resultSchema: createGenderTriageMicrobatchResponseSchema(accounts),
        handlerDeadlineAtMs: deadline, singleProviderCall: true, budgetOrderId: row.orderId, budgetGuard: dependencies.budget,
    }), {
        aiStagePolicyVersion: policy,
        paidBasic2047Replay: { sourceOperationKey: row.sourceOperationKey, recoveryOperationKey: row.recoveryOperationKey },
    })]);
    return [{ operationKey: row.recoveryOperationKey, outcome }];
}
