import { z } from 'zod';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import { MAX_RECENT_POSTS, selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isPostgresLockTimeout, isPostgresStatementTimeout, retryPostgresAbortedRpc } from '@/lib/supabase/rpc-retry';
import {
    createGenderTriageMicrobatchResultIdentity, createPaidBasic2047TriageReplayIdentity, createPaidBasic2047FeatureReplayIdentity, featureAnalysis, featureAnalysisModelResponseSchema,
    genderTriageResultSchema, prepareGenderTriagePlanAccount,
    type FeatureAnalysisInput,
} from '@/lib/services/ai/v2-staged-analysis';
import { AI_STAGE_POLICY_V211_VERSION } from '@/lib/services/ai/stage-policy';
import { createVertexAiBudgetGuard, VertexAiBudgetCapacityPendingError, type VertexAiBudgetGuard } from '@/lib/services/ai/vertex-ai-cost-policy';
import { createSupabaseVertexAiBudgetStore, type VertexAiBudgetRpcResponse } from '@/lib/services/ai/vertex-ai-budget-store';
import { VertexDispatchAuthorizationError, withVertexDispatchAuthorization } from '@/lib/services/ai/vertex-dispatch-window';
import { AnalysisV2AiCapacityPendingError } from './v2-gemini-lease-store';
import { analysisV2CandidateId } from './v2-candidate-identity';
import { createAnalysisV2AiAuditAdapter } from './v2-ai-result-store';
import { analysisV2CheckpointProfileSchema } from './v2-profile-fetch-store';
import { createConfiguredAnalysisV2SourceMediaArchiveStore, type AnalysisV2SourceMediaArchiveStore } from './v2-source-media-archive';
import { createRecoveryReader } from './v2-paid-coupon-media-recovery';
import { sealPaidBasic2047FeaturesIfReady } from './v2-paid-basic-2047-feature-materialization';
import { v211FeatureAdmission } from './v2-v211-feature-admission';
import { parsePaidBasic2047FirstTriageRows, runPaidBasic2047FirstTriage } from './v2-paid-basic-2047-first-triage';
import type { ClaimedAnalysisV2Job } from './v2-job-store';

export const PAID_BASIC_2047_FEATURE_RECOVERY_JOB = 'track:approved-feature-recovery:2047';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const candidateId = z.string().regex(/^candidate:[a-f0-9]{40}$/);
const operationKey = z.string().regex(/^feature-analysis:[a-f0-9]{64}$/);
const rowSchema = z.object({
    orderId: z.uuid(),
    candidateId,
    firstFeatureReplay: z.boolean().optional(),
    repeatFeatureReplay: z.literal(true).optional(),
    sourceOperationKey: operationKey,
    recoveryOperationKey: operationKey,
    triageAccountId: z.string().regex(/^account:[a-f0-9]{64}$/),
    triageOperationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/).optional(),
    profile: analysisV2CheckpointProfileSchema,
    triage: genderTriageResultSchema,
    revisions: z.array(z.object({
        candidateId,
        stage: z.enum(['triage', 'feature_remainder']),
        contentSha256: digest,
        artifactKeys: z.array(digest).min(1).max(11),
    }).strict()).min(1).max(2),
}).strict();
const rowsSchema = z.array(rowSchema).max(4);
type Row = z.infer<typeof rowSchema>;
const policy = AI_STAGE_POLICY_V211_VERSION;

