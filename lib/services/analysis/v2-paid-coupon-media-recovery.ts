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
import { profileMediaInputSchema, restoreProfileMedia } from './v2-profile-media-inputs';

type RecoveryMediaStage = 'triage' | 'feature_remainder';
type RecoveryMediaReader = (
    candidateId: string, stage: RecoveryMediaStage, selected: readonly SelectedAnalysisMedia[],
) => Promise<ReadonlyMap<string, Buffer>>;
type OriginalProfileMediaReader = (
    candidateId: string, stage: RecoveryMediaStage, selected: readonly SelectedAnalysisMedia[],
) => Promise<Awaited<ReturnType<typeof restoreProfileMedia>> | null>;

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
            return createRecoveryReader(sourceArchive, sourceRequestId, revisions);
        },
    };
}

export function createRecoveryReader(
    sourceArchive: AnalysisV2SourceMediaArchiveStore,
    sourceRequestId: string,
    revisions: z.infer<typeof manifest>,
    requireMatchingSelection = false,
): RecoveryMediaReader {
    return async (candidateId, stage, selected) => {
        const byKey = new Map(selected.map(image => [analysisV2MediaArtifactKey(image.selectionId), image.selectionId]));
        const bytes = new Map<string, Buffer>();
        const conflicts = new Set<string>();
        for (const entry of revisions) {
            if (entry.candidateId !== candidateId || entry.stage !== stage) continue;
            const ids = entry.artifactKeys.map(key => byKey.get(key));
            if (!ids.every(id => id !== undefined)) {
                if (requireMatchingSelection) throw new Error('PAID_VERTEX_INCIDENT_MEDIA_SELECTION_DRIFT');
                continue;
            }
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
        if (requireMatchingSelection && conflicts.size > 0) {
            throw new Error('PAID_VERTEX_INCIDENT_MEDIA_SELECTION_DRIFT');
        }
        for (const selectionId of conflicts) bytes.delete(selectionId);
        return bytes;
    };
}

const incidentMedia = z.object({
    sourceRequestId: z.string().uuid(),
    revisions: manifest,
    triage: z.array(z.object({
        accountId: z.string().regex(/^account:[a-f0-9]{64}$/),
        operationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/),
        artifactKeys: z.array(digest).min(1).max(11),
    }).strict()).max(120),
    profileResolverKeys: z.array(z.object({
        candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
        operationKey: z.string().regex(/^gender-resolution:[a-f0-9]{64}$/),
        hasResult: z.boolean(),
    }).strict()).max(30).optional(),
    freshProfileResolverCandidates: z.array(z.object({
        candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
        operationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/).nullable(),
    }).strict()).max(30).optional(),
    originalMediaInputs: z.array(z.object({
        candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
        input: profileMediaInputSchema,
    }).strict()).max(60).optional(),
    retainedFeatureOperations: z.record(z.string().regex(/^candidate:[a-f0-9]{40}$/),
        z.string().regex(/^feature-analysis:[a-f0-9]{64}$/).nullable()).optional(),
    retainedSignedFemaleMedia: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).max(30).optional(),
    retainedManualMaleWithoutModel: z.string().regex(/^candidate:[a-f0-9]{40}$/).optional(),
    retainedUnavailableCandidates: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).max(30).optional(),
    retainedFeatureCorrection: z.object({
        candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
        operationKey: z.string().regex(/^feature-analysis:[a-f0-9]{64}$/),
    }).strict().optional(),
}).strict();

export type RetainedProfileResolverKey = NonNullable<z.infer<typeof incidentMedia>['profileResolverKeys']>[number];

function retainedTriageMappings(
    revisions: z.infer<typeof manifest>, triage: z.infer<typeof incidentMedia>['triage'],
) {
    const acceptedOperations = new Map<string, string>();
    const acceptedAccountsByCandidate = new Map<string, string>();
    for (const entry of triage) {
        const matches = revisions.filter(revision => revision.stage === 'triage'
            && revision.artifactKeys.length === entry.artifactKeys.length
            && revision.artifactKeys.every((key, index) => key === entry.artifactKeys[index]));
        if (matches.length !== 1 || acceptedOperations.has(entry.accountId)
            || acceptedAccountsByCandidate.has(matches[0]!.candidateId)) {
            throw new Error('PAID_VERTEX_INCIDENT_TRIAGE_SOURCE_UNAVAILABLE');
        }
        acceptedOperations.set(entry.accountId, entry.operationKey);
        acceptedAccountsByCandidate.set(matches[0]!.candidateId, entry.accountId);
    }
    return { acceptedOperations, acceptedAccountsByCandidate };
}

