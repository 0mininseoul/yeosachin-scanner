import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isPostgresLockTimeout, isPostgresStatementTimeout, retryPostgresAbortedRpc } from '@/lib/supabase/rpc-retry';
import { withVertexDispatchAuthorization, VertexDispatchAuthorizationError } from '@/lib/services/ai/vertex-dispatch-window';
import { createSupabaseVertexAiBudgetStore, type VertexAiBudgetRpcResponse } from '@/lib/services/ai/vertex-ai-budget-store';
import { z } from 'zod';
import { selectAnalysisMedia, MAX_RECENT_POSTS } from '@/lib/domain/analysis/media-policy';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import {
    createFeatureAnalysisResultIdentity, createGenderTriageMicrobatchResultIdentity,
    createPaidBasic010351ReplayIdentity, prepareGenderTriagePlanAccount,
    createGenderTriageMicrobatchResponseSchema, featureAnalysis, featureAnalysisModelResponseSchema,
    PAID_BASIC_010351_MODEL_REPLAY_PROMPT_VERSION,
    genderTriageMicrobatch, featureAnalysisResultSchema,

    genderTriageResultSchema, type FeatureAnalysisInput, type GenderTriageResult,
    type GenderTriageInput, type NormalizedAiMediaSelection,
} from '@/lib/services/ai/v2-staged-analysis';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import { analysisV2CandidateId } from './v2-candidate-identity';
import { analysisV2CheckpointProfileSchema } from './v2-profile-fetch-store';
import { v211FeatureAdmission } from './v2-v211-feature-admission';
import { analysisV2SourceMediaArchiveId, createConfiguredAnalysisV2SourceMediaArchiveStore, type AnalysisV2SourceMediaArchiveStore } from './v2-source-media-archive';
import { analysisV2AiResultIdentityPayload, createAnalysisV2AiAuditAdapter } from './v2-ai-result-store';
import type { AnalysisV2AiResultIdentity } from './v2-ai-result-identity';
import { createVertexAiBudgetGuard, type VertexAiBudgetGuard } from '@/lib/services/ai/vertex-ai-cost-policy';
import type { ClaimedAnalysisV2Job } from './v2-job-store';
import { analysisV2CanonicalAiResultHash } from './v2-ai-stage-runtime';
import { analysisV2CandidateBundleId } from './v2-ai-scoring-executors';
import { buildPaidBasic010351FeatureEvidenceRow } from './v2-ai-scoring-stage-store';
import { createConfiguredAnalysisV2MediaArtifactStore, type AnalysisV2MediaArtifactStore } from './v2-media-artifact-store';


export const PAID_BASIC_010351_RECOVERY_JOB = 'track:approved-feature-recovery:010351';
const policy = AI_STAGE_POLICY_V211_VERSION;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const candidateId = z.string().regex(/^candidate:[a-f0-9]{40}$/);
const recoveryRowSchema = z.object({
    candidateId,
    candidateSha: digest,
    profile: analysisV2CheckpointProfileSchema,
    originalOutcome: z.unknown(),
    triage: digest,
    featureRemainder: digest.nullable(),
    images: z.union([z.literal(1), z.literal(11)]),
}).strict();
const rowsSchema = z.union([z.array(recoveryRowSchema).length(7), z.array(recoveryRowSchema).length(1)]);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const mediaDrift = () => new Error('PAID_BASIC_010351_ARCHIVE_INPUT_DRIFT');

function selectRetainedProfileMedia(row: z.infer<typeof rowsSchema>[number]) {
    const { profile } = row;
    const selected = selectAnalysisMedia({
        profile: profile.profilePicUrl ? { id: profile.username, imageUrl: profile.profilePicUrl } : undefined,
        posts: profile.latestPosts ?? [],
    }, { carouselDiversity: true });
    if (profile.isPrivate || analysisV2CandidateId(profile.username) !== row.candidateId
        || sha(row.candidateId) !== row.candidateSha
        || (profile.latestPosts?.length ?? 0) < Math.min(profile.postsCount, MAX_RECENT_POSTS)
        || selected.carouselCoverage.incompletePostIds.length
        || selected.feature.selectionIds.length !== row.images
        || (row.featureRemainder === null) !== (row.images === 1)) throw mediaDrift();
    return selected;
}

