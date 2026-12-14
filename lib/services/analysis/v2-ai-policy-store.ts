import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { parseAiSchedulerPolicySnapshot } from '@/lib/services/ai/scheduler-policy';
import { aiPolicyVersionSchema } from '@/lib/services/ai/policy-version';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface RpcError {
    code?: string;
}

interface RpcResult {
    data: unknown;
    error: RpcError | null;
}

export interface AnalysisV2AiPolicySupabaseClient {
    rpc(name: string, params: Record<string, unknown>): PromiseLike<RpcResult>;
}

const retainedStandard1053Profile = z.object({
    candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
    accountId: z.string().regex(/^account:[a-f0-9]{64}$/),
    triageOperationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/),
    featureOperationKey: z.string().regex(/^feature-analysis:[a-f0-9]{64}$/),
}).strict();
export type RetainedStandard1053Profile = z.infer<typeof retainedStandard1053Profile>;

const retainedPlus1037Profiles = z.object({
    batch: z.union([z.literal(0), z.literal(4), z.literal(5), z.literal(6)]),
    profiles: z.array(retainedStandard1053Profile).max(30),
    resolverOperations: z.array(z.string().regex(/^gender-resolution:[a-f0-9]{64}$/)).max(30),
    virginGroups: z.array(z.object({
        accountIds: z.array(z.string().regex(/^account:[a-f0-9]{64}$/)).length(2),
        operationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/),
        displayNameOnly: z.literal(true),
    }).strict()).max(12),
}).strict().refine(value => {
    const expected = { 0: 27, 4: 20, 5: 5, 6: 2 };
    return value.profiles.length === expected[value.batch]
        && value.virginGroups.length === (value.batch === 5 ? 12 : 0)
        && new Set(value.profiles.map(row => row.candidateId)).size === value.profiles.length
        && new Set(value.profiles.map(row => row.featureOperationKey)).size === value.profiles.length
        && new Set(value.virginGroups.flatMap(row => row.accountIds)).size === value.virginGroups.length * 2;
});
export type RetainedPlus1037ProfileBatch = z.infer<typeof retainedPlus1037Profiles>;

export interface AnalysisV2AiPolicyStore {
    loadAiStagePolicyVersion(requestId: string): Promise<string | null>;
    loadRiskPolicyVersion(requestId: string): Promise<string | null>;
    /** The immutable full snapshot is required to opt into scheduler behaviour. */
    loadPolicyVersionsSnapshot?(requestId: string): Promise<Record<string, string> | null>;
    loadAiRuntimePolicy?(requestId: string): Promise<{
        snapshot: Record<string, string>;
        followupOutputHeadroom: boolean;
        paidVertexIncidentRecovery?: true;
        continuedBasicProfileRecovery?: true;
        paidBasic010351Successor?: true;
        paidStandard005408Successor?: true;
        paidPlus010417ArchiveRecovery?: true;
        publicDisplayNameTriage?: true;
        publicDisplayNameAdvisory?: true;
        paidGenderRuleV2?: true;
        publicProfileTextTriage?: true;
        /** Pinned per paid order: v2.11 featureAnalysis runs with LOW thinking. */
        featureThinkingLevel?: 'LOW';
        /** Pinned per paid order: v2.11 featureAnalysis also screens business and pet accounts. */
        featureSubjectScreen?: 'nonpersonal-subject-v1';
        /** Pinned per paid order (only with LOW thinking): v2.11 featureAnalysis sends images after the first at LOW. */
        featureFeedMediaResolution?: 'LOW';
        /** Pinned per paid order: profile-text gender rules (Korean female given names, pet text signal). */
        profileTextGenderRule?: 'korean-name-pet-text-v1';
        retainedStandard0956UnavailableResolvers?: readonly string[];
        retainedStandard1053Profiles?: readonly RetainedStandard1053Profile[];
        retainedPlus1037ProfileBatches?: readonly RetainedPlus1037ProfileBatch[];
    } | null>;
}

