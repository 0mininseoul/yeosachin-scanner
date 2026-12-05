import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    profileFetchOutcomeSchema,
    summarizeProfileFetchOutcomes,
    type ProfileFetchOutcome,
} from '@/lib/domain/analysis/profile-fetch-outcome';
import type { InstagramProfile } from '@/lib/types/instagram';
import { INSTAGRAM_MENTION_MAX_COUNT } from '@/lib/services/instagram/username';
import { z } from 'zod';

const MAX_PROFILE_BATCH_SIZE = 30;
const MAX_CHECKPOINT_POSTS = 8;
const MAX_CAROUSEL_MEDIA = 20;
const MAX_URL_LENGTH = 8_192;
const JOB_KEY_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,159}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const PROVIDER_OPERATION_KEY_PATTERN = /^(target-profile|profile-fallback|profile-repair|relationship-followers|relationship-following|target-likers|target-comments|candidate-likers):[a-f0-9]{64}$/;

const usernameSchema = z.string()
    .trim()
    .min(1)
    .max(30)
    .regex(/^[A-Za-z0-9._]+$/)
    .transform(value => value.toLowerCase());
const boundedUrlSchema = z.string()
    .trim()
    .min(1)
    .max(MAX_URL_LENGTH)
    .regex(/^https?:\/\/[^\s]+$/i);
const boundedCountSchema = z.number().int().min(0).max(2_000_000_000);
const boundedMediaIdSchema = z.string().trim().min(1).max(255);

export const analysisV2CheckpointMediaItemSchema = z.object({
    id: boundedMediaIdSchema.optional(),
    type: z.enum(['image', 'video', 'reel']),
    caption: z.string().max(2_200).optional(),
    imageUrl: boundedUrlSchema.optional(),
    thumbnailUrl: boundedUrlSchema.optional(),
    videoUrl: boundedUrlSchema.optional(),
}).strict().superRefine((value, context) => {
    if (!value.imageUrl && !value.thumbnailUrl && !value.videoUrl) {
        context.addIssue({
            code: 'custom',
            message: 'A checkpoint media item needs at least one bounded media URL.',
        });
    }
});

export const analysisV2CheckpointPostSchema = z.object({
    id: boundedMediaIdSchema,
    shortCode: z.string().trim().min(1).max(100),
    caption: z.string().max(2_200).optional(),
    hashtags: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
    imageUrl: boundedUrlSchema.optional(),
    thumbnailUrl: boundedUrlSchema.optional(),
    videoUrl: boundedUrlSchema.optional(),
    type: z.enum(['image', 'video', 'carousel', 'reel']),
    mediaItems: z.array(analysisV2CheckpointMediaItemSchema)
        .max(MAX_CAROUSEL_MEDIA)
        .optional(),
    declaredMediaCount: z.number().int().min(1).max(MAX_CAROUSEL_MEDIA).optional(),
    childrenComplete: z.boolean().optional(),
    likesCount: boundedCountSchema,
    commentsCount: boundedCountSchema,
    likesCountHidden: z.literal(true).optional(),
    commentsCountHidden: z.literal(true).optional(),
    timestamp: z.string().datetime({ offset: true }),
    taggedUsers: z.array(usernameSchema).max(50),
    mentionedUsers: z.array(usernameSchema).max(INSTAGRAM_MENTION_MAX_COUNT),
}).strict().superRefine((value, context) => {
    if (value.type !== 'carousel' && (
        value.mediaItems !== undefined
        || value.declaredMediaCount !== undefined
        || value.childrenComplete !== undefined
    )) {
        context.addIssue({
            code: 'custom',
            message: 'Only carousel posts may persist child coverage metadata.',
        });
    }
    if (value.childrenComplete === true && (
        value.declaredMediaCount === undefined
        || value.mediaItems?.length !== value.declaredMediaCount
    )) {
        context.addIssue({
            code: 'custom',
            message: 'Complete carousel metadata must account for every declared child.',
        });
    }
});