export async function preparePaidBasic010351Recovery(
    requestId: string, rawRows: unknown, archive: AnalysisV2SourceMediaArchiveStore,
) {
    const rows = rowsSchema.parse(rawRows).sort((a, b) => a.candidateSha.localeCompare(b.candidateSha));
    const singlePortrait = rows.length === 1;
    const remainderCount = rows.filter(row => row.featureRemainder !== null).length;
    if (new Set(rows.map(row => row.candidateId)).size !== rows.length
        || remainderCount !== (singlePortrait ? 0 : 6)
        || (singlePortrait && (rows[0]!.images !== 1 || rows[0]!.profile.postsCount !== 0))) throw mediaDrift();
    const candidates = await Promise.all(rows.map(async row => {
        const { profile } = row;
        const selected = selectRetainedProfileMedia(row);
        const triageIds = new Set(selected.triage.selectionIds);
        const load = async (stage: 'triage' | 'feature_remainder', ids: readonly string[], contentSha256: string | null) => {
            if (!contentSha256 && ids.length === 0) return new Map<string, Buffer>();
            if (!contentSha256 || ids.length === 0) throw mediaDrift();
            const items = await archive.loadBundle({
                requestId, archiveId: analysisV2SourceMediaArchiveId({ candidateId: row.candidateId, stage }),
                expectedSelectionIds: ids, contentSha256,
            });
            if (!items || items.length !== ids.length || items.some((item, index) => item.selectionId !== ids[index])) throw mediaDrift();
            return new Map(items.map(item => [item.selectionId, item.normalizedJpeg]));
        };
        const [triage, remainder] = await Promise.all([
            load('triage', selected.triage.selectionIds, row.triage),
            load('feature_remainder', selected.feature.selectionIds.filter(id => !triageIds.has(id)), row.featureRemainder),
        ]);
        const media = new Map([...triage, ...remainder]);
        if (triage.size !== selected.triage.media.length || triage.size < 1
            || media.size !== selected.feature.media.length || media.size !== triage.size + remainder.size) throw mediaDrift();
        const accountProfile = {
            fullName: profile.fullName ?? null, hasProfileImage: Boolean(profile.profilePicUrl?.trim()), bio: profile.bio ?? null,
        };
        function restored(selection: typeof selected.feature.media, bytes: ReadonlyMap<string, Buffer>): NormalizedAiMediaSelection[] {
            return selection.flatMap(item => {
                const jpeg = bytes.get(item.selectionId);
                return jpeg ? [{
                    selectionId: item.selectionId,
                    kind: item.role === 'profile' ? 'profile' as const : 'feed' as const,
                    normalizedJpegBase64: jpeg.toString('base64'),
                    ...(item.postId ? { postId: item.postId } : {}),
                }] : [];
            });
        }
        const triageInput: GenderTriageInput = { media: restored(selected.triage.media, triage), accountProfile };
        const featureMedia = restored(selected.feature.media, media);
        const captions = buildCarouselCaptionPolicy({
            targetUsername: profile.username,
            profile,
            featureSelections: selected.feature.media,
            partnerSelections: selected.partnerSafetyContactSheetCandidates.media,
        }).featureCaptions.filter(item => media.has(item.selectionId));
        return {
            row, profile, triageInput, featureMedia, captions, accountProfile,
            accountId: prepareGenderTriagePlanAccount(triageInput, policy).accountId,
            bundleMedia: featureMedia.map(item => ({ selectionId: item.selectionId, normalizedJpeg: media.get(item.selectionId)! })),
        };
    }));
    if (candidates.reduce((total, value) => total + value.featureMedia.length, 0) !== (singlePortrait ? 1 : 67)
        || candidates.filter(value => value.featureMedia.length === 1).length !== 1)
        throw mediaDrift();
    return candidates;
}

type Prepared = Awaited<ReturnType<typeof preparePaidBasic010351Recovery>>[number];
export function paidBasic010351TriageGroups(candidates: readonly Prepared[]) {
    const offsets = candidates.length === 1 ? [0] : [0, 2, 4, 6];
    return offsets.map(offset => {
        const group = candidates.slice(offset, offset + 2);
        const accounts = group.map(value => ({ accountId: value.accountId, input: value.triageInput }));
        const source = createGenderTriageMicrobatchResultIdentity(accounts, policy);
        return { group, accounts, source, identity: createPaidBasic010351ReplayIdentity(source) };
    });
}

