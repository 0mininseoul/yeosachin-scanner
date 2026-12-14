import { describe, expect, it, vi } from 'vitest';
import { AI_STAGE_POLICY_VERSION } from '@/lib/services/ai/stage-policy';
import { createSupabaseAnalysisV2AiPolicyStore } from '../../../lib/services/analysis/v2-ai-policy-store';

vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: {} }));

const requestId = '123e4567-e89b-42d3-a456-426614174000';

describe('analysis V2 AI policy store', () => {
    it('loads only the request AI-stage policy version through the bounded RPC', async () => {
        const rpc = vi.fn(async () => ({ data: AI_STAGE_POLICY_VERSION, error: null }));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });

        await expect(store.loadAiStagePolicyVersion(requestId))
            .resolves.toBe(AI_STAGE_POLICY_VERSION);
        expect(rpc).toHaveBeenCalledWith('load_analysis_v2_ai_stage_policy_version', {
            p_request_id: requestId,
        });
    });

    it('loads the immutable request risk-policy snapshot through its bounded RPC', async () => {
        const rpc = vi.fn(async () => ({ data: 'risk-policy-v2.3', error: null }));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });
        await expect(store.loadRiskPolicyVersion(requestId)).resolves.toBe('risk-policy-v2.3');
        expect(rpc).toHaveBeenCalledWith('load_analysis_v2_risk_policy_version', {
            p_request_id: requestId,
        });
    });

    it('loads the complete immutable snapshot only through its bounded service RPC', async () => {
        const snapshot = {
            pipeline: 'v2', risk: 'risk-policy-v2.4', aiStage: AI_STAGE_POLICY_VERSION,
            scheduler: 'ai-scheduler-v1',
        };
        const rpc = vi.fn(async () => ({ data: snapshot, error: null }));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });
        await expect(store.loadPolicyVersionsSnapshot!(requestId)).resolves.toEqual(snapshot);
        expect(rpc).toHaveBeenCalledWith('load_analysis_v2_policy_versions_snapshot', {
            p_request_id: requestId,
        });
    });

    it('rejects a malformed full snapshot rather than silently enabling a scheduler', async () => {
        const rpc = vi.fn(async () => ({ data: { scheduler: 'ai-scheduler-v1' }, error: null }));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });
        await expect(store.loadPolicyVersionsSnapshot!(requestId))
            .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR');
    });

    it.each([false, true])('loads an order’s frozen output policy (%s) with its request snapshot', async followupOutputHeadroom => {
        const snapshot = { pipeline: 'v2', risk: 'risk-policy-v2.5', aiStage: 'ai-stage-policy-v2.11' };
        const data = { snapshot, followupOutputHeadroom };
        const rpc = vi.fn(async () => ({ data, error: null }));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });

        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
        expect(rpc).toHaveBeenCalledExactlyOnceWith('load_analysis_v2_ai_runtime_policy_v1', { p_request_id: requestId });
    });

    it('loads the pinned profile-text first pass with the gender rule markers', async () => {
        const data = {
            snapshot: { pipeline: 'v2', aiStage: 'ai-stage-policy-v2.11', scheduler: 'ai-scheduler-v1' },
            followupOutputHeadroom: false,
            publicDisplayNameTriage: true,
            publicDisplayNameAdvisory: true,
            paidGenderRuleV2: true,
            publicProfileTextTriage: true,
        };
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc: vi.fn(async () => ({ data, error: null })) });
        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
    });

    it('loads the pinned low-thinking feature marker and rejects any other level', async () => {
        const data = {
            snapshot: { pipeline: 'v2', aiStage: 'ai-stage-policy-v2.11', scheduler: 'ai-scheduler-v1' },
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
        };
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc: vi.fn(async () => ({ data, error: null })) });
        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
        for (const featureThinkingLevel of ['HIGH', 'MEDIUM', 'low', true]) {
            const invalid = createSupabaseAnalysisV2AiPolicyStore({
                rpc: vi.fn(async () => ({ data: { ...data, featureThinkingLevel }, error: null })),
            });
            await expect(invalid.loadAiRuntimePolicy!(requestId))
                .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
        }
    });

    it('loads the pinned subject screen marker and rejects any other value', async () => {
        const data = {
            snapshot: { pipeline: 'v2', aiStage: 'ai-stage-policy-v2.11', scheduler: 'ai-scheduler-v1' },
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
        };
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc: vi.fn(async () => ({ data, error: null })) });
        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
        for (const featureSubjectScreen of ['nonpersonal-subject-v2', 'v1', true]) {
            const invalid = createSupabaseAnalysisV2AiPolicyStore({
                rpc: vi.fn(async () => ({ data: { ...data, featureSubjectScreen }, error: null })),
            });
            await expect(invalid.loadAiRuntimePolicy!(requestId))
                .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
        }
    });

    it('loads the pinned profile-text gender rule and rejects any other value', async () => {
        const data = {
            snapshot: { pipeline: 'v2', aiStage: 'ai-stage-policy-v2.11', scheduler: 'ai-scheduler-v1' },
            followupOutputHeadroom: false,
            featureSubjectScreen: 'nonpersonal-subject-v1',
            profileTextGenderRule: 'korean-name-pet-text-v1',
        };
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc: vi.fn(async () => ({ data, error: null })) });
        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
        for (const profileTextGenderRule of ['korean-name-pet-text-v2', 'v1', true]) {
            const invalid = createSupabaseAnalysisV2AiPolicyStore({
                rpc: vi.fn(async () => ({ data: { ...data, profileTextGenderRule }, error: null })),
            });
            await expect(invalid.loadAiRuntimePolicy!(requestId))
                .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
        }
    });

    it('loads the pinned feed media marker and rejects any other value', async () => {
        const data = {
            snapshot: { pipeline: 'v2', aiStage: 'ai-stage-policy-v2.11', scheduler: 'ai-scheduler-v1' },
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
            featureFeedMediaResolution: 'LOW',
        };
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc: vi.fn(async () => ({ data, error: null })) });
        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
        for (const featureFeedMediaResolution of ['MEDIUM', 'low', true]) {
            const invalid = createSupabaseAnalysisV2AiPolicyStore({
                rpc: vi.fn(async () => ({ data: { ...data, featureFeedMediaResolution }, error: null })),
            });
            await expect(invalid.loadAiRuntimePolicy!(requestId))
                .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: invalid policy response.');
        }
    });

    it('requires all 14 distinct stored profiles when the Standard replay has been marked', async () => {
        const profile = (index: number) => {
            const suffix = index.toString(16);
            return {
                candidateId: 'candidate:' + suffix.padStart(40, '0'),
                accountId: 'account:' + suffix.padStart(64, '0'),
                triageOperationKey: 'gender-triage:' + Math.floor(index / 2).toString(16).padStart(64, '0'),
                featureOperationKey: 'feature-analysis:' + suffix.padStart(64, '0'),
            };
        };
        const retainedStandard1053Profiles = Array.from({ length: 14 }, (_, index) => profile(index));
        const data = {
            snapshot: { pipeline: 'v2', aiStage: 'ai-stage-policy-v2.11' },
            followupOutputHeadroom: false,
            retainedStandard1053Profiles,
        };
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data, error: null })
            .mockResolvedValueOnce({ data: { ...data, retainedStandard1053Profiles: null }, error: null })
            .mockResolvedValueOnce({ data: { ...data, retainedStandard1053Profiles: [...retainedStandard1053Profiles.slice(0, 13), profile(0)] }, error: null });
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });
        await expect(store.loadAiRuntimePolicy!(requestId)).resolves.toEqual(data);
        await expect(store.loadAiRuntimePolicy!(requestId)).rejects.toThrow('invalid policy response');
        await expect(store.loadAiRuntimePolicy!(requestId)).rejects.toThrow('invalid policy response');
    });

    it('fails closed if the runtime reader is unavailable', async () => {
        const store = createSupabaseAnalysisV2AiPolicyStore({
            rpc: vi.fn(async () => ({ data: null, error: { code: 'PGRST202' } })),
        });
        await expect(store.loadAiRuntimePolicy!(requestId)).rejects.toThrow('policy load failed (PGRST202)');
    });

    it('rejects invalid input and malformed policy values without leaking database details', async () => {
        const rpc = vi.fn(async () => ({ data: 'invalid policy value', error: null }));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });

        await expect(store.loadAiStagePolicyVersion('not-a-uuid'))
            .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_VALIDATION_ERROR');
        expect(rpc).not.toHaveBeenCalled();
        await expect(store.loadAiStagePolicyVersion(requestId))
            .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR');
    });

    it.each([64, 65, 128])(
        'accepts persisted policy versions at canonical length %i',
        async length => {
            const value = `v${'a'.repeat(length - 1)}`;
            const store = createSupabaseAnalysisV2AiPolicyStore({
                rpc: vi.fn(async () => ({ data: value, error: null })),
            });
            await expect(store.loadAiStagePolicyVersion(requestId)).resolves.toBe(value);
        },
    );

    it('rejects a persisted policy version at length 129', async () => {
        const store = createSupabaseAnalysisV2AiPolicyStore({
            rpc: vi.fn(async () => ({
                data: `v${'a'.repeat(128)}`,
                error: null,
            })),
        });
        await expect(store.loadAiStagePolicyVersion(requestId))
            .rejects.toThrow('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR');
    });

    it('maps an absent V2 request to null and sanitizes RPC failures', async () => {
        const rpc = vi.fn()
            .mockResolvedValueOnce({ data: null, error: null })
            .mockResolvedValueOnce({
                data: null,
                error: { code: 'XX999', message: 'secret database detail' },
            })
            .mockRejectedValueOnce(new Error('secret transport detail'));
        const store = createSupabaseAnalysisV2AiPolicyStore({ rpc });

        await expect(store.loadAiStagePolicyVersion(requestId)).resolves.toBeNull();
        const failure = store.loadAiStagePolicyVersion(requestId);
        await expect(failure).rejects.toThrow(
            'ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: policy load failed (XX999).'
        );
        await expect(failure).rejects.not.toThrow(
            'secret database detail'
        );

        const transportFailure = store.loadAiStagePolicyVersion(requestId);
        await expect(transportFailure).rejects.toThrow(
            'ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: policy load failed (transport).'
        );
        await expect(transportFailure).rejects.not.toThrow('secret transport detail');
    });
});