const retainedBasicProfileMedia = z.object({
    revisions: manifest.length(19),
    triage: incidentMedia.shape.triage.length(11),
    featureOperations: z.array(z.string().regex(/^feature-analysis:[a-f0-9]{64}$/)).length(10),
    resolverOperations: z.array(z.string().regex(/^gender-resolution:[a-f0-9]{64}$/)).length(2),
}).strict();

const continuedBasicProfileMedia = z.object({
    continuation: z.literal(true),
    revisions: manifest,
    triage: incidentMedia.shape.triage,
    featureOperations: z.array(z.string().regex(/^feature-analysis:[a-f0-9]{64}$/)).max(25),
    resolverOperations: z.array(z.string().regex(/^gender-resolution:[a-f0-9]{64}$/)).max(7),
    virginCandidates: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).min(1).max(30),
    unavailableCandidates: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).max(28).optional(),
    legacyBundleRepairs: z.array(digest).max(5).optional(),
}).strict();

// The verified successor contains a complete protected batch. Keep the existing
// continuation schema intact for every other order.
const basic010351ProfileMedia = continuedBasicProfileMedia.extend({
    scope: z.literal('paid-basic-010351'),
    virginCandidates: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).max(30),
    unavailableCandidates: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).max(29),
}).strict();

// The Standard successor keeps its full public denominator while protecting the old final batch.
const standard005408ProfileMedia = basic010351ProfileMedia.extend({
    scope: z.literal('paid-standard-005408'),
    revisions: manifest.length(0),
    triage: incidentMedia.shape.triage.length(0),
    featureOperations: z.tuple([]),
    resolverOperations: z.tuple([]),
    unavailableCandidates: z.array(z.string().regex(/^candidate:[a-f0-9]{40}$/)).max(4),
}).strict();

// This exact recovery has one retained candidate without enough media in its
// final batch. Keep the legacy continuation's nonempty first-call requirement.
const basic142023UnavailableBatch = continuedBasicProfileMedia.extend({
    scope: z.literal('paid-basic-142023'),
    revisions: manifest.length(0),
    triage: incidentMedia.shape.triage.length(0),
    featureOperations: z.tuple([]),
    resolverOperations: z.tuple([]),
    virginCandidates: z.tuple([]),
    unavailableCandidates: z.tuple([z.string().regex(/^candidate:[a-f0-9]{40}$/)]),
    legacyBundleRepairs: z.tuple([]),
}).strict();

export interface RetainedBasicProfileHistory {
    triageOperations: ReadonlyMap<string, string>;
    featureOperations: ReadonlySet<string>;
    resolverOperations: ReadonlySet<string>;
    retainedOnly?: true;
}

export interface RetainedBasicProfileRecovery {
    load(input: { requestId: string; jobKey: string; claimToken: string; jobInputHash: string }): Promise<{
        reader: RecoveryMediaReader;
        history: RetainedBasicProfileHistory;
        acceptedAccountsByCandidate: ReadonlyMap<string, string>;
        virginCandidates?: ReadonlySet<string>;
        unavailableCandidates?: ReadonlySet<string>;
        legacyBundleRepairs?: ReadonlySet<string>;
    } | null>;
}