const checkpointProfileBase = z.object({
    username: usernameSchema,
    fullName: z.string().max(150).optional(),
    bio: z.string().max(2_200).optional(),
    externalUrl: boundedUrlSchema.optional(),
    profilePicUrl: boundedUrlSchema.optional(),
    profilePicUrlHD: boundedUrlSchema.optional(),
    followersCount: boundedCountSchema,
    followingCount: boundedCountSchema,
    postsCount: boundedCountSchema,
    returnedPostCount: boundedCountSchema.optional(),
    isPrivate: z.boolean(),
    isVerified: z.boolean(),
});

const inputProfileSchema = checkpointProfileBase.extend({
    latestPosts: z.array(analysisV2CheckpointPostSchema).max(20).optional(),
}).strict();

export const analysisV2CheckpointProfileSchema = checkpointProfileBase.extend({
    latestPosts: z.array(analysisV2CheckpointPostSchema).max(MAX_CHECKPOINT_POSTS).optional(),
}).strict();

export type AnalysisV2CheckpointProfile = z.infer<
    typeof analysisV2CheckpointProfileSchema
>;

const successResultSchema = z.object({
    outcome: profileFetchOutcomeSchema.and(z.object({ status: z.literal('success') })),
    profile: analysisV2CheckpointProfileSchema,
}).strict();
const unavailableResultSchema = z.object({
    outcome: profileFetchOutcomeSchema.and(z.object({ status: z.literal('unavailable') })),
}).strict();
const failedResultSchema = z.object({
    outcome: profileFetchOutcomeSchema.and(z.object({ status: z.literal('failed') })),
}).strict();

export const analysisV2CheckpointResultSchema = z.union([
    successResultSchema,
    unavailableResultSchema,
    failedResultSchema,
]).superRefine((value, context) => {
    if (
        value.outcome.status === 'success'
        && (
            !('profile' in value)
            || value.profile.username !== value.outcome.requestedUsername
        )
    ) {
        context.addIssue({
            code: 'custom',
            message: 'Checkpoint profile username must match its requested username.',
        });
    }
});

export type AnalysisV2CheckpointResult = z.infer<
    typeof analysisV2CheckpointResultSchema
>;

export const analysisV2ProfileFetchResumeSchema = z.object({
    requestId: z.string().regex(UUID_PATTERN),
    jobKey: z.string().regex(JOB_KEY_PATTERN),
    requestedUsernames: z.array(usernameSchema).min(1).max(MAX_PROFILE_BATCH_SIZE),
    frozenUnresolvedUsernames: z.array(usernameSchema).max(MAX_PROFILE_BATCH_SIZE),
    primaryResults: z.array(analysisV2CheckpointResultSchema)
        .min(1)
        .max(MAX_PROFILE_BATCH_SIZE),
    fallbackResults: z.array(analysisV2CheckpointResultSchema)
        .max(MAX_PROFILE_BATCH_SIZE),
    repairResults: z.array(analysisV2CheckpointResultSchema)
        .max(MAX_PROFILE_BATCH_SIZE)
        .default([]),
    primaryCapturedAt: z.string().datetime({ offset: true }),
    fallbackCapturedAt: z.string().datetime({ offset: true }).nullable(),
    repairUsernames: z.array(usernameSchema)
        .max(MAX_PROFILE_BATCH_SIZE)
        .nullable()
        .default(null),
    repairCapturedAt: z.string().datetime({ offset: true }).nullable().default(null),
}).strict().superRefine((value, context) => {
    try {
        validateResumeSets(value);
    } catch (error) {
        context.addIssue({
            code: 'custom',
            message: error instanceof Error ? error.message : 'Invalid checkpoint resume set.',
        });
    }
});

export type AnalysisV2ProfileFetchResume = z.infer<
    typeof analysisV2ProfileFetchResumeSchema
>;

export interface AnalysisV2ProfileAttemptResultInput {
    outcome: ProfileFetchOutcome;
    profile?: InstagramProfile;
}

export interface AnalysisV2ProfileFetchCheckpointIdentity {
    requestId: string;
    jobKey: string;
    claimToken: string;
    jobInputHash: string;
}

export type AnalysisV2FreshApifyAdmission =
    | 'strict_test_entitlement'
    | 'paid_earlybird';