export function preparePaidBasic010351Feature(candidate: Prepared, rawTriage: unknown) {
    const triage: GenderTriageResult = genderTriageResultSchema.parse(rawTriage);
    if (v211FeatureAdmission(triage, candidate.profile) !== 'eligible'
        || triage.routingDecision !== 'route_to_feature_analysis') return null;
    const input: FeatureAnalysisInput = {
        triage,
        bio: candidate.profile.bio ?? null,
        media: candidate.featureMedia,
        captions: candidate.captions,
        accountProfile: candidate.accountProfile,
    };
    const source = createFeatureAnalysisResultIdentity(input, policy);
    return { input, source, identity: createPaidBasic010351ReplayIdentity(source) };
}

const operationKey = z.string().regex(/^(?:gender-triage|feature-analysis):[a-f0-9]{64}$/);
const triageRowsSchema = z.array(z.object({
    accountId: z.string().regex(/^account:[a-f0-9]{64}$/),
    result: genderTriageResultSchema,
    source: z.literal('checkpoint'),
}).strict()).min(1).max(2);
const actionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('generate') }),
    z.object({ action: z.literal('restore') }),
    z.object({ action: z.literal('blocked') }),
    z.object({
        action: z.literal('done'),
        outcome: z.unknown(),
        evidenceOperationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/).optional(),
    }),
]);
const recoveryScopeSchema = z.object({ orderId: z.uuid(), candidates: rowsSchema }).strict();

type Stage = 'genderTriage' | 'featureAnalysis';
interface Operation {
    stage: Stage;
    position: number;
    candidateShas: string[];
    accountIds: string[];
    sourceOperationKey: string;
    sourceIdentity: AnalysisV2AiResultIdentity;
    identity: AnalysisV2AiResultIdentity;
}
interface Dependencies {
    archive: AnalysisV2SourceMediaArchiveStore;
    mediaStore: Pick<AnalysisV2MediaArtifactStore, 'persistBundle'>;
    budget: VertexAiBudgetGuard;
    bind(operation: Operation): Promise<unknown>;
    seal(operationKey: string, outcome: unknown, artifactKey?: string): Promise<boolean>;
    createAudit?: typeof createAnalysisV2AiAuditAdapter;
    runTriage?: typeof genderTriageMicrobatch;
    runFeature?: typeof featureAnalysis;
}

async function finishConcurrentCalls<T>(calls: readonly Promise<T>[]): Promise<T[]> {
    return (await Promise.allSettled(calls)).map(result => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
    });
}

