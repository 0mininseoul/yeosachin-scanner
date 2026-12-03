import {
    createPaidCouponProfileMediaRecovery,
    createPaidVertexIncidentProfileMediaRecovery,
    createRetainedBasicProfileRecovery,
} from './v2-paid-coupon-media-recovery';
import { makeApifyInteractionAdapter } from '@/lib/services/instagram/providers/apify-interactions';
import {
    selectAnalysisV2ApifyCredentialSlot,
    selectApifyApiToken,
} from '@/lib/services/instagram/providers/apify-relationship';
import { createDurableAnalysisV2AiStageRuntime } from './v2-ai-stage-runtime';
import {
    createAnalysisV2AiScoringExecutorRegistry,
    type AnalysisV2AiScoringExecutorDependencies,
} from './v2-ai-scoring-executors';
import {
    createAnalysisV2MediaNormalizer,
    createAnalysisV2ProfileBatchReadModel,
    createAnalysisV2RelationshipEvidenceReadModel,
    createAnalysisV2ReverseLikeCollector,
    createAnalysisV2TargetProfileReadModel,
} from './v2-ai-scoring-runtime-deps';
import { analysisV2AiScoringStageStore } from './v2-ai-scoring-stage-store';
import { createConfiguredAnalysisV2MediaArtifactStore } from './v2-media-artifact-store';
import { createConfiguredAnalysisV2SourceMediaArchiveStore } from './v2-source-media-archive';
import { analysisV2ResultStore } from './v2-result-store';
import {
    captureResultImageSources,
} from '@/lib/services/media/result-image-capture';
import {
    createResultImageRegistry,
} from '@/lib/services/media/result-image-registry';
import {
    createResultImageR2Writer,
    loadResultImageR2Config,
} from '@/lib/services/media/r2-result-image-store';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { createAnalysisV2RevenueFinalQualityGate } from './revenue-final-quality-gate';
import { createAnalysisV2RevenueResolverCapacity } from './revenue-resolver-capacity';
import { enqueueAnalysisOrderAuditBundle } from './order-audit-bundle';
import { createDevStandardEvalCapture } from '@/lib/services/dev-ui/standard-eval-capture';
import { isPaidWorkerService } from './paid-worker-service';

export type AnalysisV2ProductionEnvironment = Record<string, string | undefined>;

const PAID_V211_NARRATIVE_OUTPUT_TOKENS = 12_288;
// Keep this cutoff fixed across worker releases so a retry uses the same operation key.
const PAID_V211_NARRATIVE_OUTPUT_ROLLOUT_MS = Date.parse('2026-12-02T21:10:00Z');
const PAID_V211_NARRATIVE_COMPOSITION_ROLLOUT_MS = Date.parse('2026-12-03T18:30:00Z');

function createProductionResultImageCapture(
    env: AnalysisV2ProductionEnvironment
): AnalysisV2AiScoringExecutorDependencies['resultImages'] {
    const enabled = env.ANALYSIS_V2_RESULT_IMAGES_ENABLED?.trim()
        ?? 'false';
    if (enabled === 'false') return undefined;
    if (enabled !== 'true') {
        throw new Error('ANALYSIS_V2_RESULT_IMAGE_CONFIG_ERROR');
    }
    const hmacSecret =
        env.ANALYSIS_V2_RESULT_IMAGE_OBJECT_HMAC_SECRET?.trim();
    if (!hmacSecret || hmacSecret.length < 32) {
        throw new Error('ANALYSIS_V2_RESULT_IMAGE_CONFIG_ERROR');
    }
    const registry = createResultImageRegistry(supabaseAdmin);
    const store = createResultImageR2Writer(
        loadResultImageR2Config(env)
    );
    return {
        async capture(input) {
            return captureResultImageSources({
                ...input,
                registry,
                store,
                hmacSecret,
            });
        },
    };
}

/**
 * Builds production AI/scoring executors only when the worker asks for them. This keeps module
 * import side-effect free while making a missing private bucket or selected Apify token fail fast.
 */
/**
 * Kept as a named factory so production wiring is directly testable: strict
 * primary/final stages must never accidentally omit their fail-closed durable
 * quality dependencies while the ordinary registry remains dependency-free on
 * its marker-free paths.
 */