export interface AnalysisV2ProfileFetchCheckpointStore {
    checkpointPrimary(input: AnalysisV2ProfileFetchCheckpointIdentity & {
        requestedUsernames: readonly string[];
        results: readonly AnalysisV2ProfileAttemptResultInput[];
    }): Promise<AnalysisV2ProfileFetchResume>;
    checkpointFreshApify(input: AnalysisV2ProfileFetchCheckpointIdentity & {
        requestedUsernames: readonly string[];
        results: readonly AnalysisV2ProfileAttemptResultInput[];
        operationKey: string;
        providerInputHash: string;
        /** Omitted keeps the historical strict test-entitlement admission. */
        freshAdmission?: AnalysisV2FreshApifyAdmission;
    }): Promise<AnalysisV2ProfileFetchResume>;
    checkpointFallback(input: AnalysisV2ProfileFetchCheckpointIdentity & {
        results: readonly AnalysisV2ProfileAttemptResultInput[];
    }): Promise<AnalysisV2ProfileFetchResume>;
    checkpointRepair(input: AnalysisV2ProfileFetchCheckpointIdentity & {
        results: readonly AnalysisV2ProfileAttemptResultInput[];
    }): Promise<AnalysisV2ProfileFetchResume>;
    load(input: AnalysisV2ProfileFetchCheckpointIdentity):
        Promise<AnalysisV2ProfileFetchResume | null>;
    /**
     * Re-admits an exact paid direct-fresh checkpoint after a job claim rotates.
     * Optional keeps in-memory/test stores source-compatible; production uses
     * the fenced RPC whenever the executor has a paid Earlybird request.
     */
    loadFreshApifyRetry?(input: AnalysisV2ProfileFetchCheckpointIdentity & {
        operationKey: string;
        providerInputHash: string;
    }): Promise<AnalysisV2ProfileFetchResume | null>;
    purgeTerminal(requestId: string): Promise<number>;
}

interface RpcError {
    code?: string;
    message?: string;
}

interface RpcResult {
    data: unknown;
    error: RpcError | null;
}

export interface AnalysisV2ProfileFetchSupabaseClient {
    rpc(name: string, params: Record<string, unknown>): PromiseLike<RpcResult>;
}

export const ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES = Object.freeze({
    batchTable: 'analysis_v2_profile_fetch_batches',
    outcomeTable: 'analysis_v2_profile_fetch_outcomes',
    primaryRpc: 'checkpoint_analysis_v2_profile_primary',
    freshApifyRpc: 'checkpoint_analysis_v2_profile_fresh_apify_v1',
    freshApifyEarlybirdRpc: 'checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1',
    fallbackRpc: 'checkpoint_analysis_v2_profile_fallback',
    repairRpc: 'checkpoint_analysis_v2_profile_repair',
    loadRpc: 'load_analysis_v2_profile_fetch_checkpoint',
    loadFreshApifyRetryRpc: 'load_analysis_v2_profile_fetch_checkpoint_for_retry',
    purgeRpc: 'purge_analysis_v2_profile_fetch_checkpoints',
});

function canonicalRequestedUsernames(usernames: readonly string[]): string[] {
    const parsed = z.array(usernameSchema)
        .min(1)
        .max(MAX_PROFILE_BATCH_SIZE)
        .parse(usernames);
    if (new Set(parsed).size !== parsed.length) {
        throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: duplicate requested username.');
    }
    return parsed;
}

export function canonicalProfile(profile: InstagramProfile): AnalysisV2CheckpointProfile {
    const parsed = inputProfileSchema.safeParse(profile);
    if (!parsed.success) {
        throw new Error(
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: profile evidence is incomplete or invalid.'
        );
    }
    const postIds = parsed.data.latestPosts?.map(post => post.id) ?? [];
    if (new Set(postIds).size !== postIds.length) {
        throw new Error(
            'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: duplicate profile post id.'
        );
    }
    const latestPosts = parsed.data.latestPosts === undefined
        ? undefined
        : [...parsed.data.latestPosts]
            .sort((left, right) => (
                Date.parse(right.timestamp) - Date.parse(left.timestamp)
                || left.id.localeCompare(right.id)
            ))
            .slice(0, MAX_CHECKPOINT_POSTS);
    return analysisV2CheckpointProfileSchema.parse({
        ...parsed.data,
        ...(latestPosts === undefined ? {} : { latestPosts }),
    });
}

