import { z } from 'zod';
import type { SelectedAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { retryPostgresAbortedRpc } from '@/lib/supabase/rpc-retry';
import {
    analysisV2MediaArtifactKey,
    createGoogleCloudPrivateMediaObjectClient,
    getAnalysisV2MediaArtifactBucket,
} from './v2-media-artifact-store';
import {
    analysisV2SourceMediaArchiveId,
    analysisV2SourceMediaArchiveObjectName,
    type AnalysisV2SourceMediaArchiveStore,
} from './v2-source-media-archive';

type RecoveryMediaStage = 'triage' | 'feature_remainder';
type RecoveryMediaReader = (
    candidateId: string, stage: RecoveryMediaStage, selected: readonly SelectedAnalysisMedia[],
) => Promise<ReadonlyMap<string, Buffer>>;

export interface PaidCouponProfileMediaRecovery {
    load(input: { requestId: string; jobKey: string; claimToken: string }): Promise<RecoveryMediaReader | null>;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.array(z.object({
    candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
    stage: z.enum(['triage', 'feature_remainder']),
    contentSha256: digest,
    artifactKeys: z.array(digest).min(1).max(11),
}).strict()).max(120);
const MAX_MANIFEST_BYTES = 256_000;

export function createPaidCouponProfileMediaRecovery(
    env: Readonly<Record<string, string | undefined>>,
    sourceArchive: AnalysisV2SourceMediaArchiveStore,
): PaidCouponProfileMediaRecovery | undefined {
    if (env.ANALYSIS_V2_PAID_COUPON_MEDIA_REPLAY !== 'true') return undefined;
    const bucketName = getAnalysisV2MediaArtifactBucket(env);
    if (!bucketName) throw new Error('ANALYSIS_V2_PAID_COUPON_MEDIA_CONFIGURATION_ERROR');
    const objects = createGoogleCloudPrivateMediaObjectClient({ bucketName });
    return {
        async load({ requestId, jobKey, claimToken }) {
            const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
                'get_paid_coupon_profile_image_source_v1',
                { p_request_id: requestId, p_job_key: jobKey, p_claim_token: claimToken },
            ));
            if (error) throw new Error('ANALYSIS_V2_PAID_COUPON_MEDIA_SOURCE_ERROR');
            if (data === null) return null;
            const sourceRequestId = z.string().uuid().parse(data);
            const batch = /^track:profile-ai:batch:(\d+)$/.exec(jobKey)?.[1];
            if (!batch) throw new Error('ANALYSIS_V2_PAID_COUPON_MEDIA_SOURCE_ERROR');
            const index = await objects.readRetained({
                objectName: analysisV2SourceMediaArchiveObjectName({
                    requestId: sourceRequestId, archiveId: `coupon-recovery:profile-batch:${batch}`,
                }),
                maximumBytes: MAX_MANIFEST_BYTES,
            });
            if (!index) throw new Error('ANALYSIS_V2_PAID_COUPON_MEDIA_INDEX_MISSING');
            const revisions = manifest.parse(JSON.parse(index.toString('utf8')));
            return async (candidateId, stage, selected) => {
                const byKey = new Map(selected.map(image => [analysisV2MediaArtifactKey(image.selectionId), image.selectionId]));
                const bytes = new Map<string, Buffer>();
                const conflicts = new Set<string>();
                for (const entry of revisions) {
                    if (entry.candidateId !== candidateId || entry.stage !== stage) continue;
                    const ids = entry.artifactKeys.map(key => byKey.get(key));
                    if (!ids.every(id => id !== undefined)) continue;
                    const bundle = await sourceArchive.loadBundle({
                        requestId: sourceRequestId,
                        archiveId: analysisV2SourceMediaArchiveId({ candidateId, stage }),
                        contentSha256: entry.contentSha256,
                        expectedSelectionIds: ids,
                    });
                    if (!bundle) throw new Error('ANALYSIS_V2_PAID_COUPON_MEDIA_BUNDLE_MISSING');
                    for (const image of bundle) {
                        const previous = bytes.get(image.selectionId);
                        if (previous && !previous.equals(image.normalizedJpeg)) conflicts.add(image.selectionId);
                        bytes.set(image.selectionId, image.normalizedJpeg);
                    }
                }
                for (const selectionId of conflicts) bytes.delete(selectionId);
                return bytes;
            };
        },
    };
}