const runtimePolicySchema = z.object({
    snapshot: z.record(z.string(), aiPolicyVersionSchema),
    followupOutputHeadroom: z.boolean(),
    paidVertexIncidentRecovery: z.literal(true).optional(),
    continuedBasicProfileRecovery: z.literal(true).optional(),
    paidBasic010351Successor: z.literal(true).optional(),
    paidStandard005408Successor: z.literal(true).optional(),
    paidPlus010417ArchiveRecovery: z.literal(true).optional(),
    publicDisplayNameTriage: z.literal(true).optional(),
    publicDisplayNameAdvisory: z.literal(true).optional(),
    paidGenderRuleV2: z.literal(true).optional(),
    publicProfileTextTriage: z.literal(true).optional(),
    featureThinkingLevel: z.literal('LOW').optional(),
    featureSubjectScreen: z.literal('nonpersonal-subject-v1').optional(),
    featureFeedMediaResolution: z.literal('LOW').optional(),
    profileTextGenderRule: z.literal('korean-name-pet-text-v1').optional(),
    retainedPlus1037ProfileBatches: z.array(retainedPlus1037Profiles).length(4)
        .refine(rows => new Set(rows.map(row => row.batch)).size === 4).optional(),
    retainedStandard1053Profiles: z.array(retainedStandard1053Profile).length(14)
        .refine(rows => new Set(rows.map(row => row.candidateId)).size === rows.length
            && new Set(rows.map(row => row.accountId)).size === rows.length
            && new Set(rows.map(row => row.featureOperationKey)).size === rows.length).optional(),
    retainedStandard0956UnavailableResolvers: z.array(
        z.string().regex(/^gender-resolution:[a-f0-9]{64}$/),
    ).length(2).refine(keys => new Set(keys).size === keys.length).optional(),
}).strict().nullable();

function safeRpcCode(error: RpcError): string {
    return typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(error.code)
        ? error.code
        : 'unknown';
}

export function createSupabaseAnalysisV2AiPolicyStore(
    client: AnalysisV2AiPolicySupabaseClient = supabaseAdmin
): AnalysisV2AiPolicyStore {
    const loadVersion = async (requestId: string, rpcName: string): Promise<string | null> => {
        if (!UUID_PATTERN.test(requestId)) {
            throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_VALIDATION_ERROR');
        }
        let response: RpcResult;
        try {
            response = await client.rpc(rpcName, { p_request_id: requestId.toLowerCase() });
        } catch {
            throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: policy load failed (transport).');
        }
        if (response.error) {
            throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: '
                + `policy load failed (${safeRpcCode(response.error)}).`);
        }
        const parsed = aiPolicyVersionSchema.nullable().safeParse(response.data);
        if (!parsed.success) {
            throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
        }
        return parsed.data;
    };
    return {
        async loadAiStagePolicyVersion(requestId) {
            return loadVersion(requestId, 'load_analysis_v2_ai_stage_policy_version');
        },
        async loadRiskPolicyVersion(requestId) {
            return loadVersion(requestId, 'load_analysis_v2_risk_policy_version');
        },
        async loadAiRuntimePolicy(requestId) {
            if (!UUID_PATTERN.test(requestId)) {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_VALIDATION_ERROR');
            }
            let response: RpcResult;
            try {
                response = await client.rpc('load_analysis_v2_ai_runtime_policy_v1', {
                    p_request_id: requestId.toLowerCase(),
                });
            } catch {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: policy load failed (transport).');
            }
            if (response.error) {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: '
                    + `policy load failed (${safeRpcCode(response.error)}).`);
            }
            const parsed = runtimePolicySchema.safeParse(response.data);
            if (!parsed.success) {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
            }
            return parsed.data;
        },
        async loadPolicyVersionsSnapshot(requestId) {
            if (!UUID_PATTERN.test(requestId)) {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_VALIDATION_ERROR');
            }
            let response: RpcResult;
            try {
                response = await client.rpc(
                    'load_analysis_v2_policy_versions_snapshot',
                    { p_request_id: requestId.toLowerCase() },
                );
            } catch {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: policy load failed (transport).');
            }
            if (response.error) {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: '
                    + `policy load failed (${safeRpcCode(response.error)}).`);
            }
            const parsed = z.record(z.string(), aiPolicyVersionSchema)
                .nullable().safeParse(response.data);
            if (!parsed.success) {
                throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
            }
            if (parsed.data) {
                try {
                    parseAiSchedulerPolicySnapshot(parsed.data);
                } catch {
                    throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
                }
            }
            return parsed.data;
        },
    };
}

export const analysisV2AiPolicyStore = createSupabaseAnalysisV2AiPolicyStore();
