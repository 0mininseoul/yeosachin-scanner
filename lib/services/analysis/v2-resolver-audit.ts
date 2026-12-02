import { z } from 'zod';
import { MAX_FEATURE_FEED_MEDIA, type SelectedAnalysisMedia } from '@/lib/domain/analysis/media-policy';
import type { InstagramProfile } from '@/lib/types/instagram';

const count = z.number().int().min(0).max(2_000_000_000);
const reason = z.enum([
    'disabled', 'profile_unavailable', 'private_profile', 'triage_media_unavailable',
    'feature_media_unavailable', 'triage_response_unavailable', 'feature_response_unavailable',
    'already_verified', 'official_or_group', 'uncertain_or_absent', 'insufficient_media',
    'capacity_skipped', 'deferred_to_final_pass', 'dispatch_interrupted',
]);

export const resolverAuditSchema = z.object({
    skipReason: reason.nullable(),
    reportedPosts: count.nullable(),
    returnedPosts: count.nullable(),
    selectedFeedImages: count.max(MAX_FEATURE_FEED_MEDIA),
    usableFeedImages: count.max(MAX_FEATURE_FEED_MEDIA),
}).strict().refine(row => row.usableFeedImages <= row.selectedFeedImages);
export type ResolverAudit = z.infer<typeof resolverAuditSchema>;

export function resolverAudit(
    profile: Pick<InstagramProfile, 'postsCount' | 'returnedPostCount'> | null,
    selected: readonly Pick<SelectedAnalysisMedia, 'role'>[],
    usable: readonly { kind: 'profile' | 'feed' }[],
): ResolverAudit {
    return {
        skipReason: null,
        reportedPosts: profile?.postsCount ?? null,
        returnedPosts: profile?.returnedPostCount ?? null,
        selectedFeedImages: selected.filter(item => item.role !== 'profile').length,
        usableFeedImages: usable.filter(item => item.kind === 'feed').length,
    };
}