export function createRetainedBasicProfileRecovery(
    sourceArchive: AnalysisV2SourceMediaArchiveStore,
): RetainedBasicProfileRecovery {
    return {
        async load({ requestId, jobKey, claimToken, jobInputHash }) {
            const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
                'load_paid_basic_profile_1145_recovery', {
                    p_request_id: requestId, p_job_key: jobKey, p_claim_token: claimToken,
                    p_job_input_hash: jobInputHash,
                },
            ));
            if (error) throw new Error('PAID_BASIC_1145_PROFILE_HISTORY_UNAVAILABLE');
            if (data === null) return null;
            const proof = z.union([
                standard005408ProfileMedia, basic010351ProfileMedia, continuedBasicProfileMedia,
                basic142023UnavailableBatch, retainedBasicProfileMedia,
            ]).parse(data);
            if ('scope' in proof && proof.scope === 'paid-standard-005408') {
                const batch = /^track:profile-ai:batch:([0-6])$/.exec(jobKey)?.[1];
                const expectedFirst = [30, 30, 30, 30, 29, 30, 0][Number(batch)];
                const expectedProtected = batch === '6' ? 4 : 0;
                if (proof.virginCandidates.length !== expectedFirst
                    || proof.unavailableCandidates.length !== expectedProtected) {
                    throw new Error('PAID_STANDARD_005408_PROFILE_BATCH_DRIFT');
                }
            }
            if ('scope' in proof && proof.scope === 'paid-basic-142023' && jobKey !== 'track:profile-ai:batch:4') {
                throw new Error('PAID_BASIC_142023_PROFILE_BATCH_DRIFT');
            }
            const { revisions, triage, featureOperations, resolverOperations } = proof;
            const virgin = 'continuation' in proof ? new Set(proof.virginCandidates) : null;
            const unavailable = 'continuation' in proof && proof.unavailableCandidates
                ? new Set(proof.unavailableCandidates) : undefined;
            const repairs = 'continuation' in proof && proof.legacyBundleRepairs
                ? new Set(proof.legacyBundleRepairs) : undefined;
            const { acceptedOperations, acceptedAccountsByCandidate } = retainedTriageMappings(revisions, triage);
            const candidateStages = new Set(revisions.map(row => `${row.candidateId}:${row.stage}`));
            if (candidateStages.size !== revisions.length
                || ('continuation' in proof && (virgin?.size !== proof.virginCandidates.length
                    || proof.virginCandidates.some(candidateId => acceptedAccountsByCandidate.has(candidateId))))
                || ('continuation' in proof && (unavailable?.size !== proof.unavailableCandidates?.length
                    || repairs?.size !== proof.legacyBundleRepairs?.length
                    || [...(unavailable ?? [])].some(id => virgin?.has(id) || acceptedAccountsByCandidate.has(id))))
                || revisions.some(row => !acceptedAccountsByCandidate.has(row.candidateId))
                || new Set(featureOperations).size !== featureOperations.length
                || new Set(resolverOperations).size !== resolverOperations.length) {
                throw new Error('PAID_BASIC_1145_PROFILE_HISTORY_DRIFT');
            }
            return {
                reader: createRecoveryReader(sourceArchive, requestId, revisions, true),
                history: {
                    triageOperations: acceptedOperations,
                    featureOperations: new Set(featureOperations),
                    resolverOperations: new Set(resolverOperations),
                    ...(virgin ? { retainedOnly: true } : {}),
                },
                acceptedAccountsByCandidate,
                ...(virgin ? { virginCandidates: virgin } : {}),
                ...(unavailable ? { unavailableCandidates: unavailable } : {}),
                ...(repairs ? { legacyBundleRepairs: repairs } : {}),
            };
        },
    };
}

export interface PaidVertexIncidentProfileMediaRecovery {
    load(input: { requestId: string; jobKey: string; claimToken: string }): Promise<{
        reader: RecoveryMediaReader;
        acceptedOperations: ReadonlyMap<string, string>;
        acceptedAccountsByCandidate: ReadonlyMap<string, string>;
        profileResolverKeys?: ReadonlyMap<string, RetainedProfileResolverKey>;
        freshProfileResolverCandidates?: ReadonlyMap<string, string | null>;
        restoreOriginalInput?: OriginalProfileMediaReader;
        retainedFeatureOperations?: ReadonlyMap<string, string | null>;
        retainedSignedFemaleMedia?: ReadonlySet<string>;
        retainedUnavailableCandidates?: ReadonlySet<string>;
        retainedFeatureCorrection?: z.infer<typeof incidentMedia>['retainedFeatureCorrection'];
    }>;
}

function originalProfileMediaReader(
    sourceArchive: AnalysisV2SourceMediaArchiveStore, sourceRequestId: string,
    inputs: NonNullable<z.infer<typeof incidentMedia>['originalMediaInputs']>,
    revisions: z.infer<typeof manifest>, acceptedAccounts: ReadonlyMap<string, string>,
): OriginalProfileMediaReader {
    const bySlot = new Map(inputs.map(row => [`${row.candidateId}:${row.input.stage}`, row.input]));
    if (bySlot.size !== inputs.length || [...acceptedAccounts.keys()].some(candidateId => !bySlot.has(`${candidateId}:triage`))) {
        throw new Error('PAID_STANDARD_0109_MEDIA_INPUT_PROOF_UNAVAILABLE');
    }
    return async (candidateId, stage, selected) => {
        const saved = bySlot.get(`${candidateId}:${stage}`);
        if (!saved) {
            if (revisions.some(revision => revision.candidateId === candidateId && revision.stage === stage)) {
                throw new Error('PAID_STANDARD_0109_MEDIA_INPUT_PROOF_UNAVAILABLE');
            }
            return null;
        }
        if (saved.archiveSha256 !== null) {
            const failed = new Set(saved.failures.map(slot => slot.index));
            const keys = selected.filter((_, index) => !failed.has(index))
                .map(image => analysisV2MediaArtifactKey(image.selectionId));
            if (!revisions.some(revision => revision.candidateId === candidateId && revision.stage === stage
                && revision.contentSha256 === saved.archiveSha256 && revision.artifactKeys.length === keys.length
                && revision.artifactKeys.every((key, index) => key === keys[index]))) {
                throw new Error('PAID_STANDARD_0109_MEDIA_INPUT_SELECTION_DRIFT');
            }
        }
        return restoreProfileMedia(saved, selected, candidateId, sourceRequestId, sourceArchive);
    };
}