function canonicalResults(
    requestedUsernames: readonly string[],
    inputResults: readonly AnalysisV2ProfileAttemptResultInput[],
    allowedSources: readonly ProfileFetchOutcome['source'][]
): AnalysisV2CheckpointResult[] {
    const outcomes = inputResults.map(result => profileFetchOutcomeSchema.parse(result.outcome));
    summarizeProfileFetchOutcomes(requestedUsernames, outcomes);
    const allowed = new Set(allowedSources);
    const byUsername = new Map(inputResults.map(result => [
        profileFetchOutcomeSchema.parse(result.outcome).requestedUsername,
        result,
    ]));

    return requestedUsernames.map((username) => {
        const input = byUsername.get(username);
        if (!input) {
            throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: missing result.');
        }
        const outcome = profileFetchOutcomeSchema.parse(input.outcome);
        if (!allowed.has(outcome.source)) {
            throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid attempt source.');
        }
        if (outcome.status === 'success') {
            if (!input.profile) {
                throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: success needs a profile.');
            }
            return analysisV2CheckpointResultSchema.parse({
                outcome,
                profile: canonicalProfile(input.profile),
            });
        }
        if (input.profile !== undefined) {
            throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: failed result has a profile.');
        }
        return analysisV2CheckpointResultSchema.parse({ outcome });
    });
}

function databaseOutcomes(results: readonly AnalysisV2CheckpointResult[]): unknown[] {
    return results.map((result) => ({
        username: result.outcome.requestedUsername,
        source: result.outcome.source,
        status: result.outcome.status,
        failure_category: result.outcome.failureCategory,
        http_status: result.outcome.httpStatus,
        request_count: result.outcome.requestCount,
        latency_ms: result.outcome.latencyMs,
        captured_at: result.outcome.capturedAt,
        profile: 'profile' in result ? result.profile : null,
    }));
}

function validateIdentity(input: AnalysisV2ProfileFetchCheckpointIdentity): void {
    if (
        !UUID_PATTERN.test(input.requestId)
        || !JOB_KEY_PATTERN.test(input.jobKey)
        || !UUID_PATTERN.test(input.claimToken)
        || !SHA256_PATTERN.test(input.jobInputHash)
    ) {
        throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid checkpoint identity.');
    }
}

function sameOrderedSet(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length
        && left.every((username, index) => username === right[index]);
}

interface AnalysisV2ProfileResumeSets {
    requestedUsernames: readonly string[];
    frozenUnresolvedUsernames: readonly string[];
    primaryResults: readonly AnalysisV2CheckpointResult[];
    fallbackResults: readonly AnalysisV2CheckpointResult[];
    repairResults: readonly AnalysisV2CheckpointResult[];
    fallbackCapturedAt: string | null;
    repairUsernames: readonly string[] | null;
    repairCapturedAt: string | null;
}

/**
 * Client mirror of `analysis_v2_profile_repair_username_set`: the frozen unresolved
 * usernames whose merged outcome (fallback over primary) is still `failed`, kept in the
 * frozen order the server derives from the primary ordinal. A merged `unavailable` outcome
 * is deliberately never repaired, so the repair set can only ever shrink the frozen set.
 */
export function deriveRepairUsernames(value: {
    frozenUnresolvedUsernames: readonly string[];
    primaryResults: readonly AnalysisV2CheckpointResult[];
    fallbackResults: readonly AnalysisV2CheckpointResult[];
}): string[] {
    const mergedByUsername = new Map(value.primaryResults.map(result => [
        result.outcome.requestedUsername,
        result.outcome,
    ]));
    for (const result of value.fallbackResults) {
        mergedByUsername.set(result.outcome.requestedUsername, result.outcome);
    }
    return value.frozenUnresolvedUsernames.filter(
        username => mergedByUsername.get(username)?.status === 'failed'
    );
}

