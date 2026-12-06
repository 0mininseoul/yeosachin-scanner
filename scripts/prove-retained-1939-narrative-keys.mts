import { createHash } from 'node:crypto';
import { z } from 'zod';
import { buildCarouselCaptionPolicy } from '@/lib/domain/analysis/carousel-caption-policy';
import { selectAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import {
    createHighRiskNarrativeResultIdentity,
    featureAnalysisResultSchema,
} from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2CandidateId, narrativeInput } from '@/lib/services/analysis/v2-ai-scoring-executors';
import { analysisV2CheckpointProfileSchema } from '@/lib/services/analysis/v2-profile-fetch-store';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const caseSchema = z.object({
    target: analysisV2CheckpointProfileSchema,
    sourceTargetEvidenceHash: digest,
    oldOperationDigests: z.array(digest).length(2),
    candidates: z.array(z.object({
        profile: analysisV2CheckpointProfileSchema,
        feature: featureAnalysisResultSchema,
        images: z.array(z.object({ selectionId: z.string(), normalizedJpegBase64: z.string() }).strict()).min(1).max(11),
        reverseStatus: z.enum(['observed', 'observed_not_found', 'not_collected']),
    }).strict()).length(2),
}).strict();

function hash(value: string) {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function verifyRetained1939NarrativeKeys(raw: unknown) {
    const input = caseSchema.parse(raw);
    const { target, candidates, oldOperationDigests } = input;
    if (target.isPrivate || target.postsCount !== 0 || target.latestPosts?.length
        || candidates[0]!.profile.username === candidates[1]!.profile.username
        || new Set(oldOperationDigests).size !== 2) throw new Error('Narrative proof scope changed');
    const source: Parameters<typeof narrativeInput>[0]['targetEvidence']['likerSource'] = { status: 'not_applicable', coverage: [] };
    const targetEvidence = { manifest: { resultHash: input.sourceTargetEvidenceHash }, rows: [],
        likerSource: source, commentSource: source };
    const rows = candidates.map(({ profile, feature, images, reverseStatus }, index) => {
        if (profile.isPrivate || images.length !== feature.analyzedSelectionIds.length
            || images.some((image, i) => image.selectionId !== feature.analyzedSelectionIds[i])) {
            throw new Error('Narrative media scope changed');
        }
        const selected = selectAnalysisMedia({
            profile: profile.profilePicUrl ? { id: profile.username, imageUrl: profile.profilePicUrl } : undefined,
            posts: profile.latestPosts ?? [],
        }, { carouselDiversity: true });
        const bySelection = new Map(selected.feature.media.map(media => [media.selectionId, media]));
        const media = images.map(image => {
            const match = bySelection.get(image.selectionId);
            const bytes = Buffer.from(image.normalizedJpegBase64, 'base64');
            if (!match || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.toString('base64') !== image.normalizedJpegBase64) {
                throw new Error('Narrative image unavailable');
            }
            return { ...image, kind: match.role === 'profile' ? 'profile' as const : 'feed' as const,
                ...(match.postId ? { postId: match.postId } : {}) };
        });
        const captionSources = { profile, featureSelections: selected.feature.media,
            partnerSelections: selected.partnerSafetyContactSheetCandidates.media };
        const captions = buildCarouselCaptionPolicy({ ...captionSources, targetUsername: profile.username })
            .featureCaptions.filter(caption => images.some(image => image.selectionId === caption.selectionId));
        const subject = analysisV2CandidateId(profile.username);
        const exactInput = narrativeInput({
            targetUsername: target.username, targetFullName: target.fullName ?? null, media, targetPosts: [], targetEvidence,
            outcome: { candidateId: subject, instagramId: profile.username, profile, feature, captions },
            carouselCaptionDossier: buildCarouselCaptionPolicy({ ...captionSources, targetUsername: target.username }).dossier,
            reverse: reverseStatus === 'not_collected' ? undefined
                : { status: reverseStatus },
        });
        const identity = (version: 'v2' | 'v4', maxOutputTokens: number, profileFirst: boolean) =>
            createHighRiskNarrativeResultIdentity(exactInput, 'ai-stage-policy-v2.11', {
                interactionSummary: true, interactionSummaryVersion: version,
                interactionSummaryProfileFirst: profileFirst, maxOutputTokens, escalationReason: 'high_value',
            });
        const old = identity('v2', 8192, false);
        const current = identity('v4', 12288, index === 1);
        if (oldOperationDigests.includes(hash(current.operationKey)) || current.operationKey === old.operationKey) {
            throw new Error('Previous operation cannot be reused for a billable request');
        }
        return { slot: index + 1, images: images.length, oldRejectedKeyMatches: oldOperationDigests.includes(hash(old.operationKey)),
            operationKey: current.operationKey, inputHash: current.inputHash, mediaSnapshotHash: current.mediaSnapshotHash };
    });
    if (rows.filter(row => row.oldRejectedKeyMatches).length !== 1
        || rows[0]!.operationKey === rows[1]!.operationKey) throw new Error('Narrative comparison has drifted');
    return rows;
}