export function createProductionAnalysisV2AiScoringExecutorDependencies(
    env: AnalysisV2ProductionEnvironment = process.env
): AnalysisV2AiScoringExecutorDependencies {
    const paidWorker = isPaidWorkerService(env) && env.ANALYSIS_WORKLOAD_ROLE === 'paid';
    const credentialSlot = selectAnalysisV2ApifyCredentialSlot(env);
    selectApifyApiToken(env, credentialSlot);
    const mediaStore = createConfiguredAnalysisV2MediaArtifactStore(env);
    const sourceMediaArchive = createConfiguredAnalysisV2SourceMediaArchiveStore(env);
    const dependencies: AnalysisV2AiScoringExecutorDependencies = {
        profileBatches: createAnalysisV2ProfileBatchReadModel(),
        evidence: createAnalysisV2RelationshipEvidenceReadModel(),
        targetProfiles: createAnalysisV2TargetProfileReadModel(),
        stageStore: analysisV2AiScoringStageStore,
        resultStore: analysisV2ResultStore,
        orderAuditBundle: {
            enqueue: async requestId => {
                await enqueueAnalysisOrderAuditBundle(supabaseAdmin, requestId);
            },
        },
        resultImages: createProductionResultImageCapture(env),
        mediaStore,
        sourceMediaArchive,
        paidCouponMediaRecovery: createPaidCouponProfileMediaRecovery(env, sourceMediaArchive),
        devStandardEvalCapture: createDevStandardEvalCapture(env),
        ai: createDurableAnalysisV2AiStageRuntime(),
        reverseLikes: createAnalysisV2ReverseLikeCollector({
            adapter: makeApifyInteractionAdapter({ env }),
            env,
        }),
        normalizeMedia: createAnalysisV2MediaNormalizer(),
        ...(paidWorker ? {
            paidVertexIncidentMediaRecovery: createPaidVertexIncidentProfileMediaRecovery(sourceMediaArchive),
            retainedBasicProfileRecovery: createRetainedBasicProfileRecovery(sourceMediaArchive),
            async isAutomaticPaidOrder(requestId: string) {
                const { count, error } = await supabaseAdmin.from('earlybird_orders')
                    .select('id', { count: 'exact', head: true })
                    .eq('result_request_id', requestId)
                    .eq('status', 'analysis_in_progress')
                    .eq('disclosure_version', 'earlybird-auto-email-v4')
                    .not('paid_at', 'is', null)
                    .not('payment_id', 'is', null);
                if (error || count === null) {
                    throw new Error('ANALYSIS_V2_AI_SCORING_STAGE_PERSISTENCE_ERROR');
                }
                return count > 0;
            },
            async loadNarrativeRelease(requestId: string) {
                const { data, error } = await supabaseAdmin.from('analysis_requests')
                    .select('created_at').eq('id', requestId).single();
                const createdAt = typeof data?.created_at === 'string' ? Date.parse(data.created_at) : NaN;
                if (error || !Number.isFinite(createdAt)) {
                    throw new Error('ANALYSIS_V2_AI_STAGE_POLICY_PERSISTENCE_ERROR: narrative rollout lookup failed.');
                }
                // The limit is part of the durable attempt identity. All deliveries of
                // a previously created request must keep its historical limit.
                return {
                    maxOutputTokens: createdAt >= PAID_V211_NARRATIVE_OUTPUT_ROLLOUT_MS
                        ? PAID_V211_NARRATIVE_OUTPUT_TOKENS : undefined,
                    varyComposition: createdAt >= PAID_V211_NARRATIVE_COMPOSITION_ROLLOUT_MS,
                };
            },
        } : {}),
        revenueFinalQualityGate: createAnalysisV2RevenueFinalQualityGate(),
        revenueResolverCapacity: createAnalysisV2RevenueResolverCapacity(),
    };
    return dependencies;
}

export function createProductionAnalysisV2AiScoringExecutorRegistry(
    env: AnalysisV2ProductionEnvironment = process.env
) {
    return createAnalysisV2AiScoringExecutorRegistry(
        createProductionAnalysisV2AiScoringExecutorDependencies(env),
    );
}