function validatePrimaryResumeSet(value: AnalysisV2ProfileResumeSets): void {
    const summary = summarizeProfileFetchOutcomes(
        value.requestedUsernames,
        value.primaryResults.map(result => result.outcome)
    );
    if (!sameOrderedSet(
        value.primaryResults.map(result => result.outcome.requestedUsername),
        value.requestedUsernames
    )) {
        throw new Error('Primary outcomes do not match requested username order.');
    }
    if (!sameOrderedSet(summary.unresolvedUsernames, value.frozenUnresolvedUsernames)) {
        throw new Error('Frozen unresolved usernames do not match primary outcomes.');
    }
    const primarySources = new Set(value.primaryResults.map(result => result.outcome.source));
    const directApify = primarySources.size === 1 && primarySources.has('apify');
    if (!directApify && value.primaryResults.some(result => result.outcome.source === 'apify')) {
        throw new Error('Primary checkpoint mixes a paid fresh source with legacy evidence.');
    }
}

function validateFallbackResumeSet(value: AnalysisV2ProfileResumeSets): void {
    if (value.fallbackResults.length === 0) {
        if (value.fallbackCapturedAt !== null) {
            throw new Error('Empty fallback checkpoint has a completion timestamp.');
        }
        return;
    }
    if (value.fallbackCapturedAt === null) {
        throw new Error('Fallback checkpoint is missing its completion timestamp.');
    }
    summarizeProfileFetchOutcomes(
        value.frozenUnresolvedUsernames,
        value.fallbackResults.map(result => result.outcome)
    );
    if (!sameOrderedSet(
        value.fallbackResults.map(result => result.outcome.requestedUsername),
        value.frozenUnresolvedUsernames
    )) {
        throw new Error('Fallback outcomes do not match frozen username order.');
    }
    if (value.fallbackResults.some(result => result.outcome.source !== 'apify')) {
        throw new Error('Fallback checkpoint contains a non-Apify outcome.');
    }
}

function validateRepairResumeSet(value: AnalysisV2ProfileResumeSets): void {
    const repairUsernames = value.repairUsernames ?? [];
    if (value.repairResults.length === 0) {
        if (value.repairCapturedAt !== null) {
            throw new Error('Empty repair checkpoint has a completion timestamp.');
        }
        if (repairUsernames.length !== 0) {
            throw new Error('Empty repair checkpoint has a repair username set.');
        }
        return;
    }
    if (value.repairCapturedAt === null) {
        throw new Error('Repair checkpoint is missing its completion timestamp.');
    }
    if (value.fallbackCapturedAt === null) {
        throw new Error('Repair checkpoint has no completed fallback attempt to follow.');
    }
    if (!sameOrderedSet(repairUsernames, deriveRepairUsernames(value))) {
        throw new Error('Repair usernames do not match the merged failed username set.');
    }
    summarizeProfileFetchOutcomes(
        repairUsernames,
        value.repairResults.map(result => result.outcome)
    );
    if (!sameOrderedSet(
        value.repairResults.map(result => result.outcome.requestedUsername),
        repairUsernames
    )) {
        throw new Error('Repair outcomes do not match repair username order.');
    }
    if (value.repairResults.some(result => result.outcome.source !== 'apify')) {
        throw new Error('Repair checkpoint contains a non-Apify outcome.');
    }
}

/**
 * Every attempt is validated on its own terms: an empty attempt returns from its own
 * validator, never from this one, so a later attempt can never be skipped by an earlier
 * empty one.
 */
function validateResumeSets(value: AnalysisV2ProfileResumeSets): void {
    validatePrimaryResumeSet(value);
    validateFallbackResumeSet(value);
    validateRepairResumeSet(value);
}

function safeRpcCode(error: RpcError): string {
    return typeof error.code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(error.code)
        ? error.code
        : 'unknown';
}

