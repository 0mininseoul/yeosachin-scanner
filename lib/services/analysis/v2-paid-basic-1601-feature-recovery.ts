import { z } from 'zod';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isPostgresLockTimeout, isPostgresStatementTimeout, retryPostgresAbortedRpc } from '@/lib/supabase/rpc-retry';
import {
    createPaidBasic1601FeatureReplayIdentity, featureAnalysis, featureAnalysisModelResponseSchema,
    genderTriageResultSchema, PAID_BASIC_1601_FEATURE_REPLAY_PROMPT_VERSION, prepareGenderTriagePlanAccount,
    restorePaidBasic1601FeatureReplayResult, type FeatureAnalysisInput,
} from '@/lib/services/ai/v2-staged-analysis';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import { createVertexAiBudgetGuard, type VertexAiBudgetGuard } from '@/lib/services/ai/vertex-ai-cost-policy';
import { createSupabaseVertexAiBudgetStore, type VertexAiBudgetRpcResponse } from '@/lib/services/ai/vertex-ai-budget-store';
import { VertexDispatchAuthorizationError, withVertexDispatchAuthorization } from '@/lib/services/ai/vertex-dispatch-window';
import { analysisV2CandidateId } from './v2-candidate-identity';
import { createAnalysisV2AiAuditAdapter } from './v2-ai-result-store';
import { analysisV2CanonicalAiResultHash } from './v2-ai-stage-runtime';
import { analysisV2CandidateBundleId } from './v2-ai-scoring-executors';
import { buildPaidBasic1601FeatureEvidenceRow } from './v2-ai-scoring-stage-store';
import { analysisV2CheckpointProfileSchema } from './v2-profile-fetch-store';
import { createConfiguredAnalysisV2SourceMediaArchiveStore, type AnalysisV2SourceMediaArchiveStore } from './v2-source-media-archive';
import { analysisV2MediaArtifactKey, createConfiguredAnalysisV2MediaArtifactStore, type AnalysisV2MediaArtifactStore } from './v2-media-artifact-store';
import { createRecoveryReader } from './v2-paid-coupon-media-recovery';
import { v211FeatureAdmission } from './v2-v211-feature-admission';
import { paidBasic2047BeforeWireFailures } from './v2-paid-basic-2047-feature-recovery';
import type { ClaimedAnalysisV2Job } from './v2-job-store';

export const PAID_BASIC_1601_FEATURE_RECOVERY_JOB = 'track:approved-feature-recovery:1601';
const policy = AI_STAGE_POLICY_V211_VERSION;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const candidateId = z.string().regex(/^candidate:[a-f0-9]{40}$/);
const op = z.string().regex(/^feature-analysis:[a-f0-9]{64}$/);
const rowSchema = z.object({
    orderId: z.uuid(), candidateId, sourceOperationKey: op, recoveryOperationKey: op,
    triageOperationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/),
    triageAccountId: z.string().regex(/^account:[a-f0-9]{64}$/),
    profile: analysisV2CheckpointProfileSchema, triage: genderTriageResultSchema,
    archiveSha256: digest,
    unavailableOutcome: z.unknown(), checkpoint: z.unknown(),
    action: z.enum(['generate', 'restore', 'done']),
}).strict();

type Row = z.infer<typeof rowSchema>;

const savedUnavailableOutcome = z.object({
    candidateId, instagramId: z.string(), status: z.literal('analysis_unavailable'),
    unavailableReason: z.literal('ai_response'), profile: analysisV2CheckpointProfileSchema,
    feature: z.null(), featureOperationKey: z.null(),
});