function approvedRows(claim: ClaimedAnalysisV2Job, raw: unknown): Row[] {
    const rows = rowsSchema.parse(raw);
    const repeat = claim.generation === 8;
    const followup = claim.generation === 7 || repeat;
    const firstFeature = claim.generation === 5 || followup;
    if (claim.jobKey !== PAID_BASIC_2047_FEATURE_RECOVERY_JOB || claim.kind !== 'approved_feature_recovery'
        || claim.generation < 1 || (!followup && claim.generation > 5)
        || (followup ? rows.length < 1 || rows.length > 2 : rows.length !== (firstFeature ? 1 : 4))
        || (repeat && (rows.length !== 2 || rows.filter(row => row.repeatFeatureReplay).length !== 1))
        || rows.some(row => Boolean(row.repeatFeatureReplay) !== (repeat && row.profile.postsCount > 0)
            || (row.firstFeatureReplay === true) !== firstFeature
            || Boolean(row.triageOperationKey) !== followup
            || row.revisions.length !== (followup && row.profile.postsCount === 0 ? 1 : 2))
        || new Set(rows.map(row => row.orderId)).size !== 1
        || new Set(rows.map(row => row.candidateId)).size !== rows.length
        || new Set(rows.map(row => row.recoveryOperationKey)).size !== rows.length) {
        throw new Error('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    }
    return rows;
}

async function restoreApprovedFeatureInput(archive: AnalysisV2SourceMediaArchiveStore, requestId: string, row: Row) {
    const { profile, triage } = row;
    const followup = Boolean(row.triageOperationKey);
    const avatarOnly = followup && profile.postsCount === 0;
    if (profile.isPrivate || v211FeatureAdmission(triage, profile) !== 'eligible'
        || analysisV2CandidateId(profile.username) !== row.candidateId
        || (profile.latestPosts?.length ?? 0) < Math.min(profile.postsCount, MAX_RECENT_POSTS)
        || !row.revisions.some(revision => revision.stage === 'triage')
        || new Set(row.revisions.map(revision => revision.stage)).size !== (avatarOnly ? 1 : 2)
        || (followup && triage.routingDecision !== 'route_to_feature_analysis')
        || row.revisions.some(revision => revision.candidateId !== row.candidateId)) {
        throw new Error('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    }
    const plan = selectAnalysisMedia({
        profile: profile.profilePicUrl ? { id: profile.username, imageUrl: profile.profilePicUrl } : undefined,
        posts: profile.latestPosts ?? [],
    }, { carouselDiversity: true });
    if (plan.carouselCoverage.incompletePostIds.length) throw new Error('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    const selected = [...plan.triage.media, ...plan.feature.media];
    const load = createRecoveryReader(archive, requestId, row.revisions, true);
    const [triageBytes, featureBytes] = await Promise.all([
        load(row.candidateId, 'triage', selected), load(row.candidateId, 'feature_remainder', selected),
    ]);
    for (const [selectionId, bytes] of featureBytes) {
        const duplicate = triageBytes.get(selectionId);
        if (duplicate && !duplicate.equals(bytes)) throw new Error('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    }
    const toMedia = (selection: typeof plan.feature.media[number], bytes: Buffer | undefined) => bytes ? [{
        selectionId: selection.selectionId,
        kind: selection.role === 'profile' ? 'profile' as const : 'feed' as const,
        normalizedJpegBase64: bytes.toString('base64'),
        ...(selection.postId ? { postId: selection.postId } : {}),
    }] : [];
    const media = plan.feature.media.flatMap(selection => toMedia(selection,
        featureBytes.get(selection.selectionId) ?? triageBytes.get(selection.selectionId)));
    const accountProfile = {
        fullName: profile.fullName ?? null, hasProfileImage: Boolean(profile.profilePicUrl?.trim()), bio: profile.bio ?? null,
    };
    const triageInput = {
        media: plan.triage.media.flatMap(selection => toMedia(selection, triageBytes.get(selection.selectionId))),
        accountProfile,
    };
    const triageIdentity = prepareGenderTriagePlanAccount(triageInput, policy);
    const recoverFollowupTriageKey = () => {
        const accounts = [{ accountId: triageIdentity.accountId, input: triageInput }];
        const source = createGenderTriageMicrobatchResultIdentity(accounts, policy);
        return avatarOnly ? createPaidBasic2047TriageReplayIdentity(accounts, source.operationKey).operationKey : source.operationKey;
    };
    if (followup && (
        media.length !== (avatarOnly ? 1 : 11)
        || triageInput.media.length !== (avatarOnly ? 1 : 5)
        || row.triageAccountId !== triageIdentity.accountId
        || row.triageOperationKey !== recoverFollowupTriageKey()
    )) throw new Error('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    const fullName = profile.fullName?.trim();
    const nameIdentity = fullName ? prepareGenderTriagePlanAccount({
        media: [], displayNameOnly: { candidateId: row.candidateId, fullName },
    }, policy) : null;
    if (row.triageAccountId !== triageIdentity.accountId && row.triageAccountId !== nameIdentity?.accountId) {
        throw new Error('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    }
    const mediaIds = new Set(media.map(part => part.selectionId));
    const captions = buildCarouselCaptionPolicy({
        targetUsername: profile.username, profile, featureSelections: plan.feature.media,
        partnerSelections: plan.partnerSafetyContactSheetCandidates.media,
    }).featureCaptions.filter(caption => mediaIds.has(caption.selectionId));
    const input: FeatureAnalysisInput = { triage, bio: profile.bio ?? null, media, captions, accountProfile };
    const identity = createPaidBasic2047FeatureReplayIdentity(input, row.sourceOperationKey, row.repeatFeatureReplay);
    if (identity.operationKey !== row.recoveryOperationKey) throw new Error('PAID_BASIC_2047_FEATURE_INPUT_DRIFT');
    return { row, input, identity };
}

interface ExecutionDependencies {
    archive: AnalysisV2SourceMediaArchiveStore;
    budget: VertexAiBudgetGuard;
    unsentOperations: ReadonlySet<string>;
    runFeature?: typeof featureAnalysis;
    createAudit?: typeof createAnalysisV2AiAuditAdapter;
}

export function paidBasic2047BeforeWireFailures(results: readonly {
    operationKey: string;
    outcome: PromiseSettledResult<unknown>;
}[]): string[] {
    return results.flatMap(({ operationKey, outcome }) => {
        if (outcome.status !== 'rejected') return [];
        const error: unknown = outcome.reason;
        return error instanceof AnalysisV2AiCapacityPendingError || error instanceof VertexAiBudgetCapacityPendingError
            || (error instanceof VertexDispatchAuthorizationError && error.reason !== 'closed')
            || (error instanceof Error && /^(AI_ATTEMPT_AUDIT_PERSISTENCE_ERROR|ANALYSIS_V2_AI_ATTEMPT_PERSISTENCE_ERROR|ANALYSIS_V2_AI_RESULT_PERSISTENCE_ERROR|ANALYSIS_V2_AI_DEADLINE_TOO_SHORT)(:|$)/.test(error.message))
            ? [operationKey] : [];
    });
}

export async function runPaidBasic2047ApprovedFeatures(
    claim: ClaimedAnalysisV2Job, rawInputs: unknown, deadline: number, dependencies: ExecutionDependencies,
) {
    const rows = approvedRows(claim, rawInputs);
    const authorizedRows = rows.filter(row => claim.generation !== 8 || row.repeatFeatureReplay);
    const knownOperations = new Set(authorizedRows.map(row => row.recoveryOperationKey));
    if ([...dependencies.unsentOperations].some(operation => !knownOperations.has(operation))) {
        throw new Error('PAID_BASIC_2047_FEATURE_SCOPE_MISMATCH');
    }
    const inputs = await Promise.all(authorizedRows
        .filter(row => dependencies.unsentOperations.has(row.recoveryOperationKey))
        .map(row => restoreApprovedFeatureInput(dependencies.archive, claim.requestId, row)));
    const createAudit = dependencies.createAudit ?? createAnalysisV2AiAuditAdapter;
    const runFeature = dependencies.runFeature ?? featureAnalysis;
    const settled = await Promise.allSettled(inputs.map(({ row, input, identity }) => runFeature(input, createAudit({
        requestId: claim.requestId, jobKey: claim.jobKey, claimToken: claim.claimToken,
        aiStagePolicyVersion: policy, resultIdentity: identity, resultSchema: featureAnalysisModelResponseSchema,
        handlerDeadlineAtMs: deadline, singleProviderCall: true, budgetOrderId: row.orderId, budgetGuard: dependencies.budget,
    }), {
        aiStagePolicyVersion: policy,
        paidBasic2047Replay: {
            sourceOperationKey: row.sourceOperationKey, recoveryOperationKey: row.recoveryOperationKey,
            ...(row.repeatFeatureReplay && { repeatFeatureReplay: true }),
        },
    })));
    return settled.map((outcome, index) => ({ operationKey: inputs[index].identity.operationKey, outcome }));
}

export async function executePaidBasic2047FeatureRecovery(claim: ClaimedAnalysisV2Job, handlerDeadlineAtMs: number) {
    const firstTriage = claim.generation === 6;
    const followupFeature = claim.generation === 7 || claim.generation === 8;
    const loadInputsRpc = firstTriage ? 'load_paid_basic_2047_first_triage_inputs' : followupFeature
        ? 'load_paid_basic_2047_followup_feature_inputs' : 'load_paid_basic_2047_feature_replay_inputs';
    const listUnsentRpc = firstTriage ? 'list_unsent_paid_basic_2047_first_triage' : followupFeature
        ? 'list_unsent_paid_basic_2047_followup_features' : 'list_unsent_paid_basic_2047_feature_replays';
    const args = {
        p_request_id: claim.requestId, p_job_key: claim.jobKey, p_claim_token: claim.claimToken,
        p_input_hash: claim.inputHash,
    };
    if (claim.generation === 9) {
        const saved = await retryPostgresAbortedRpc(() =>
            supabaseAdmin.rpc('load_paid_basic_2047_saved_feature_inputs', args));
        const rows = z.array(rowSchema).length(1).safeParse(saved.data);
        if (saved.error || !rows.success || rows.data[0]?.profile.postsCount !== 0
            || rows.data[0]?.repeatFeatureReplay || !rows.data[0]?.triageOperationKey) {
            throw new Error('PAID_BASIC_2047_SAVED_FEATURE_SCOPE_MISMATCH');
        }
        const archive = createConfiguredAnalysisV2SourceMediaArchiveStore();
        await sealPaidBasic2047FeaturesIfReady(claim, rows.data, async raw =>
            (await restoreApprovedFeatureInput(archive, claim.requestId, rowSchema.parse(raw))).input);
        return;
    }
    const loaded = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(loadInputsRpc, args));
    if (loaded.error || loaded.data === null) throw new Error('PAID_BASIC_2047_FEATURE_LOAD_FAILED');
    const inputs = firstTriage ? parsePaidBasic2047FirstTriageRows(loaded.data) : approvedRows(claim, loaded.data);
    const listUnsent = async (operations: string[]) => {
        const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(listUnsentRpc, {
            ...args, p_operations: operations,
        }));
        const checked = z.array(firstTriage ? z.string().regex(/^gender-triage:[a-f0-9]{64}$/) : operationKey)
            .max(firstTriage ? 1 : followupFeature ? 2 : 4).safeParse(data);
        if (error || !checked.success || checked.data.some(operation => !operations.includes(operation))) {
            throw new Error('PAID_BASIC_2047_FEATURE_LOAD_FAILED');
        }
        return new Set(checked.data);
    };
    const dispatchable = claim.generation === 8
        ? inputs.filter(row => 'repeatFeatureReplay' in row && row.repeatFeatureReplay)
        : inputs;
    const unsentOperations = await listUnsent(dispatchable.map(row => row.recoveryOperationKey));
    const budget = createVertexAiBudgetGuard({ store: createSupabaseVertexAiBudgetStore({
        rpc: async (name, params) => supabaseAdmin.rpc(name, params) as unknown as Promise<VertexAiBudgetRpcResponse>,
    }) });
    const results = await withVertexDispatchAuthorization<Parameters<typeof paidBasic2047BeforeWireFailures>[0]>(async () => {
        const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('authorize_analysis_v2_vertex_dispatch_v1', {
            p_request_id: args.p_request_id, p_job_key: args.p_job_key,
            p_claim_token: args.p_claim_token, p_job_input_hash: args.p_input_hash,
        }), { retryLockTimeout: true });
        if (isPostgresStatementTimeout(error) || isPostgresLockTimeout(error)) throw new VertexDispatchAuthorizationError('db_contention');
        if (error || typeof data !== 'boolean') throw new VertexDispatchAuthorizationError('unavailable');
        return data;
    }, () => {
        const dependencies = { archive: createConfiguredAnalysisV2SourceMediaArchiveStore(), budget, unsentOperations };
        return firstTriage
            ? runPaidBasic2047FirstTriage(claim, inputs, handlerDeadlineAtMs, dependencies)
            : runPaidBasic2047ApprovedFeatures(claim, inputs, handlerDeadlineAtMs, dependencies);
    });
    const candidates = paidBasic2047BeforeWireFailures(results);
    if (candidates.length && (await listUnsent(candidates)).size) {
        throw new Error('PAID_BASIC_2047_FEATURE_BEFORE_WIRE_RETRY');
    }
    if (followupFeature) {
        const archive = createConfiguredAnalysisV2SourceMediaArchiveStore();
        await sealPaidBasic2047FeaturesIfReady(claim, inputs, async raw =>
            (await restoreApprovedFeatureInput(archive, claim.requestId, rowSchema.parse(raw))).input);
    }
}

export async function finishPaidBasic2047FeatureRecovery(claim: ClaimedAnalysisV2Job) {
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('finish_paid_basic_2047_feature_replays', {
        p_request_id: claim.requestId, p_job_key: claim.jobKey, p_claim_token: claim.claimToken,
        p_input_hash: claim.inputHash,
    }), { retryLockTimeout: true });
    if (error || !Number.isInteger(data) || data < 0 || data > 4) throw new Error('PAID_BASIC_2047_FEATURE_FINISH_FAILED');
}

export async function reapStalePaidBasic2047FeatureRecovery(requestId: string) {
    const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc('reap_stale_paid_basic_2047_feature_replays', {
        p_request_id: requestId,
    }), { retryLockTimeout: true });
    if (error || typeof data !== 'boolean') throw new Error('PAID_BASIC_2047_FEATURE_FINISH_FAILED');
    return data;
}