function throwRpcError(error: RpcError, operation: string): never {
    const knownConflict = [
        'ANALYSIS_V2_PROFILE_PRIMARY_CONFLICT',
        'ANALYSIS_V2_PROFILE_FRESH_APIFY_CONFLICT',
        'ANALYSIS_V2_PROFILE_FALLBACK_CONFLICT',
        'ANALYSIS_V2_PROFILE_REPAIR_CONFLICT',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_INVALID',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY',
        'ANALYSIS_V2_PROFILE_CHECKPOINT_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_RETRY_ADMISSION_INVALID',
        'ANALYSIS_V2_PROFILE_RETRY_ADMISSION_FENCE_MISMATCH',
        'ANALYSIS_V2_PROFILE_RETRY_ADMISSION_PROVIDER_NOT_SUCCEEDED',
        'ANALYSIS_V2_PROFILE_RETRY_ADMISSION_CHECKPOINT_MISSING',
        'ANALYSIS_V2_PROFILE_RETRY_ADMISSION_CHECKPOINT_UNUSABLE',
        'ANALYSIS_V2_PROFILE_RETRY_ADMISSION_SCOPE_MISMATCH',
    ].find(message => error.message === message);
    if (knownConflict) throw new Error(knownConflict);
    throw new Error(
        `ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: ${operation} failed (${safeRpcCode(error)}).`
    );
}

function parseResume(data: unknown, operation: string): AnalysisV2ProfileFetchResume {
    const parsed = analysisV2ProfileFetchResumeSchema.safeParse(data);
    if (!parsed.success) {
        throw new Error(
            `ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid ${operation} response.`
        );
    }
    return parsed.data;
}