async function restoreInput(archive: AnalysisV2SourceMediaArchiveStore, claim: ClaimedAnalysisV2Job, row: Row) {
    const { profile, triage } = row;
    const fullName = profile.fullName?.trim();
    if (profile.isPrivate || !fullName || triage.evidenceBasis !== 'display_name_only'
        || profile.postsCount !== 3 || profile.latestPosts?.length !== 3
        || analysisV2CandidateId(profile.username) !== row.candidateId || v211FeatureAdmission(triage, profile) !== 'eligible'
        || prepareGenderTriagePlanAccount({ media: [], displayNameOnly: { candidateId: row.candidateId, fullName } }, policy).accountId !== row.triageAccountId) {
        throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    }
    const plan = selectAnalysisMedia({
        profile: profile.profilePicUrl ? { id: profile.username, imageUrl: profile.profilePicUrl } : undefined,
        posts: profile.latestPosts,
    }, { carouselDiversity: true });
    if (plan.feature.media.length !== 4 || plan.carouselCoverage.incompletePostIds.length) {
        throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    }
    const saved = savedUnavailableOutcome.safeParse(row.unavailableOutcome);
    if (!saved.success || saved.data.candidateId !== row.candidateId || saved.data.instagramId !== profile.username
        || saved.data.profile.username !== profile.username || saved.data.profile.isPrivate) {
        throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    }
    const savedProfile = saved.data.profile;
    const savedPlan = selectAnalysisMedia({
        profile: savedProfile.profilePicUrl ? { id: savedProfile.username, imageUrl: savedProfile.profilePicUrl } : undefined,
        posts: savedProfile.latestPosts ?? [],
    }, { carouselDiversity: true });
    if (savedPlan.feature.selectionIds.length !== plan.feature.selectionIds.length
        || savedPlan.feature.selectionIds.some((key, index) => key !== plan.feature.selectionIds[index])) {
        throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    }
    const load = createRecoveryReader(archive, claim.requestId, [{
        candidateId: row.candidateId, stage: 'feature_remainder',
        contentSha256: row.archiveSha256, artifactKeys: plan.feature.selectionIds.map(analysisV2MediaArtifactKey),
    }], true);
    const bytes = await load(row.candidateId, 'feature_remainder', plan.feature.media);
    if (bytes.size !== 4) throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    const bundleMedia = plan.feature.media.map(selection => ({selectionId:selection.selectionId,normalizedJpeg:bytes.get(selection.selectionId)!}));
    const input: FeatureAnalysisInput = {
        triage, bio: profile.bio ?? null,
        media: plan.feature.media.map(selection => ({
            selectionId: selection.selectionId, kind: selection.role === 'profile' ? 'profile' : 'feed',
            normalizedJpegBase64: bytes.get(selection.selectionId)!.toString('base64'),
            ...(selection.postId ? { postId: selection.postId } : {}),
        })),
        captions: buildCarouselCaptionPolicy({
            targetUsername: profile.username, profile, featureSelections: plan.feature.media,
            partnerSelections: plan.partnerSafetyContactSheetCandidates.media,
        }).featureCaptions,
        accountProfile: { fullName: profile.fullName ?? null, hasProfileImage: Boolean(profile.profilePicUrl?.trim()), bio: profile.bio ?? null },
    };
    const identity = createPaidBasic1601FeatureReplayIdentity(input, row.sourceOperationKey);
    if (identity.operationKey !== row.recoveryOperationKey) throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
    return { input, identity, bundleMedia };
}

interface ReplayDependencies {
    archive: AnalysisV2SourceMediaArchiveStore;
    mediaStore: Pick<AnalysisV2MediaArtifactStore, 'persistBundle'>;
    budget: VertexAiBudgetGuard;
    reload(): Promise<unknown>;
    save(evidence: unknown, row: ReturnType<typeof buildPaidBasic1601FeatureEvidenceRow>): Promise<void>;
    reasonForRetry(operation: string): Promise<boolean>;
    runFeature?: typeof featureAnalysis;
    createAudit?: typeof createAnalysisV2AiAuditAdapter;
}