export function createPaidVertexIncidentProfileMediaRecovery(
    sourceArchive: AnalysisV2SourceMediaArchiveStore,
): PaidVertexIncidentProfileMediaRecovery {
    return {
        async load({ requestId, jobKey, claimToken }) {
            const { data, error } = await retryPostgresAbortedRpc(() => supabaseAdmin.rpc(
                'load_earlybird_vertex_incident_profile_media',
                { p_request_id: requestId, p_job_key: jobKey, p_claim_token: claimToken },
            ));
            if (error) throw new Error('PAID_VERTEX_INCIDENT_MEDIA_PROOF_UNAVAILABLE');
            const { sourceRequestId, revisions, triage, profileResolverKeys, originalMediaInputs,
                freshProfileResolverCandidates, retainedFeatureOperations, retainedSignedFemaleMedia,
                retainedManualMaleWithoutModel, retainedUnavailableCandidates, retainedFeatureCorrection,
            } = incidentMedia.parse(data);
            const { acceptedOperations, acceptedAccountsByCandidate } = retainedTriageMappings(revisions, triage);
            const resolverKeys = profileResolverKeys && new Map(profileResolverKeys.map(entry => [entry.candidateId, entry]));
            if (resolverKeys && resolverKeys.size !== profileResolverKeys!.length) {
                throw new Error('PAID_STANDARD_0109_RESOLVER_KEY_DRIFT');
            }
            const freshResolverCandidates = freshProfileResolverCandidates && new Map(
                freshProfileResolverCandidates.map(row => [row.candidateId, row.operationKey]),
            );
            if (freshProfileResolverCandidates && freshResolverCandidates?.size !== freshProfileResolverCandidates.length) {
                throw new Error('PAID_STANDARD_2345_UNSENT_CANDIDATE_PROOF_DRIFT');
            }
            const retainedFeatures = retainedFeatureOperations && new Map(Object.entries(retainedFeatureOperations));
            const signedWomen = retainedSignedFemaleMedia && new Set(retainedSignedFemaleMedia);
            const unavailableIds = retainedUnavailableCandidates
                ?? (retainedManualMaleWithoutModel ? [retainedManualMaleWithoutModel] : undefined);
            const unavailable = unavailableIds && new Set(unavailableIds);
            if ((retainedManualMaleWithoutModel && retainedUnavailableCandidates)
                || (unavailable && (!retainedFeatures || unavailable.size !== unavailableIds?.length
                    || [...unavailable].some(id => acceptedAccountsByCandidate.has(id) || retainedFeatures.has(id))))) {
                throw new Error('PAID_ARCHIVED_PROFILE_ROSTER_DRIFT');
            }
            if (retainedFeatureCorrection && (
                retainedFeatures?.get(retainedFeatureCorrection.candidateId) !== retainedFeatureCorrection.operationKey
                || !signedWomen?.has(retainedFeatureCorrection.candidateId)
            )) {
                throw new Error('PAID_ARCHIVED_PROFILE_FEATURE_CORRECTION_DRIFT');
            }
            if (Boolean(retainedFeatures) !== Boolean(signedWomen) || (retainedFeatures && (retainedFeatures.size !== acceptedAccountsByCandidate.size
                || [...retainedFeatures.keys()].some(id => !acceptedAccountsByCandidate.has(id))
                || freshResolverCandidates?.size !== 0 || resolverKeys !== undefined
                || signedWomen?.size !== retainedSignedFemaleMedia?.length
                || [...signedWomen!].some(id => !retainedFeatures.get(id))))) {
                throw new Error('PAID_BASIC_1939_MEDIA_SCOPE_DRIFT');
            }
            return {
                reader: createRecoveryReader(sourceArchive, sourceRequestId, revisions, true),
                acceptedOperations,
                acceptedAccountsByCandidate,
                profileResolverKeys: resolverKeys,
                freshProfileResolverCandidates: freshResolverCandidates,
                retainedFeatureOperations: retainedFeatures,
                retainedSignedFemaleMedia: signedWomen,
                retainedUnavailableCandidates: unavailable,
                retainedFeatureCorrection,
                restoreOriginalInput: originalMediaInputs && originalProfileMediaReader(
                    sourceArchive, sourceRequestId, originalMediaInputs, revisions, acceptedAccountsByCandidate,
                ),
            };
        },
    };
}