export function createAnalysisV2ProfileFetchCheckpointStore(
    client: AnalysisV2ProfileFetchSupabaseClient = supabaseAdmin
): AnalysisV2ProfileFetchCheckpointStore {
    const loadCheckpoint = async (
        input: AnalysisV2ProfileFetchCheckpointIdentity
    ): Promise<AnalysisV2ProfileFetchResume | null> => {
        validateIdentity(input);
        const { data, error } = await client.rpc(
            ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.loadRpc,
            {
                p_request_id: input.requestId,
                p_job_key: input.jobKey,
                p_claim_token: input.claimToken,
                p_job_input_hash: input.jobInputHash,
            }
        );
        if (error) throwRpcError(error, 'checkpoint load');
        return data === null ? null : parseResume(data, 'checkpoint load');
    };

    return {
        async checkpointPrimary(input) {
            validateIdentity(input);
            const requestedUsernames = canonicalRequestedUsernames(input.requestedUsernames);
            const results = canonicalResults(
                requestedUsernames,
                input.results,
                ['cache', 'selfhosted']
            );
            const { data, error } = await client.rpc(
                ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.primaryRpc,
                {
                    p_request_id: input.requestId,
                    p_job_key: input.jobKey,
                    p_claim_token: input.claimToken,
                    p_job_input_hash: input.jobInputHash,
                    p_requested_usernames: requestedUsernames,
                    p_outcomes: databaseOutcomes(results),
                }
            );
            if (error) throwRpcError(error, 'primary checkpoint');
            return parseResume(data, 'primary checkpoint');
        },

        async checkpointFreshApify(input) {
            validateIdentity(input);
            const freshAdmission = input.freshAdmission ?? 'strict_test_entitlement';
            if (
                freshAdmission !== 'strict_test_entitlement'
                && freshAdmission !== 'paid_earlybird'
            ) {
                throw new Error(
                    'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid fresh Apify admission.'
                );
            }
            if (
                !PROVIDER_OPERATION_KEY_PATTERN.test(input.operationKey)
                || !SHA256_PATTERN.test(input.providerInputHash)
            ) {
                throw new Error(
                    'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid fresh Apify source identity.'
                );
            }
            const requestedUsernames = canonicalRequestedUsernames(input.requestedUsernames);
            const results = canonicalResults(
                requestedUsernames,
                input.results,
                ['apify']
            );
            const { data, error } = await client.rpc(
                freshAdmission === 'paid_earlybird'
                    ? ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.freshApifyEarlybirdRpc
                    : ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.freshApifyRpc,
                {
                    p_request_id: input.requestId,
                    p_job_key: input.jobKey,
                    p_claim_token: input.claimToken,
                    p_job_input_hash: input.jobInputHash,
                    p_requested_usernames: requestedUsernames,
                    p_outcomes: databaseOutcomes(results),
                    p_operation_key: input.operationKey,
                    p_provider_input_hash: input.providerInputHash,
                }
            );
            if (error) throwRpcError(error, 'fresh Apify checkpoint');
            return parseResume(data, 'fresh Apify checkpoint');
        },

        async checkpointFallback(input) {
            validateIdentity(input);
            const current = await loadCheckpoint(input);
            if (!current) {
                throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY');
            }
            if (current.frozenUnresolvedUsernames.length === 0) {
                throw new Error(
                    'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: fallback set is empty.'
                );
            }
            const results = canonicalResults(
                current.frozenUnresolvedUsernames,
                input.results,
                ['apify']
            );
            const { data, error } = await client.rpc(
                ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.fallbackRpc,
                {
                    p_request_id: input.requestId,
                    p_job_key: input.jobKey,
                    p_claim_token: input.claimToken,
                    p_job_input_hash: input.jobInputHash,
                    p_outcomes: databaseOutcomes(results),
                }
            );
            if (error) throwRpcError(error, 'fallback checkpoint');
            return parseResume(data, 'fallback checkpoint');
        },

        async checkpointRepair(input) {
            validateIdentity(input);
            const current = await loadCheckpoint(input);
            if (!current || current.fallbackCapturedAt === null) {
                throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_NOT_READY');
            }
            const repairUsernames = deriveRepairUsernames(current);
            // Nothing left to repair is a terminal state of the repair stage, not a failure:
            // the loaded checkpoint already carries the final outcome, so hand it back. This
            // set is a pure function of the primary and fallback outcomes, both of which are
            // write-once and both of which are final by the time control reaches here, so an
            // empty set is deterministic — the RPC's NOT_READY (20260720130000:376-389) is
            // transient and would spin the job to its attempt limit on a condition that
            // cannot change. A caller that nonetheless paid for results is a real bug, so
            // fall through and let canonicalResults reject it rather than discard them.
            if (repairUsernames.length === 0 && input.results.length === 0) return current;
            const results = canonicalResults(repairUsernames, input.results, ['apify']);
            const { data, error } = await client.rpc(
                ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.repairRpc,
                {
                    p_request_id: input.requestId,
                    p_job_key: input.jobKey,
                    p_claim_token: input.claimToken,
                    p_job_input_hash: input.jobInputHash,
                    p_outcomes: databaseOutcomes(results),
                }
            );
            if (error) throwRpcError(error, 'repair checkpoint');
            return parseResume(data, 'repair checkpoint');
        },

        async load(input) {
            return loadCheckpoint(input);
        },

        async loadFreshApifyRetry(input) {
            validateIdentity(input);
            if (
                !PROVIDER_OPERATION_KEY_PATTERN.test(input.operationKey)
                || !SHA256_PATTERN.test(input.providerInputHash)
            ) {
                throw new Error(
                    'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid fresh Apify retry identity.'
                );
            }
            const { data, error } = await client.rpc(
                ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.loadFreshApifyRetryRpc,
                {
                    p_request_id: input.requestId,
                    p_job_key: input.jobKey,
                    p_claim_token: input.claimToken,
                    p_job_input_hash: input.jobInputHash,
                    p_operation_key: input.operationKey,
                    p_provider_input_hash: input.providerInputHash,
                }
            );
            if (error) throwRpcError(error, 'fresh Apify retry admission');
            return data === null ? null : parseResume(data, 'fresh Apify retry admission');
        },

        async purgeTerminal(requestId) {
            if (!UUID_PATTERN.test(requestId)) {
                throw new Error('ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid request id.');
            }
            const { data, error } = await client.rpc(
                ANALYSIS_V2_PROFILE_FETCH_DATABASE_NAMES.purgeRpc,
                { p_request_id: requestId }
            );
            if (error) throwRpcError(error, 'terminal purge');
            if (!Number.isSafeInteger(data) || (data as number) < 0) {
                throw new Error(
                    'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR: invalid terminal purge response.'
                );
            }
            return data as number;
        },
    };
}

export const analysisV2ProfileFetchCheckpointStore =
    createAnalysisV2ProfileFetchCheckpointStore();