export async function runPaidBasic010351Recovery(
    claim: ClaimedAnalysisV2Job, raw: unknown, handlerDeadlineAtMs: number, dependencies: Dependencies,
): Promise<void> {
    if (claim.jobKey !== PAID_BASIC_010351_RECOVERY_JOB || claim.kind !== 'approved_feature_recovery'
        || claim.generation !== 1) throw new Error('PAID_BASIC_010351_JOB_SCOPE_DRIFT');
    const scope = recoveryScopeSchema.parse(raw);
    const candidates = await preparePaidBasic010351Recovery(claim.requestId, scope.candidates, dependencies.archive);
    const groupOutcomes = await finishConcurrentCalls(paidBasic010351TriageGroups(candidates).map(async (group, position) => {
        const operation = {
            stage: 'genderTriage' as const, position,
            candidateShas: group.group.map(row => row.row.candidateSha),
            accountIds: group.accounts.map(row => row.accountId),
            sourceOperationKey: group.source.operationKey, sourceIdentity: group.source, identity: group.identity,
        };
        const action = actionSchema.parse(await dependencies.bind(operation));
        if (action.action === 'blocked') return [];
        const reusedTriageKey = action.action === 'done' ? action.evidenceOperationKey : undefined;
        if (candidates.length === 1 && (action.action !== 'done' || reusedTriageKey !== group.source.operationKey)) {
            throw new Error('PAID_BASIC_1952_TRIAGE_RECEIPT_UNCONFIRMED');
        }
        if (candidates.length === 7 && reusedTriageKey !== undefined) {
            throw new Error('PAID_BASIC_010351_TRIAGE_RECEIPT_UNCONFIRMED');
        }
        const outcome = action.action === 'done' ? action.outcome : await (dependencies.runTriage ?? genderTriageMicrobatch)(
            group.accounts, (dependencies.createAudit ?? createAnalysisV2AiAuditAdapter)({
                requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken, aiStagePolicyVersion: policy,
                resultIdentity: group.identity, resultSchema: createGenderTriageMicrobatchResponseSchema(group.accounts),
                handlerDeadlineAtMs, singleProviderCall: true, budgetOrderId: scope.orderId, budgetGuard: dependencies.budget,
            }), { aiStagePolicyVersion: policy, paidBasic010351Replay: {
                sourceOperationKey: group.source.operationKey, recoveryOperationKey: group.identity.operationKey,
            } },
        );
        const parsed = triageRowsSchema.safeParse(outcome);
        if (!parsed.success || parsed.data.length !== group.group.length) return [];
        // The model projects accounts in account-ID order. Keep the approved
        // candidate order for persistence and restore each result by ID.
        const outcomesByAccount = new Map(parsed.data.map(item => [item.accountId, item]));
        const ordered = group.accounts.flatMap(account => {
            const result = outcomesByAccount.get(account.accountId);
            return result ? [result] : [];
        });
        if (outcomesByAccount.size !== group.group.length || ordered.length !== group.group.length) return [];
        if (action.action !== 'done' && !await dependencies.seal(group.identity.operationKey, ordered)) {
            throw new Error('PAID_BASIC_010351_TRIAGE_RECEIPT_UNCONFIRMED');
        }
        return ordered.map((value, index) => ({
            candidate: group.group[index]!, result: value.result, operationKey: reusedTriageKey ?? group.identity.operationKey,
        }));
    }));
    const triageByCandidate = new Map(groupOutcomes.flat().map(item => [item.candidate.row.candidateSha, item]));
    const runCandidate = async (candidate: Prepared, position: number) => {
        const triage = triageByCandidate.get(candidate.row.candidateSha);
        if (!triage) return;
        const prepared = preparePaidBasic010351Feature(candidate, triage.result);
        if (!prepared) return;
        const operation = {
            stage: 'featureAnalysis' as const, position, candidateShas: [candidate.row.candidateSha], accountIds: [candidate.accountId],
            sourceOperationKey: prepared.source.operationKey, sourceIdentity: prepared.source, identity: prepared.identity,
        };
        const action = actionSchema.parse(await dependencies.bind(operation));
        if (action.action === 'done' || action.action === 'blocked') return;
        const result = await (dependencies.runFeature ?? featureAnalysis)(prepared.input,
            (dependencies.createAudit ?? createAnalysisV2AiAuditAdapter)({
                requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken, aiStagePolicyVersion: policy,
                resultIdentity: prepared.identity, resultSchema: featureAnalysisModelResponseSchema,
                handlerDeadlineAtMs, singleProviderCall: true, budgetOrderId: scope.orderId, budgetGuard: dependencies.budget,
            }), { aiStagePolicyVersion: policy, paidBasic010351Replay: {
                sourceOperationKey: prepared.source.operationKey, recoveryOperationKey: prepared.identity.operationKey,
            } });
        const feature = featureAnalysisResultSchema.parse(result);
        if (feature.analyzedSelectionIds.length !== candidate.bundleMedia.length
            || feature.analyzedSelectionIds.some((id, index) => id !== candidate.bundleMedia[index]?.selectionId)) throw mediaDrift();
        const artifact = await dependencies.mediaStore.persistBundle({
            requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken,
            bundleId: analysisV2CandidateBundleId(candidate.row.candidateId), media: candidate.bundleMedia,
        });
        const key = operationKey.parse(prepared.identity.operationKey);
        const evidence = {
            scope: PAID_BASIC_010351_MODEL_REPLAY_PROMPT_VERSION,
            candidateId: candidate.row.candidateId,
            sourceOperationKey: prepared.source.operationKey,
            operationKey: key,
            feature, triage: triage.result, triageOperationKey: triage.operationKey,
            triageResultHash: analysisV2CanonicalAiResultHash(triage.result.assessment),
            resultHash: analysisV2CanonicalAiResultHash(feature.features),
            bundleArtifactKey: artifact.artifactKey,
        };
        const projection = buildPaidBasic010351FeatureEvidenceRow(candidate.row.originalOutcome, evidence);
        const sealed = await dependencies.seal(key, { ...evidence, ...projection,
            bundleContentSha: artifact.contentSha256 }, artifact.artifactKey);
        if (!sealed) throw new Error('PAID_BASIC_010351_FEATURE_RECEIPT_UNCONFIRMED');
    };
    for (let index = 0; index < candidates.length; index += 2) {
        await finishConcurrentCalls(candidates.slice(index, index + 2).map((candidate, offset) =>
            runCandidate(candidate, index + offset)));
    }
}