export async function runPaidBasic1601FeatureRecovery(claim: ClaimedAnalysisV2Job, raw: unknown, deadline: number, deps: ReplayDependencies) {
    const row = rowSchema.parse(raw);
    if (claim.jobKey !== PAID_BASIC_1601_FEATURE_RECOVERY_JOB || claim.kind !== 'approved_feature_recovery') {
        throw new Error('PAID_BASIC_1601_FEATURE_SCOPE_MISMATCH');
    }
    if (row.action === 'done') return;
    const { input, identity, bundleMedia } = await restoreInput(deps.archive, claim, row);
    let checkpoint = row.checkpoint;
    if (row.action === 'generate') {
        const audit = (deps.createAudit ?? createAnalysisV2AiAuditAdapter)({
            requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken, aiStagePolicyVersion: policy,
            resultIdentity: identity, resultSchema: featureAnalysisModelResponseSchema, handlerDeadlineAtMs: deadline,
            singleProviderCall: true, budgetOrderId: row.orderId, budgetGuard: deps.budget,
        });
        try {
            await (deps.runFeature ?? featureAnalysis)(input, audit, {
                aiStagePolicyVersion: policy,
                paidBasic1601Replay: { sourceOperationKey: row.sourceOperationKey, recoveryOperationKey: row.recoveryOperationKey },
            });
        } catch (reason) {
            if (paidBasic2047BeforeWireFailures([{ operationKey: row.recoveryOperationKey, outcome: { status: 'rejected', reason } }]).length
                && await deps.reasonForRetry(row.recoveryOperationKey)) throw new Error('PAID_BASIC_1601_FEATURE_BEFORE_WIRE_RETRY');
        }
        const renewed = rowSchema.parse(await deps.reload());
        if (renewed.candidateId !== row.candidateId || renewed.recoveryOperationKey !== row.recoveryOperationKey) {
            throw new Error('PAID_BASIC_1601_FEATURE_INPUT_DRIFT');
        }
        if (renewed.action !== 'restore') return;
        checkpoint = renewed.checkpoint;
    }
    const feature = restorePaidBasic1601FeatureReplayResult(input, row.sourceOperationKey, row.recoveryOperationKey, checkpoint);
    const artifact = await deps.mediaStore.persistBundle({
        requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken,
        bundleId: analysisV2CandidateBundleId(row.candidateId), media: bundleMedia,
    });
    if (artifact.contentSha256 !== row.archiveSha256) throw new Error('PAID_BASIC_1601_FEATURE_BUNDLE_DRIFT');
    const evidence = {
        scope: PAID_BASIC_1601_FEATURE_REPLAY_PROMPT_VERSION, candidateId: row.candidateId, sourceOperationKey: row.sourceOperationKey,
        operationKey: row.recoveryOperationKey, resultHash: analysisV2CanonicalAiResultHash(feature.features),
        triageOperationKey: row.triageOperationKey, triageResultHash: analysisV2CanonicalAiResultHash(row.triage.assessment),
        bundleArtifactKey: artifact.artifactKey, triage: row.triage, feature,
    };
    await deps.save(evidence, buildPaidBasic1601FeatureEvidenceRow(row.unavailableOutcome, evidence));
}

const claimArgs = (claim: ClaimedAnalysisV2Job) => ({
    p_request_id: claim.requestId, p_job_key: claim.jobKey, p_claim_token: claim.claimToken, p_input_hash: claim.inputHash,
});

export async function executePaidBasic1601FeatureRecovery(claim: ClaimedAnalysisV2Job, deadline: number) {
    const args = claimArgs(claim);
    const reload = async () => {
        const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('load_paid_basic_1601_feature_replay_input', args));
        if (error || data === null) throw new Error('PAID_BASIC_1601_FEATURE_LOAD_FAILED');
        return data;
    };
    const raw = await reload();
    await withVertexDispatchAuthorization(async () => {
        const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('authorize_analysis_v2_vertex_dispatch_v1', {
            p_request_id: args.p_request_id, p_job_key: args.p_job_key, p_claim_token: args.p_claim_token,
            p_job_input_hash: args.p_input_hash,
        }), { retryLockTimeout: true });
        if (isPostgresStatementTimeout(error) || isPostgresLockTimeout(error)) throw new VertexDispatchAuthorizationError('db_contention');
        if (error || typeof data !== 'boolean') throw new VertexDispatchAuthorizationError('unavailable');
        return data;
    }, () => runPaidBasic1601FeatureRecovery(claim, raw, deadline, {
        reload, archive: createConfiguredAnalysisV2SourceMediaArchiveStore(), mediaStore: createConfiguredAnalysisV2MediaArtifactStore(),
        budget: createVertexAiBudgetGuard({ store: createSupabaseVertexAiBudgetStore({
            rpc: async (name, params) => supabaseAdmin.rpc(name, params) as unknown as Promise<VertexAiBudgetRpcResponse>,
        }) }),
        async reasonForRetry(operation) {
            const checked = rowSchema.parse(await reload());
            return checked.recoveryOperationKey === operation && checked.action === 'generate';
        },
        async save(evidence, row) {
            const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('seal_paid_basic_1601_feature_replay', {
                ...args, p_evidence: evidence, p_media_context: row.mediaContext, p_business: row.isBusinessAccount,
            }), { retryLockTimeout: true });
            if (error || data !== true) throw new Error('PAID_BASIC_1601_FEATURE_SEAL_FAILED');
        },
    }));
}

export async function finishPaidBasic1601FeatureRecovery(claim: ClaimedAnalysisV2Job) {
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('finish_paid_basic_1601_feature_replay', claimArgs(claim)), { retryLockTimeout: true });
    if (error || typeof data !== 'boolean') throw new Error('PAID_BASIC_1601_FEATURE_FINISH_FAILED');
}

export async function reapStalePaidBasic1601FeatureRecovery(requestId: string) {
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('reap_stale_paid_basic_1601_feature_replay', {
        p_request_id: requestId,
    }), { retryLockTimeout: true });
    if (error || typeof data !== 'boolean') throw new Error('PAID_BASIC_1601_FEATURE_FINISH_FAILED');
    return data;
}