const claimArgs = (claim: ClaimedAnalysisV2Job) => ({
    p_request_id: claim.requestId, p_job_key: claim.jobKey, p_claim_token: claim.claimToken, p_input_hash: claim.inputHash,
});

export async function executePaidBasic010351Recovery(claim: ClaimedAnalysisV2Job, deadline: number) {
    const args = claimArgs(claim);
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('load_paid_basic_010351_signed_recovery', args));
    if (error || data === null) throw new Error('PAID_BASIC_010351_SCOPE_NOT_LOADED');
    await withVertexDispatchAuthorization(async () => {
        const { data: authorized, error: authError } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
            'authorize_analysis_v2_vertex_dispatch_v1', { p_request_id: args.p_request_id, p_job_key: args.p_job_key,
                p_claim_token: args.p_claim_token, p_job_input_hash: args.p_input_hash },
        ), { retryLockTimeout: true });
        if (isPostgresLockTimeout(authError) || isPostgresStatementTimeout(authError)) throw new VertexDispatchAuthorizationError('db_contention');
        if (authError || typeof authorized !== 'boolean') throw new VertexDispatchAuthorizationError('unavailable');
        return authorized;
    }, () => runPaidBasic010351Recovery(claim, data, deadline, {
        archive: createConfiguredAnalysisV2SourceMediaArchiveStore(),
        mediaStore: createConfiguredAnalysisV2MediaArtifactStore(),
        budget: createVertexAiBudgetGuard({ store: createSupabaseVertexAiBudgetStore({
            rpc: (name, params) => supabaseAdmin.rpc(name, params) as unknown as Promise<VertexAiBudgetRpcResponse>,
        }) }),
        async bind(operation) {
            const { data: binding, error: bindError } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
                'bind_paid_basic_010351_operation', { ...args, p_stage: operation.stage, p_position: operation.position,
                    p_candidates: operation.candidateShas, p_accounts: operation.accountIds,
                    p_source_operation: operation.sourceOperationKey,
                    p_source_identity: analysisV2AiResultIdentityPayload(operation.sourceIdentity),
                    p_identity: analysisV2AiResultIdentityPayload(operation.identity) },
            ));
            if (bindError || binding === null) throw new Error('PAID_BASIC_010351_OPERATION_BIND_FAILED');
            return binding;
        },
        async seal(key, outcome, artifactKey) {
            const { data: sealed, error: sealError } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
                'seal_paid_basic_010351_operation', { ...args, p_operation_key: key, p_outcome: outcome,
                    p_bundle_artifact_key: artifactKey ?? null },
            ), { retryLockTimeout: true });
            if (sealError || typeof sealed !== 'boolean') throw new Error('PAID_BASIC_010351_OPERATION_SEAL_FAILED');
            return sealed;
        },
    }));
}

export async function finishPaidBasic010351Recovery(claim: ClaimedAnalysisV2Job) {
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
        'finish_paid_basic_010351_signed_recovery', claimArgs(claim),
    ), { retryLockTimeout: true });
    if (error || data !== true) throw new Error('PAID_BASIC_010351_FINISH_FAILED');
}

export async function reapStalePaidBasic010351Recovery(requestId: string) {
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
        'reap_stale_paid_basic_010351_signed_recovery', { p_request_id: requestId },
    ), { retryLockTimeout: true });
    if (error || typeof data !== 'boolean') throw new Error('PAID_BASIC_010351_FINISH_FAILED');
    return data;
}
