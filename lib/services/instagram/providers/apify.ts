import { z } from 'zod';
import type {
    InstagramPostMediaItem,
    InstagramProfile,
    InstagramPost,
} from '@/lib/types/instagram';
import { MAX_RECENT_POSTS } from '@/lib/domain/analysis/media-policy';
import type {
    ProfileAttemptResult,
    ProviderCallContext,
    RelationshipListCoverageEvidence,
    ScraperProvider,
} from './types';
import {
    failedProfileAttempt,
    profileAttemptLatency,
    successfulProfileAttempt,
    unavailableProfileAttempt,
} from './profile-attempt';
import { INSTAGRAM_USERNAME_PATTERN, mergeInstagramMentions } from '../username';
import { normalizeInstagramTimestamp } from '../timestamp';
import { assertConsistentFollowerIdentities } from '../follower-supplement';
import {
    APIFY_PROVIDER_QUOTA_ERROR_CODE,
    APIFY_PROVIDER_START_REJECTED_ERROR_CODE,
    getApifyClient,
    integerSetting,
    isApifyProviderLifecycleError,
    isApifyQueuedStartCancellation,
    throwIfApifyQueuedStartCancelled,
    numberSetting,
    runApifyRelationshipActor,
    runWithApifyActorSlot,
    selectApifyCredentialSlot,
    startOrResumeApifyActor,
    type ApifyClientLike,
    type ApifyRelationshipActorDefinition,
    type ApifyRelationshipKind,
} from './apify-relationship';

export const APIFY_PROFILE_ACTOR_ID = 'apify/instagram-profile-scraper';
export const APIFY_PROFILE_NO_ITEMS_ERROR = 'SCRAPING_INCOMPLETE_ERROR: Apify returned no_items for the requested profile.';
const APIFY_PROFILE_TERMINAL_RUN_ERROR_PREFIX = 'SCRAPING_ERROR: Apify profile actor 실행 실패 (status=';
const APIFY_PROFILE_TERMINAL_RUN_STATUSES = new Set(['TIMED-OUT', 'FAILED', 'ABORTED']);
export type ApifyProfileTerminalRunStatus = 'TIMED-OUT' | 'FAILED' | 'ABORTED';

/** The Apify status of a single-profile run that ended without succeeding, or null. */
export function apifyProfileTerminalRunStatus(error: unknown): ApifyProfileTerminalRunStatus | null {
    if (!(error instanceof Error) || !error.message.startsWith(APIFY_PROFILE_TERMINAL_RUN_ERROR_PREFIX)) {
        return null;
    }
    const status = error.message.slice(APIFY_PROFILE_TERMINAL_RUN_ERROR_PREFIX.length).replace(/\)\.$/, '');
    return APIFY_PROFILE_TERMINAL_RUN_STATUSES.has(status) ? status as ApifyProfileTerminalRunStatus : null;
}
export const APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD = 0.0026;
export const APIFY_PROFILE_SUMMARY_RUN_MAX_CHARGE_USD = 0.003;
const APIFY_PROFILE_SUMMARY_WAIT_LIMIT_SECS = 75;
const APIFY_PROFILE_NO_USABLE_POSTS_ERROR =
    'SCRAPING_INCOMPLETE_ERROR: Apify public profile has posts but no usable latestPosts.';
const APIFY_PROFILE_SHORT_POST_SNAPSHOT_ERROR =
    'SCRAPING_INCOMPLETE_ERROR: Apify public profile recent-post snapshot is incomplete.';

interface ApifyProfileReadOptions {
    allowIncompletePostsForAdmission?: boolean;
}
export const APIFY_RELATIONSHIP_ACTOR_ID =
    'scraping_solutions/instagram-scraper-followers-following-no-cookies';
export const DEFAULT_APIFY_RELATIONSHIP_BUILD = '0.0.98';
export const APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID = 'apify/instagram-followers-following-scraper';
export const APIFY_OFFICIAL_RELATIONSHIP_COST_PER_RESULT_USD = 0.002;
const APIFY_OFFICIAL_RELATIONSHIP_BUILD = '0.0.227';
export const APIFY_COREGENT_FOLLOWING_ACTOR_ID = 'coregent/instagram-followers-following-scraper';
const APIFY_COREGENT_FOLLOWING_BUILD = '1.0.13';
const APIFY_COREGENT_FOLLOWING_TIMEOUT_SECS = 110;
// Reserve the highest slot rate, including the actor start fee scheduled for December 16.
const APIFY_COREGENT_FOLLOWING_COST_PER_RESULT_USD = 0.00125;
const APIFY_COREGENT_FOLLOWING_START_CHARGE_USD = 0.10;
export const APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD = 1.60;

export function coregentFollowingMaximumCharge(declaredCount: number): number {
    return declaredCount * APIFY_COREGENT_FOLLOWING_COST_PER_RESULT_USD
        + APIFY_COREGENT_FOLLOWING_START_CHARGE_USD;
}
export const APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID = 'nologin/instagram-followers-scraper';
const APIFY_FOLLOWER_SUPPLEMENT_BUILD = '1.0.24';
export const APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID = 'publicsignallabs/instagram-following';
export const APIFY_PUBLIC_SIGNAL_PAID_FOLLOWING_MAX_CHARGE_USD = 0.185;
const publicSignalFollowingCaps: Readonly<Partial<Record<number, number>>> = {
    50: 0.03,
    159: 0.085,
    358: APIFY_PUBLIC_SIGNAL_PAID_FOLLOWING_MAX_CHARGE_USD,
};

export function publicSignalFollowingChargeCap(limit: number): number {
    const cap = publicSignalFollowingCaps[limit];
    if (cap === undefined) {
        throw new Error('SCRAPING_CONFIG_ERROR: Public Signal following count is outside the paid recovery fence.');
    }
    return cap;
}
export const APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD = 0.0013;
export const APIFY_FOLLOWER_SUPPLEMENT_RUN_HEADROOM_USD = 0.003;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const RESUMABLE_APIFY_STATUSES = new Set(['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING']);
export const APIFY_PROFILE_DATASET_HEADROOM_MS = 20_000;
export const APIFY_PROFILE_MIN_START_WINDOW_MS = APIFY_PROFILE_DATASET_HEADROOM_MS + 1_000;

async function withinProfileDeadline<T>(pending: Promise<T>, deadlineAtMs?: number): Promise<T> {
    if (deadlineAtMs === undefined) return pending;
    const remainingMs = deadlineAtMs - Date.now();
    if (!Number.isFinite(deadlineAtMs) || remainingMs <= 0) {
        throw new Error(
            'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset deadline was exhausted.'
        );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            pending,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                    () => reject(new Error(
                        'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset deadline was exhausted.'
                    )),
                    remainingMs
                );
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

export interface ApifyProfileDatasetReadSettings {
    datasetReadRetries: number;
    datasetRetryBaseDelayMs: number;
    strictEnvelope?: boolean;
    /** Let a read-only caller distinguish permanent HTTP errors from transport failures. */
    propagateReadError?: true;
}

export async function waitForSettledApifyProfileDataset(
    apify: ApifyClientLike,
    datasetId: string,
    maximumItems: number,
    settings: ApifyProfileDatasetReadSettings,
    deadlineAtMs?: number
) {
    let lastPage;
    for (let attempt = 0; attempt <= settings.datasetReadRetries; attempt++) {
        if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw new Error(
                'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset deadline was exhausted.'
            );
        }
        try {
            lastPage = await withinProfileDeadline(
                apify.dataset(datasetId).listItems({
                    limit: maximumItems + 1,
                }),
                deadlineAtMs
            );
        } catch (error) {
            if (settings.propagateReadError) throw error;
            lastPage = undefined;
        }
        if (
            lastPage
            && Array.isArray(lastPage.items)
            && Number.isInteger(lastPage.total)
            && lastPage.total >= 0
            && lastPage.total <= maximumItems
            && lastPage.items.length === lastPage.total
            && (
                settings.strictEnvelope !== true
                || (
                    Number.isInteger(lastPage.count)
                    && lastPage.count >= 0
                    && lastPage.count === lastPage.items.length
                )
            )
        ) {
            // A just-finished Dataset can briefly report a valid-looking 0/0.
            // Exhaust bounded rereads before accepting a genuinely empty result.
            if (lastPage.total > 0 || attempt === settings.datasetReadRetries) {
                return lastPage;
            }
        }
        if (attempt < settings.datasetReadRetries) {
            const delayMs = settings.datasetRetryBaseDelayMs * 2 ** attempt;
            if (deadlineAtMs !== undefined && Date.now() + delayMs >= deadlineAtMs) {
                throw new Error(
                    'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset deadline was exhausted.'
                );
            }
            await sleep(delayMs);
        }
    }
    if (settings.strictEnvelope === true && lastPage) {
        throw new Error(
            'SCRAPING_SCHEMA_ERROR: Apify profile dataset envelope is invalid.'
        );
    }
    if (lastPage && !Array.isArray(lastPage.items)) {
        throw new Error('SCRAPING_SCHEMA_ERROR: Apify profile dataset items가 배열이 아닙니다.');
    }
    throw new Error(
        'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset did not settle after completion.'
    );
}

interface ApifyProviderDeps {
    client?: ApifyClientLike;
    env?: Record<string, string | undefined>;
}

function hasDurableProfileRunCheckpoint(context?: ProviderCallContext): boolean {
    return Boolean(
        context?.resumeRunId
        || context?.startReserved
        || context?.onRunStarted
    );
}

function isTypedScrapingError(error: unknown, ...prefixes: string[]): error is Error {
    return error instanceof Error
        && prefixes.some(prefix => error.message.startsWith(prefix));
}

function isProgressPersistenceError(error: unknown): error is Error {
    return isTypedScrapingError(
        error,
        'ANALYSIS_PERSISTENCE_ERROR:',
        'ANALYSIS_V2_PROGRESS_'
    );
}

async function reportProfileStart(
    context: ProviderCallContext | undefined,
    username: string
): Promise<void> {
    try {
        await context?.onProfileStart?.(username);
    } catch (error) {
        if (isProgressPersistenceError(error)) throw error;
        throw new Error('ANALYSIS_PERSISTENCE_ERROR: active profile heartbeat failed.');
    }
}

async function reportProfileResolved(
    context: ProviderCallContext | undefined,
    profile: InstagramProfile,
): Promise<void> {
    try {
        await context?.onProfileResolved?.(profile);
    } catch (error) {
        if (isProgressPersistenceError(error)) throw error;
        throw new Error('ANALYSIS_PERSISTENCE_ERROR: profile work progress failed.');
    }
}

function profileRunPending(message: string): Error {
    return new Error(`SCRAPING_RUN_PENDING_ERROR: ${message}`);
}

function relationshipBuildSetting(env: Record<string, string | undefined>): string {
    const build = env.APIFY_RELATIONSHIP_BUILD?.trim() || DEFAULT_APIFY_RELATIONSHIP_BUILD;
    if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(build)) {
        throw new Error(
            'SCRAPING_CONFIG_ERROR: APIFY_RELATIONSHIP_BUILD는 정확한 x.y.z 버전이어야 합니다.'
        );
    }
    return build;
}

const decimalIdSchema = z.union([
    z.string().regex(/^[1-9]\d*$/),
    z.number().int().positive().safe(),
]);

const relationshipItemSchema = z.object({
    username_scrape: z.string().trim().min(1),
    type: z.enum([
        'Followers',
        'followers',
        'Following',
        'following',
        'Followings',
        'followings',
    ]),
    id: decimalIdSchema,
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    full_name: z.string(),
    is_private: z.boolean(),
    is_verified: z.boolean(),
    profile_pic_url: z.string().min(1),
}).passthrough();

const publicSignalRelationshipItemSchema = relationshipItemSchema.extend({
    full_name: z.string().nullish(),
    profile_pic_url: z.string().trim().nullish(),
});

const optionalUrlSchema = z.union([z.string().url(), z.literal('')]).nullable().optional();
const requiredUrlSchema = z.string().url();

const profileSchema = z.object({
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    fullName: z.string().nullable().optional(),
    biography: z.string().nullable().optional(),
    externalUrl: optionalUrlSchema,
    profilePicUrl: optionalUrlSchema,
    profilePicUrlHD: optionalUrlSchema,
    followersCount: z.number().int().nonnegative(),
    followsCount: z.number().int().nonnegative(),
    postsCount: z.number().int().nonnegative(),
    private: z.boolean(),
    verified: z.boolean(),
    latestPosts: z.array(z.unknown()).optional(),
}).passthrough();

// Ordinary plan eligibility uses the visible account fields, but a partial row must
// retain a valid Actor profile identity. The strict paid and B-lite schemas remain intact.
const eligibilityWithoutPostCountSchema = profileSchema.pick({
    username: true,
    fullName: true,
    biography: true,
    profilePicUrl: true,
    followersCount: true,
    followsCount: true,
    private: true,
}).extend({
    id: decimalIdSchema,
    postsCount: z.undefined(),
    error: z.never().optional(),
});

type EligibilityProfile = Pick<InstagramProfile,
    'username' | 'fullName' | 'bio' | 'profilePicUrl' | 'followersCount' | 'followingCount' | 'isPrivate'>;
export type OrdinaryPreflightProfile = InstagramProfile | EligibilityProfile;

const profileUsernameEnvelopeSchema = z.object({
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
}).passthrough();

export function attributedApifyProfileUsername(item: unknown): string | null {
    const parsed = profileUsernameEnvelopeSchema.safeParse(item);
    return parsed.success ? parsed.data.username.toLowerCase() : null;
}

const profileNotFoundEnvelopeSchema = z.object({
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    statusCode: z.literal(404).optional(),
    errorCode: z.enum(['NOT_FOUND', 'not_found']).optional(),
    error: z.literal('not_found').optional(),
}).passthrough().refine(value => (
    value.statusCode === 404
    || value.errorCode === 'NOT_FOUND'
    || value.errorCode === 'not_found'
    || value.error === 'not_found'
), { message: 'explicit not-found evidence is required' });

const profileActorErrorEnvelopeSchema = z.object({
    inputUrl: z.string().url(),
    url: z.string().url().nullable().optional(),
    error: z.string().nullable().optional(),
    errorDescription: z.string().nullable().optional(),
    requestErrorMessages: z.array(z.string()).max(100).nullable().optional(),
}).passthrough().refine(value => (
    [
        value.error,
        value.errorDescription,
        ...(value.requestErrorMessages ?? []),
    ].some(message => Boolean(message?.trim()))
), { message: 'explicit Actor error evidence is required' });

function exactInstagramProfileUsername(value: string): string | null {
    const exactMatch = /^https:\/\/(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?$/i.exec(value);
    if (!exactMatch || exactMatch[0] !== value) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    const hostname = url.hostname.toLowerCase();
    if (
        url.protocol !== 'https:'
        || (hostname !== 'instagram.com' && hostname !== 'www.instagram.com')
        || url.username
        || url.password
        || url.port
        || url.search
        || url.hash
    ) {
        return null;
    }
    const username = exactMatch[1];
    if (!username || !INSTAGRAM_USERNAME_PATTERN.test(username)) {
        return null;
    }
    return username.toLowerCase();
}

export function attributedProfileActorErrorUsername(item: unknown): string | null {
    if (
        typeof item === 'object'
        && item !== null
        && Object.prototype.hasOwnProperty.call(item, 'username')
    ) return null;
    const parsed = profileActorErrorEnvelopeSchema.safeParse(item);
    if (!parsed.success) return null;
    const inputUsername = exactInstagramProfileUsername(parsed.data.inputUrl);
    if (!inputUsername) return null;
    if (parsed.data.url) {
        const resultUsername = exactInstagramProfileUsername(parsed.data.url);
        if (resultUsername !== inputUsername) return null;
    }
    return inputUsername;
}

export function apifyProfileOmittedAccountError(): Error {
    return new Error(
        'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset omitted an account without explicit not-found evidence.'
    );
}

const latestPostSchema = z.object({
    id: z.union([z.string().min(1), z.number().int().nonnegative()]),
    shortCode: z.string().min(1),
    caption: z.string().nullable().optional(),
    hashtags: z.array(z.string()).optional(),
    displayUrl: requiredUrlSchema,
    videoUrl: optionalUrlSchema,
    type: z.string().trim().min(1),
    productType: z.string().nullable().optional(),
    likesCount: z.number().int().min(-1).optional(),
    commentsCount: z.number().int().min(-1).optional(),
    timestamp: z.union([z.string(), z.number()]).optional(),
    mentions: z.array(z.string()).optional(),
    taggedUsers: z.array(z.object({
        username: z.string().regex(INSTAGRAM_USERNAME_PATTERN),
    }).passthrough()).optional(),
    images: z.array(requiredUrlSchema).max(20).optional(),
    childPosts: z.array(z.unknown()).max(20).optional(),
}).passthrough();

const latestPostChildSchema = z.object({
    id: z.union([z.string().min(1), z.number().int().nonnegative()]),
    type: z.string().trim().min(1),
    caption: z.string().nullable().optional(),
    displayUrl: requiredUrlSchema,
    videoUrl: optionalUrlSchema,
}).passthrough();

const RAW_VIDEO_EXTENSION = /\.(?:m4v|mkv|mov|mp4|mpeg|mpg|ogv|webm)$/i;

function isExplicitReel(productType: string | null | undefined): boolean {
    const normalized = productType?.trim().toLowerCase();
    return normalized === 'clips' || normalized === 'reel' || normalized === 'reels';
}

function mediaPath(value: string): string {
    try {
        return decodeURIComponent(new URL(value).pathname);
    } catch {
        return value.split(/[?#]/, 1)[0];
    }
}

function displayThumbnail(
    url: string,
    context: string,
    videoUrl?: string | null
): string {
    if (url === videoUrl || RAW_VIDEO_EXTENSION.test(mediaPath(url))) {
        throw new Error(`SCRAPING_SCHEMA_ERROR: ${context}의 displayUrl이 원본 비디오 URL입니다.`);
    }
    return url;
}

function normalizeApifyPostType(
    type: string,
    productType: string | null | undefined,
    context: string
): InstagramPost['type'] {
    const normalized = type.trim().toLowerCase();
    const reel = isExplicitReel(productType);

    if (normalized === 'video') return reel ? 'reel' : 'video';
    if (normalized === 'image') {
        if (reel) {
            throw new Error(`SCRAPING_SCHEMA_ERROR: ${context}의 type과 productType이 서로 모순됩니다.`);
        }
        return 'image';
    }
    if (normalized === 'sidecar') {
        if (reel) {
            throw new Error(`SCRAPING_SCHEMA_ERROR: ${context}의 type과 productType이 서로 모순됩니다.`);
        }
        return 'carousel';
    }
    throw new Error(`SCRAPING_SCHEMA_ERROR: ${context}의 type을 판별할 수 없습니다.`);
}

function parseApifyChildPosts(
    post: z.infer<typeof latestPostSchema>,
    postIndex: number
): {
    mediaItems: InstagramPostMediaItem[];
    declaredMediaCount: number;
} {
    const rawChildren = post.childPosts;
    const images = post.images;
    if (!Array.isArray(rawChildren) || rawChildren.length === 0) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 carousel에 childPosts가 없습니다.`
        );
    }
    if (!Array.isArray(images) || images.length === 0) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 carousel에 images가 없습니다.`
        );
    }
    if (images.length !== rawChildren.length) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 carousel의 images와 childPosts 개수가 다릅니다.`
        );
    }
    const mediaItems = rawChildren.map((rawChild, childIndex) => {
        const parsed = latestPostChildSchema.safeParse(rawChild);
        if (!parsed.success) {
            throw new Error(
                `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 childPosts ${childIndex}번 행이 올바르지 않습니다. ${parsed.error.issues[0]?.message ?? ''}`
            );
        }
        const child = parsed.data;
        const type = normalizeApifyPostType(
            child.type,
            undefined,
            `Apify latestPosts ${postIndex}번 childPosts ${childIndex}번`
        );
        if (type === 'carousel') {
            throw new Error(
                `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 childPosts에 중첩 carousel이 있습니다.`
            );
        }
        const thumbnailUrl = displayThumbnail(
            child.displayUrl,
            `Apify latestPosts ${postIndex}번 childPosts ${childIndex}번`,
            child.videoUrl
        );
        if (images[childIndex] !== child.displayUrl) {
            throw new Error(
                `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 carousel의 images와 childPosts 순서가 다릅니다.`
            );
        }
        if (type === 'image' && child.videoUrl) {
            throw new Error(
                `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${postIndex}번 childPosts ${childIndex}번의 type과 videoUrl이 서로 모순됩니다.`
            );
        }
        const id = String(child.id);
        const caption = child.caption?.trim() || undefined;
        return type === 'image'
            ? {
                id,
                type,
                ...(caption ? { caption } : {}),
                imageUrl: thumbnailUrl,
            }
            : {
                id,
                type,
                ...(caption ? { caption } : {}),
                thumbnailUrl,
                ...(child.videoUrl ? { videoUrl: child.videoUrl } : {}),
            };
    });
    return { mediaItems, declaredMediaCount: mediaItems.length };
}

function parseApifyLatestPost(item: unknown, index: number): InstagramPost {
    const parsed = latestPostSchema.safeParse(item);
    if (!parsed.success) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${index}번 행이 올바르지 않습니다. ${parsed.error.issues[0]?.message ?? ''}`
        );
    }
    const post = parsed.data;
    const type = normalizeApifyPostType(
        post.type,
        post.productType,
        `Apify latestPosts ${index}번`
    );
    const taggedUsers = (post.taggedUsers ?? []).map((user) => user.username);
    const thumbnailUrl = displayThumbnail(
        post.displayUrl,
        `Apify latestPosts ${index}번`,
        post.videoUrl
    );
    if (
        type !== 'carousel'
        && ((post.childPosts?.length ?? 0) > 0 || (post.images?.length ?? 0) > 0)
    ) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${index}번의 type과 carousel 필드가 서로 모순됩니다.`
        );
    }
    if ((type === 'image' || type === 'carousel') && post.videoUrl) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify latestPosts ${index}번의 type과 videoUrl이 서로 모순됩니다.`
        );
    }

    const carousel = type === 'carousel'
        ? parseApifyChildPosts(post, index)
        : undefined;
    const mentionedUsers = mergeInstagramMentions(
        post.mentions ?? [],
        carousel?.mediaItems.map(media => media.caption) ?? []
    );
    const likesCountHidden = post.likesCount === -1;
    const commentsCountHidden = post.commentsCount === -1;

    return {
        id: String(post.id),
        shortCode: post.shortCode,
        caption: post.caption ?? undefined,
        hashtags: post.hashtags ?? [],
        imageUrl: thumbnailUrl,
        ...(type === 'video' || type === 'reel' ? { thumbnailUrl } : {}),
        videoUrl: post.videoUrl || undefined,
        type,
        ...(carousel
            ? {
                mediaItems: carousel.mediaItems,
                declaredMediaCount: carousel.declaredMediaCount,
                childrenComplete: true,
            }
            : {}),
        likesCount: likesCountHidden ? 0 : post.likesCount ?? 0,
        commentsCount: commentsCountHidden ? 0 : post.commentsCount ?? 0,
        ...(likesCountHidden ? { likesCountHidden: true as const } : {}),
        ...(commentsCountHidden ? { commentsCountHidden: true as const } : {}),
        timestamp: normalizeInstagramTimestamp(post.timestamp),
        taggedUsers,
        mentionedUsers,
    };
}

function parseLatestPosts(rawPosts: unknown, retainValidSamples = false): InstagramPost[] {
    if (rawPosts === undefined) return [];
    if (!Array.isArray(rawPosts)) {
        throw new Error('SCRAPING_SCHEMA_ERROR: Apify latestPosts가 배열이 아닙니다.');
    }
    const samples = rawPosts.slice(0, 10);
    if (!retainValidSamples) return samples.map(parseApifyLatestPost);

    const posts: InstagramPost[] = [];
    let firstInvalidSample: Error | undefined;
    for (const [index, item] of samples.entries()) {
        try {
            posts.push(parseApifyLatestPost(item, index));
        } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith('SCRAPING_SCHEMA_ERROR: Apify latestPosts ')) {
                throw error;
            }
            firstInvalidSample ??= error;
        }
    }
    if (posts.length === 0 && firstInvalidSample) throw firstInvalidSample;
    return posts;
}

function mapProfile(
    profile: Record<string, unknown>,
    posts: 'full' | 'preview' | 'summary',
    retainValidSamples = false,
): InstagramProfile {
    const includePosts = posts !== 'summary';
    const parsed = profileSchema.safeParse(profile);
    if (!parsed.success) {
        throw new Error(
            `SCRAPING_SCHEMA_ERROR: Apify profile이 올바르지 않습니다. ${parsed.error.issues[0]?.message ?? ''}`
        );
    }
    const value = parsed.data;
    const latestPosts = includePosts ? parseLatestPosts(value.latestPosts, retainValidSamples) : undefined;
    if (posts === 'full' && !value.private && value.postsCount > 0 && latestPosts?.length === 0) {
        throw new Error(APIFY_PROFILE_NO_USABLE_POSTS_ERROR);
    }
    const requiredRecentPosts = Math.min(value.postsCount, MAX_RECENT_POSTS);
    if (
        posts === 'full'
        && !value.private
        && (latestPosts?.length ?? 0) < requiredRecentPosts
    ) {
        throw new Error(APIFY_PROFILE_SHORT_POST_SNAPSHOT_ERROR);
    }
    return {
        username: value.username,
        fullName: value.fullName ?? undefined,
        bio: value.biography ?? undefined,
        externalUrl: value.externalUrl || undefined,
        profilePicUrl: value.profilePicUrl || undefined,
        profilePicUrlHD: value.profilePicUrlHD || undefined,
        followersCount: value.followersCount,
        followingCount: value.followsCount,
        postsCount: value.postsCount,
        isPrivate: value.private,
        isVerified: value.verified,
        ...(includePosts ? { latestPosts } : {}),
        ...(includePosts && value.latestPosts !== undefined ? { returnedPostCount: value.latestPosts.length } : {}),
    };
}

/** Reads the one known post without weakening the ordinary full-profile parser. */
export function parseRetainedSinglePostProfile(row: unknown, target: string): InstagramProfile {
    if (attributedApifyProfileUsername(row) !== target) {
        throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTRIBUTION_DRIFT');
    }
    const profile = mapProfile(row as Record<string, unknown>, 'preview');
    if (profile.isPrivate || profile.postsCount !== 2 || profile.latestPosts?.length !== 1) {
        throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
    }
    return profile;
}

export function parseBoundApifyTargetPost(
    row: unknown, target: string, shortcode: string, kind: 'p' | 'reel',
): InstagramPost {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
    }
    const item = row as Record<string, unknown>;
    const nestedOwner = typeof item.owner === 'object' && item.owner !== null
        ? (item.owner as Record<string, unknown>).username : undefined;
    const owners = [item.ownerUsername, nestedOwner].filter(name => name !== undefined && name !== null);
    const direct = `https://www.instagram.com/${kind}/${shortcode}`;
    const isUrl = (value: unknown, expected: string) => typeof value === 'string' && value.replace(/\/$/, '') === expected;
    // The official reels output uses the /p/ alias for the same public shortcode.
    const samePost = isUrl(item.url, direct) ||
        (kind === 'reel' && isUrl(item.url, `https://www.instagram.com/p/${shortcode}`));
    if (!owners.length || owners.some(name => typeof name !== 'string' || name.toLowerCase() !== target)
        || item.shortCode !== shortcode || !samePost
        || (item.inputUrl !== undefined && !isUrl(item.inputUrl, direct))) {
        throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTRIBUTION_DRIFT');
    }
    // A reel can repeat its cover URL in images. It is not carousel evidence.
    const reelCover = kind === 'reel' && Array.isArray(item.images) && item.images.length === 1
        && item.images[0] === item.displayUrl;
    const post = parseApifyLatestPost(reelCover ? { ...item, images: [] } : item, 0);
    if ((kind === 'reel') !== (post.type === 'reel')) {
        throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
    }
    return post;
}

function mapExistingAdmissionProfile(row: Record<string, unknown>): InstagramProfile {
    try {
        return mapProfile(row, 'full');
    } catch (error) {
        if (error instanceof Error && (
            error.message === APIFY_PROFILE_NO_USABLE_POSTS_ERROR
            || error.message === APIFY_PROFILE_SHORT_POST_SNAPSHOT_ERROR
        )) {
            return mapProfile(row, 'summary');
        }
        throw error;
    }
}

function mapOrdinaryPreflightProfile(
    item: Record<string, unknown>,
    mode: 'full' | 'preview' | 'summary',
): OrdinaryPreflightProfile {
    if (item?.postsCount === undefined) {
        const parsed = eligibilityWithoutPostCountSchema.safeParse(item);
        if (parsed.success) {
            const row = parsed.data;
            const username = row.username.toLowerCase();
            const matchingUrls = [item.inputUrl, item.url].every(url =>
                url === undefined || (typeof url === 'string' && exactInstagramProfileUsername(url) === username)
            );
            if (matchingUrls) {
                return {
                    username,
                    fullName: row.fullName ?? undefined,
                    bio: row.biography ?? undefined,
                    profilePicUrl: row.profilePicUrl || undefined,
                    followersCount: row.followersCount,
                    followingCount: row.followsCount,
                    isPrivate: row.private,
                };
            }
        }
    }
    try {
        return mapProfile(item, mode, mode === 'preview');
    } catch (error) {
        if (
            mode !== 'preview'
            || !(error instanceof Error)
            || !error.message.startsWith('SCRAPING_SCHEMA_ERROR: Apify latestPosts ')
        ) {
            throw error;
        }
        // An invalid post sample cannot invalidate an otherwise complete profile summary.
        const { username, fullName, bio, profilePicUrl, followersCount, followingCount, isPrivate } =
            mapProfile(item, 'summary');
        return { username, fullName, bio, profilePicUrl, followersCount, followingCount, isPrivate };
    }
}

export interface ParsedApifyProfileDataset {
    profilesByUsername: Map<string, InstagramProfile>;
    failuresByUsername: Map<string, Error>;
    notFoundUsernames: Set<string>;
    datasetContaminated: boolean;
}

/**
 * Strict shared parser for one exact profile Actor input set. Both the legacy profile Actor
 * and the pinned details replacement use this function so attribution and media evidence
 * cannot drift between provider routes.
 */
export function parseApifyProfileDataset(
    items: readonly unknown[],
    requestedUsernames: readonly string[]
): ParsedApifyProfileDataset {
    const currentBatch = new Set(
        requestedUsernames.map(username => username.trim().toLowerCase())
    );
    const profilesByUsername = new Map<string, InstagramProfile>();
    const failuresByUsername = new Map<string, Error>();
    const notFoundUsernames = new Set<string>();
    const seenDatasetUsernames = new Set<string>();
    let datasetContaminated = false;
    const markDuplicate = (key: string) => {
        profilesByUsername.delete(key);
        notFoundUsernames.delete(key);
        failuresByUsername.set(
            key,
            new Error(
                'SCRAPING_SCHEMA_ERROR: Apify profile dataset has duplicate attributed rows.'
            )
        );
        datasetContaminated = true;
    };

    for (const item of items) {
        const explicitNotFound = profileNotFoundEnvelopeSchema.safeParse(item);
        if (explicitNotFound.success) {
            const key = explicitNotFound.data.username.toLowerCase();
            if (!currentBatch.has(key)) {
                datasetContaminated = true;
                continue;
            }
            if (seenDatasetUsernames.has(key)) {
                markDuplicate(key);
                continue;
            }
            seenDatasetUsernames.add(key);
            notFoundUsernames.add(key);
            continue;
        }
        const envelopeUsername = attributedApifyProfileUsername(item);
        if (!envelopeUsername) {
            const hasUsernameField = typeof item === 'object'
                && item !== null
                && Object.prototype.hasOwnProperty.call(item, 'username');
            const actorErrorUsername = hasUsernameField
                ? null
                : attributedProfileActorErrorUsername(item);
            if (actorErrorUsername && currentBatch.has(actorErrorUsername)) {
                if (seenDatasetUsernames.has(actorErrorUsername)) {
                    markDuplicate(actorErrorUsername);
                    continue;
                }
                seenDatasetUsernames.add(actorErrorUsername);
                failuresByUsername.set(
                    actorErrorUsername,
                    new Error(
                        'SCRAPING_INCOMPLETE_ERROR: Apify profile Actor returned an attributed error row.'
                    )
                );
                continue;
            }
            datasetContaminated = true;
            continue;
        }
        const key = envelopeUsername;
        if (!currentBatch.has(key)) {
            datasetContaminated = true;
            continue;
        }
        if (seenDatasetUsernames.has(key)) {
            markDuplicate(key);
            continue;
        }
        seenDatasetUsernames.add(key);
        try {
            const profile = mapProfile(item as Record<string, unknown>, 'full');
            profilesByUsername.set(key, profile);
        } catch (error) {
            failuresByUsername.set(
                key,
                error instanceof Error
                    ? error
                    : new Error('SCRAPING_SCHEMA_ERROR: Apify profile row mapping failed.')
            );
        }
    }

    return {
        profilesByUsername,
        failuresByUsername,
        notFoundUsernames,
        datasetContaminated,
    };
}

export function buildApifyProfileAttemptResults(
    requestedUsernames: readonly string[],
    collected: ParsedApifyProfileDataset,
    latencyMs: number
): ProfileAttemptResult[] {
    const missingUsernames = new Set(
        requestedUsernames
            .map(username => username.trim().toLowerCase())
            .filter(key => (
                !collected.profilesByUsername.has(key)
                && !collected.failuresByUsername.has(key)
                && !collected.notFoundUsernames.has(key)
            ))
    );
    return requestedUsernames.map((requestedUsername) => {
        const key = requestedUsername.trim().toLowerCase();
        const profile = collected.profilesByUsername.get(key);
        if (profile) {
            return successfulProfileAttempt({
                requestedUsername,
                source: 'apify',
                profile,
                requestCount: 1,
                latencyMs,
            });
        }
        const failure = collected.failuresByUsername.get(key);
        if (failure || collected.datasetContaminated) {
            return failedProfileAttempt({
                requestedUsername,
                source: 'apify',
                error: failure ?? new Error(
                    'SCRAPING_SCHEMA_ERROR: Apify profile dataset has an unattributed row.'
                ),
                requestCount: 1,
                latencyMs,
            });
        }
        if (missingUsernames.has(key)) {
            return failedProfileAttempt({
                requestedUsername,
                source: 'apify',
                error: apifyProfileOmittedAccountError(),
                requestCount: 1,
                latencyMs,
            });
        }
        return unavailableProfileAttempt({
            requestedUsername,
            source: 'apify',
            reason: 'not_found',
            requestCount: 1,
            latencyMs,
        });
    });
}

export function parseApifyRelationshipDataset(
    items: Array<Record<string, unknown>>,
    username: string,
    kind: ApifyRelationshipKind,
    actorLimit: number,
    includeUserIds = false,
    schema: typeof relationshipItemSchema | typeof publicSignalRelationshipItemSchema = relationshipItemSchema,
) {
    const expectedTypes = kind === 'followers'
        ? new Set(['followers'])
        : new Set(['following', 'followings']);
    if (items.length > actorLimit) {
        throw new Error('SCRAPING_SCHEMA_ERROR: Apify relationship dataset이 resultsLimit를 초과했습니다.');
    }

    const rows = items.map((item, index) => {
        const parsed = schema.safeParse(item);
        if (!parsed.success) {
            throw new Error(
                `SCRAPING_SCHEMA_ERROR: Apify relationship 결과 ${index}번 행이 올바르지 않습니다. ${parsed.error.issues[0]?.message ?? ''}`
            );
        }
        if (parsed.data.username_scrape.toLowerCase() !== username.toLowerCase()) {
            throw new Error('SCRAPING_SCHEMA_ERROR: Apify 결과의 대상 username이 요청과 다릅니다.');
        }
        if (!expectedTypes.has(parsed.data.type.toLowerCase())) {
            throw new Error('SCRAPING_SCHEMA_ERROR: Apify 결과의 relationship type이 요청과 다릅니다.');
        }
        return {
            username: parsed.data.username,
            ...(includeUserIds ? { providerUserId: String(parsed.data.id) } : {}),
            fullName: parsed.data.full_name || undefined,
            profilePicUrl: parsed.data.profile_pic_url || undefined,
            isPrivate: parsed.data.is_private,
            isVerified: parsed.data.is_verified,
        };
    });
    if (includeUserIds) assertConsistentFollowerIdentities(rows);
    return rows;
}

/** Bound archival input identifies a following-only run whose old rows lacked a type field. */
export function parseApifyPublicSignalFollowingArchive(
    items: Array<Record<string, unknown>>, target: string, actorLimit: number,
) {
    return parseApifyRelationshipDataset(items.map(item => ({ ...item, type: item.type ?? 'following' })),
        target, 'following', actorLimit, true, publicSignalRelationshipItemSchema);
}

const officialFollowingRowSchema = z.object({
    sourceUsername: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    type: z.string(),
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    fullName: z.string().nullish(),
    profilePicUrl: z.string().nullish(),
    isPrivate: z.boolean(),
    isVerified: z.boolean(),
});

export function parseApifyOfficialRelationshipDataset(
    items: Array<Record<string, unknown>>,
    username: string,
    kind: ApifyRelationshipKind,
    actorLimit: number
) {
    if (items.length > actorLimit) {
        throw new Error('SCRAPING_SCHEMA_ERROR: invalid official Apify relationship dataset scope.');
    }
    if (items.length === 1 && items[0]?.error === 'no_items') return [];

    return items.map((item) => {
        const parsed = officialFollowingRowSchema.safeParse(item);
        if (
            !parsed.success
            || parsed.data.sourceUsername.toLowerCase() !== username.toLowerCase()
            || parsed.data.type.toLowerCase() !== (kind === 'followers' ? 'follower' : 'following')
        ) {
            throw new Error('SCRAPING_SCHEMA_ERROR: invalid official Apify relationship row.');
        }
        return {
            username: parsed.data.username,
            fullName: parsed.data.fullName || undefined,
            profilePicUrl: parsed.data.profilePicUrl?.trim() || undefined,
            isPrivate: parsed.data.isPrivate,
            isVerified: parsed.data.isVerified,
        };
    });
}

const coregentFollowingScopeSchema = z.object({
    relationshipType: z.enum(['FOLLOWING', 'FOLLOWER']),
    sourceProfile: z.object({
        username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
        id: decimalIdSchema,
    }),
});

const coregentFollowingRowSchema = coregentFollowingScopeSchema.extend({
    rowType: z.literal('relationship'),
    user: z.object({
        id: decimalIdSchema,
        username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
        fullName: z.string().nullish(),
        profilePicUrl: z.string().nullish(),
        isPrivate: z.boolean(),
        isVerified: z.boolean(),
    }),
});

const coregentFollowingSummarySchema = coregentFollowingScopeSchema.extend({
    rowType: z.literal('summary'),
    coverage: z.object({
        rowsReturned: z.number().int().nonnegative(),
        filteredOut: z.literal(0),
    }),
});

// Read apart from the Dataset parser so an odd value here never fails an ordinary parse.
const coregentRelationshipCoverageSchema = z.object({
    rowType: z.literal('summary'),
    coverageStatus: z.string().max(64).nullish(),
    coverage: z.object({
        rowsReturned: z.number().int().nonnegative(),
        listCount: z.number().int().nonnegative().nullish(),
        stopReason: z.string().max(64).nullish(),
    }),
});

/**
 * Coregent's summary row says how far it read the list. FULL_AVAILABLE_SET with stopReason
 * 'end' means Instagram served no further page, even when the profile counter is higher.
 */
export function readApifyCoregentRelationshipCoverage(
    items: Array<Record<string, unknown>>
): RelationshipListCoverageEvidence | null {
    const summaries = items.filter(item => item.rowType === 'summary');
    const summary = summaries.length === 1 ? coregentRelationshipCoverageSchema.safeParse(summaries[0]) : null;
    if (!summary?.success) return null;
    return {
        coverageStatus: summary.data.coverageStatus ?? null,
        stopReason: summary.data.coverage.stopReason ?? null,
        listCount: summary.data.coverage.listCount ?? null,
        rowsReturned: summary.data.coverage.rowsReturned,
    };
}

export function parseApifyCoregentFollowingDataset(
    items: Array<Record<string, unknown>>,
    username: string,
    kind: ApifyRelationshipKind,
    actorLimit: number
) {
    if (kind !== 'following') throw new Error('SCRAPING_SCHEMA_ERROR: invalid Coregent following summary.');
    return parseApifyCoregentRelationshipDataset(items, username, kind, actorLimit);
}

export function parseApifyCoregentFollowerDataset(
    items: Array<Record<string, unknown>>,
    username: string,
    kind: ApifyRelationshipKind,
    actorLimit: number
) {
    if (kind !== 'followers') throw new Error('SCRAPING_SCHEMA_ERROR: invalid Coregent followers summary.');
    return parseApifyCoregentRelationshipDataset(items, username, kind, actorLimit);
}

function parseApifyCoregentRelationshipDataset(
    items: Array<Record<string, unknown>>, username: string, kind: ApifyRelationshipKind, actorLimit: number
) {
    const relationshipType = kind === 'followers' ? 'FOLLOWER' : 'FOLLOWING';
    const summaries = items.filter(item => item.rowType === 'summary');
    const summary = coregentFollowingSummarySchema.safeParse(summaries[0]);
    if (summaries.length !== 1 || !summary.success || summary.data.relationshipType !== relationshipType
        || summary.data.sourceProfile.username.toLowerCase() !== username.toLowerCase()
        || summary.data.coverage.rowsReturned !== items.length - 1 || items.length > actorLimit + 1) {
        throw new Error(`SCRAPING_SCHEMA_ERROR: invalid Coregent ${kind} summary.`);
    }
    const rows = items.filter(item => item.rowType !== 'summary').map(item => {
        const parsed = coregentFollowingRowSchema.safeParse(item);
        if (!parsed.success || parsed.data.relationshipType !== relationshipType
            || parsed.data.sourceProfile.username.toLowerCase() !== username.toLowerCase()
            || String(parsed.data.sourceProfile.id) !== String(summary.data.sourceProfile.id)) {
            throw new Error(`SCRAPING_SCHEMA_ERROR: invalid Coregent ${kind} row.`);
        }
        const user = parsed.data.user;
        return {
            username: user.username,
            providerUserId: String(user.id),
            fullName: user.fullName || undefined,
            profilePicUrl: user.profilePicUrl?.trim() || undefined,
            isPrivate: user.isPrivate,
            isVerified: user.isVerified,
        };
    });
    assertConsistentFollowerIdentities(rows);
    return rows;
}

function relationshipDefinition(
    env: Record<string, string | undefined>,
    includeUserIds: boolean
): ApifyRelationshipActorDefinition {
    return {
        logicalProvider: 'apify',
        credentialSlot: selectApifyCredentialSlot(env),
        actorId: APIFY_RELATIONSHIP_ACTOR_ID,
        actorBuild: relationshipBuildSetting(env),
        actorConcurrency: integerSetting(env, 'APIFY_ACTOR_CONCURRENCY', 2, 1, 10),
        minimumLimit: 25,
        maximumLimit: integerSetting(
            env,
            'APIFY_RELATIONSHIP_MAX_RESULTS_PER_OPERATION',
            1_200,
            1,
            500_000
        ),
        maximumMetadataItems: 0,
        maximumEstimatedCostUsd: numberSetting(
            env,
            'APIFY_RELATIONSHIP_MAX_ESTIMATED_COST_USD_PER_OPERATION',
            1.1,
            0.00000001,
            100_000
        ),
        datasetReadRetries: integerSetting(env, 'APIFY_DATASET_READ_RETRIES', 5, 0, 8),
        datasetRetryBaseDelayMs: integerSetting(
            env,
            'APIFY_DATASET_RETRY_BASE_DELAY_MS',
            500,
            0,
            30_000
        ),
        minimumUniqueRatio: numberSetting(
            env,
            'APIFY_RELATIONSHIP_MIN_UNIQUE_RATIO',
            0.95,
            0,
            1
        ),
        // Apify counts READY scheduler time against the Actor timeout. Keep the
        // platform run alive across the worker's bounded 240-second retries.
        timeoutSecs: integerSetting(env, 'APIFY_RELATIONSHIP_TIMEOUT_SECS', 900, 30, 3_600),
        estimatedCostPerResultUsd: numberSetting(
            env,
            'APIFY_RELATIONSHIP_ESTIMATED_COST_PER_RESULT_USD',
            0.00085,
            0,
            100
        ),
        buildInput: (username, kind, resultsLimit) => ({
            Account: [username],
            resultsLimit,
            dataToScrape: kind === 'followers' ? 'Followers' : 'Followings',
        }),
        parseDataset: (items, username, kind, limit) =>
            parseApifyRelationshipDataset(items, username, kind, limit, includeUserIds),
    };
}

const followerSupplementRowSchema = z.object({
    sourceUsername: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    listType: z.enum(['followers', 'following']),
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    id: decimalIdSchema,
    fullName: z.string().nullish(),
    profilePicUrl: z.string().nullish(),
    isPrivate: z.boolean(),
    isVerified: z.boolean(),
});

const followerSupplementSummarySchema = z.object({
    sourceUsername: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    listType: z.enum(['followers', 'following']),
    counter: z.number().int(),
    asked: z.number().int(),
    delivered: z.number().int().nonnegative(),
    filteredOut: z.literal(0),
    isPrivate: z.literal(false),
});

export function parseApifyFollowerSupplementDataset(
    items: Array<Record<string, unknown>>,
    username: string,
    kind: ApifyRelationshipKind,
    actorLimit: number
) {
    const rows = [];
    let delivered: number | undefined;
    for (const item of items) {
        if (item.rowType === 'summary') {
            const summary = followerSupplementSummarySchema.safeParse(item);
            if (delivered !== undefined || !summary.success || summary.data.listType !== kind
                || summary.data.sourceUsername.toLowerCase() !== username.toLowerCase()
                || summary.data.counter !== actorLimit || summary.data.asked !== actorLimit) {
                throw new Error('SCRAPING_INCOMPLETE_ERROR: follower supplement summary differs from the frozen count.');
            }
            delivered = summary.data.delivered;
            continue;
        }
        const parsed = followerSupplementRowSchema.safeParse(item);
        if (!parsed.success || parsed.data.listType !== kind
            || parsed.data.sourceUsername.toLowerCase() !== username.toLowerCase()) {
            throw new Error('SCRAPING_SCHEMA_ERROR: invalid follower supplement row.');
        }
        rows.push({
            username: parsed.data.username,
            providerUserId: String(parsed.data.id),
            fullName: parsed.data.fullName ?? undefined,
            profilePicUrl: parsed.data.profilePicUrl?.trim() || undefined,
            isPrivate: parsed.data.isPrivate,
            isVerified: parsed.data.isVerified,
        });
    }
    if (rows.length > actorLimit || delivered !== rows.length) {
        throw new Error('SCRAPING_INCOMPLETE_ERROR: follower supplement rows differ from its summary.');
    }
    assertConsistentFollowerIdentities(rows);
    return rows;
}

function followerSupplementDefinition(
    primary: ApifyRelationshipActorDefinition
): ApifyRelationshipActorDefinition {
    return {
        ...primary,
        actorId: APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID,
        actorBuild: APIFY_FOLLOWER_SUPPLEMENT_BUILD,
        minimumLimit: 1,
        maximumMetadataItems: 1,
        estimatedCostPerResultUsd: APIFY_FOLLOWER_SUPPLEMENT_COST_PER_RESULT_USD,
        maximumEstimatedCostUsd: 1.6,
        buildInput: (username, kind, resultsLimit) => ({
            usernames: [username],
            listType: kind,
            maxPerProfile: resultsLimit,
            includeProfiles: false,
            includeEngagement: false,
            includeContacts: false,
            includeAbout: false,
            skipPrivate: false,
            onlyVerified: false,
            accountType: 'any',
        }),
        parseDataset: parseApifyFollowerSupplementDataset,
    };
}

function publicSignalFollowingDefinition(
    primary: ApifyRelationshipActorDefinition
): ApifyRelationshipActorDefinition {
    return {
        ...primary,
        actorId: APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID,
        actorBuild: '0.2.14',
        serverStartErrorsAreAmbiguous: true,
        minimumLimit: 1,
        timeoutSecs: 240,
        estimatedCostPerResultUsd: 0.0005,
        buildInput: (username, _kind, resultsLimit) => ({ Account: [username], resultsLimit }),
        verifyStoredInput: (value, submitted) => {
            const schema = z.object({
                Account: z.tuple([z.string()]),
                resultsLimit: z.number().int(),
                continuationToken: z.literal('').nullish(),
            });
            const stored = schema.safeParse(value);
            const expected = schema.parse(submitted);
            return stored.success && stored.data.Account[0] === expected.Account[0]
                && stored.data.resultsLimit === expected.resultsLimit;
        },
        parseDataset: (items, username, kind, limit) => parseApifyRelationshipDataset(
            items.map(item => ({ type: 'following', ...item })), username, kind, limit, true,
            publicSignalRelationshipItemSchema
        ),
    };
}

function officialRelationshipDefinition(
    primary: ApifyRelationshipActorDefinition
): ApifyRelationshipActorDefinition {
    return {
        ...primary,
        actorId: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
        actorBuild: APIFY_OFFICIAL_RELATIONSHIP_BUILD,
        minimumLimit: 1,
        maximumLimit: Math.min(primary.maximumLimit, 1_200),
        maximumEstimatedCostUsd: 2.4,
        estimatedCostPerResultUsd: APIFY_OFFICIAL_RELATIONSHIP_COST_PER_RESULT_USD,
        buildInput: (username, kind, resultsLimit) => ({
            usernames: [username],
            resultsLimit,
            dataToScrape: kind,
        }),
        parseDataset: parseApifyOfficialRelationshipDataset,
    };
}

function coregentRelationshipDefinition(
    primary: ApifyRelationshipActorDefinition,
    kind: ApifyRelationshipKind
): ApifyRelationshipActorDefinition {
    return {
        ...primary,
        actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID,
        actorBuild: APIFY_COREGENT_FOLLOWING_BUILD,
        ...(kind === 'followers' ? { memoryMbytes: 1_024 } : {}),
        minimumLimit: 1,
        maximumLimit: Math.min(primary.maximumLimit, 1_200),
        maximumMetadataItems: 1,
        estimatedCostPerResultUsd: APIFY_COREGENT_FOLLOWING_COST_PER_RESULT_USD,
        maximumEstimatedCostUsd: APIFY_COREGENT_FOLLOWING_MAX_CHARGE_USD,
        timeoutSecs: APIFY_COREGENT_FOLLOWING_TIMEOUT_SECS,
        buildInput: (username, _kind, resultsLimit) => ({
            profiles: [username],
            ...(kind === 'following'
                ? { relationshipType: 'FOLLOWING', maxFollowingPerProfile: resultsLimit }
                : { relationshipType: 'FOLLOWERS', maxFollowersPerProfile: resultsLimit }),
            includePrivateAccounts: true,
            includeProfileMetrics: false,
            verifiedOnly: false,
            maxConcurrency: 1,
            maxRetries: 0,
            proxyConfiguration: { useApifyProxy: false },
        }),
        parseDataset: kind === 'following' ? parseApifyCoregentFollowingDataset : parseApifyCoregentFollowerDataset,
        readCoverageEvidence: readApifyCoregentRelationshipCoverage,
    };
}

type OrdinaryPreflightReader = (
    username: string, context?: ProviderCallContext,
) => Promise<OrdinaryPreflightProfile | null>;

export function makeApifyProvider(
    deps: ApifyProviderDeps = {},
): ScraperProvider & {
    getProfile(
        username: string,
        context?: ProviderCallContext,
        options?: ApifyProfileReadOptions,
    ): Promise<InstagramProfile | null>;
    getOrdinaryPreflightProfile: OrdinaryPreflightReader;
} {
    const env = deps.env ?? process.env;
    const client = (credentialSlot?: ProviderCallContext['credentialSlot']) =>
        deps.client ?? getApifyClient(env, credentialSlot);
    const profileSettings = () => ({
        credentialSlot: selectApifyCredentialSlot(env),
        actorConcurrency: integerSetting(env, 'APIFY_ACTOR_CONCURRENCY', 2, 1, 10),
        timeoutSecs: integerSetting(env, 'APIFY_PROFILE_TIMEOUT_SECS', 300, 30, 3_600),
        datasetReadRetries: integerSetting(env, 'APIFY_DATASET_READ_RETRIES', 5, 0, 8),
        datasetRetryBaseDelayMs: integerSetting(
            env,
            'APIFY_DATASET_RETRY_BASE_DELAY_MS',
            500,
            0,
            30_000
        ),
        estimatedCostPerResultUsd: numberSetting(
            env,
            'APIFY_PROFILE_ESTIMATED_COST_PER_RESULT_USD',
            0.0026,
            0,
            100
        ),
        maximumEstimatedCostUsd: numberSetting(
            env,
            'APIFY_PROFILE_MAX_ESTIMATED_COST_USD_PER_OPERATION',
            1,
            0.00000001,
            100_000
        ),
    });

    function profileMaximumChargeUsd(
        resultLimit: number,
        settings: ReturnType<typeof profileSettings>
    ): number {
        const estimate = resultLimit * settings.estimatedCostPerResultUsd;
        if (estimate > settings.maximumEstimatedCostUsd + Number.EPSILON) {
            throw new Error(
                'SCRAPING_BUDGET_ERROR: Apify profile estimated-cost ceiling would be exceeded.'
            );
        }
        return Number(estimate.toFixed(12));
    }

    async function getSingleProfile<T extends { username: string }>(
        username: string,
        includePosts: boolean,
        invocationWaitLimitSecs: number | undefined,
        context: ProviderCallContext | undefined,
        project: (row: Record<string, unknown>, posts: 'full' | 'preview' | 'summary') => T,
        readDatasetWhileCheckpointing = false,
    ): Promise<T | null> {
        const settings = profileSettings();
        let effectiveInvocationWaitLimitSecs = invocationWaitLimitSecs;
        if (context?.invocationDeadlineAtMs !== undefined) {
            const waitBudgetMs = context.invocationDeadlineAtMs
                - Date.now()
                - APIFY_PROFILE_DATASET_HEADROOM_MS;
            if (waitBudgetMs < 1_000) {
                await context.checkFreshStartWindow?.();
                throw profileRunPending(
                    'Apify profile invocation deadline is too close; retry the checkpointed run.'
                );
            }
            effectiveInvocationWaitLimitSecs = Math.min(
                effectiveInvocationWaitLimitSecs ?? APIFY_PROFILE_SUMMARY_WAIT_LIMIT_SECS,
                Math.floor(waitBudgetMs / 1_000)
            );
        }
        const configuredMaximumChargeUsd = profileMaximumChargeUsd(1, settings);
        const maximumChargeUsd = context?.maxChargeUsd ?? (
            includePosts
                ? configuredMaximumChargeUsd
                : Math.min(configuredMaximumChargeUsd, APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD)
        );
        if (
            !includePosts
            && maximumChargeUsd > APIFY_PROFILE_SUMMARY_MAX_CHARGE_USD + Number.EPSILON
            // An expired B-lite fence may resume its existing full-profile run
            // through the ordinary preflight summary path.
            && !((context?.resumeRunId || context?.startReserved)
                && maximumChargeUsd === APIFY_PROFILE_SUMMARY_RUN_MAX_CHARGE_USD)
        ) {
            throw new Error(
                'SCRAPING_BUDGET_ERROR: Apify profile summary charge exceeds its fixed ceiling.'
            );
        }
        const runMaximumChargeUsd = includePosts
            ? maximumChargeUsd
            : APIFY_PROFILE_SUMMARY_RUN_MAX_CHARGE_USD;
        const apify = client(context?.credentialSlot);
        const durableRun = hasDurableProfileRunCheckpoint(context);
        const readDataset = (datasetId: string) => waitForSettledApifyProfileDataset(
            apify,
            datasetId,
            1,
            settings,
            context?.invocationDeadlineAtMs,
        );
        let previewDataset: ReturnType<typeof readDataset> | undefined;
        let run;
        try {
            run = await runWithApifyActorSlot(
                settings.actorConcurrency,
                () => {
                    throwIfApifyQueuedStartCancelled(context);
                    context?.recordUsage({ request_count: 1 });
                    return startOrResumeApifyActor(
                        apify,
                        APIFY_PROFILE_ACTOR_ID,
                        { usernames: [username] },
                        {
                            logicalProvider: 'apify',
                            credentialSlot: settings.credentialSlot,
                            timeoutSecs: settings.timeoutSecs,
                            // Apify can report ABORTED when the one profile charge lands
                            // exactly on its runtime cap. Keep narrow execution headroom;
                            // the durable billing ceiling above remains fixed at $0.0026.
                            maxItems: 2,
                            maxTotalChargeUsd: maximumChargeUsd,
                            executionMaxTotalChargeUsd: runMaximumChargeUsd,
                            ...(readDatasetWhileCheckpointing
                                ? {
                                    onSuccessfulDataset: (datasetId: string) => {
                                        previewDataset = readDataset(datasetId);
                                        void previewDataset.catch(() => undefined);
                                    },
                                }
                                : {}),
                            ...(effectiveInvocationWaitLimitSecs === undefined
                                ? {}
                                : { invocationWaitLimitSecs: effectiveInvocationWaitLimitSecs }),
                        },
                        context
                    );
                }
            );
        } catch (error) {
            if (
                error instanceof Error
                && (
                    error.message.startsWith('SCRAPING_AMBIGUOUS_START_ERROR:')
                    || error.message === APIFY_PROVIDER_START_REJECTED_ERROR_CODE
                    || error.message.startsWith('SCRAPING_RUN_CHECKPOINT_ERROR:')
                    || error.message.startsWith('SCRAPING_RUN_PENDING_ERROR:')
                    || error.message === APIFY_PROVIDER_QUOTA_ERROR_CODE
                    || error.message.startsWith('ANALYSIS_PERSISTENCE_ERROR:')
                    || error.message.startsWith('PREFLIGHT_PROVIDER_RUN_PERSISTENCE_ERROR:')
                    || isApifyProviderLifecycleError(error)
                    || isApifyQueuedStartCancellation(error)
                    || error.message.startsWith('SCRAPING_CONFIG_ERROR:')
                    || error.message.startsWith('SCRAPING_BUDGET_ERROR:')
                    || error.message.startsWith('SCRAPING_SCHEMA_ERROR:')
                )
            ) {
                throw error;
            }
            throw new Error('SCRAPING_ERROR: Apify profile actor transport request failed.');
        }
        if (run.status !== 'SUCCEEDED') {
            if (durableRun && RESUMABLE_APIFY_STATUSES.has(run.status)) {
                throw profileRunPending(
                    `Apify profile run status=${run.status}; retry the checkpointed run.`
                );
            }
            throw new Error(`${APIFY_PROFILE_TERMINAL_RUN_ERROR_PREFIX}${run.status}).`);
        }
        if (!run.defaultDatasetId) {
            throw new Error('SCRAPING_SCHEMA_ERROR: Apify profile run에 defaultDatasetId가 없습니다.');
        }
        await context?.onProviderDatasetResolved?.(run.defaultDatasetId);

        let page;
        try {
            page = await (previewDataset ?? readDataset(run.defaultDatasetId));
        } catch (error) {
            if (
                durableRun
                && isTypedScrapingError(error, 'SCRAPING_INCOMPLETE_ERROR:', 'SCRAPING_ERROR:')
            ) {
                throw profileRunPending(
                    'Apify profile dataset is not yet readable; retry the checkpointed run.'
                );
            }
            throw error;
        }
        context?.recordUsage({
            estimated_cost_usd: page.items.length * settings.estimatedCostPerResultUsd,
        });
        const { items } = page;
        if (items.length === 0) {
            if (durableRun) {
                throw profileRunPending(
                    'Apify profile dataset is empty; retry the checkpointed run.'
                );
            }
            throw new Error(
                'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset is empty without explicit not-found evidence.'
            );
        }
        if (items.length > 1) {
            throw new Error('SCRAPING_SCHEMA_ERROR: 단일 프로필 요청에 여러 결과가 반환되었습니다.');
        }
        context?.recordUsage({ result_count: 1 });
        const explicitNotFound = profileNotFoundEnvelopeSchema.safeParse(items[0]);
        if (explicitNotFound.success) {
            if (explicitNotFound.data.username.toLowerCase() !== username.toLowerCase()) {
                throw new Error('SCRAPING_SCHEMA_ERROR: Apify not-found username mismatch.');
            }
            return null;
        }
        if (
            items[0]?.error === 'no_items'
            && attributedProfileActorErrorUsername(items[0]) === username.toLowerCase()
        ) {
            // The Actor finished and identified the target, but supplied no evidence of nonexistence.
            throw new Error(APIFY_PROFILE_NO_ITEMS_ERROR);
        }
        const posts = !includePosts ? 'summary' : context?.preflightPreview ? 'preview' : 'full';
        const profile = project(items[0] as Record<string, unknown>, posts);
        if (profile.username.toLowerCase() !== username.toLowerCase()) {
            throw new Error('SCRAPING_SCHEMA_ERROR: Apify profile username이 요청과 다릅니다.');
        }
        return profile;
    }

    async function getProfile(
        username: string,
        context?: ProviderCallContext,
        options?: ApifyProfileReadOptions
    ): Promise<InstagramProfile | null> {
        // getSingleProfile checks the resumed run, dataset, and exact account before returning.
        const project = options?.allowIncompletePostsForAdmission && context?.resumeRunId
            && !context.preflightPreview ? mapExistingAdmissionProfile : mapProfile;
        return getSingleProfile(username, true, undefined, context, project);
    }

    async function getProfileSummary(
        username: string,
        context?: ProviderCallContext
    ): Promise<InstagramProfile | null> {
        return getSingleProfile(username, false, summaryWaitLimit(context), context, mapProfile);
    }

    function summaryWaitLimit(context?: ProviderCallContext): number {
        return Math.min(context?.invocationWaitLimitSecs ?? APIFY_PROFILE_SUMMARY_WAIT_LIMIT_SECS,
            APIFY_PROFILE_SUMMARY_WAIT_LIMIT_SECS);
    }

    const getOrdinaryPreflightProfile: OrdinaryPreflightReader = (username, context) => {
        const preview = context?.preflightPreview === true;
        return getSingleProfile(username, preview, preview ? undefined : summaryWaitLimit(context),
            context, mapOrdinaryPreflightProfile, preview);
    };

    async function collectProfilesBatch(
        usernames: string[],
        batchSize: number = 10,
        context?: ProviderCallContext
    ): Promise<ParsedApifyProfileDataset> {
        if (!Number.isInteger(batchSize) || batchSize <= 0) {
            throw new Error('SCRAPING_CONFIG_ERROR: batchSize는 양의 정수여야 합니다.');
        }
        const canonicalRequested = usernames.map(username => username.trim().toLowerCase());
        if (new Set(canonicalRequested).size !== canonicalRequested.length) {
            throw new Error(
                'SCRAPING_CONFIG_ERROR: duplicate Apify profile username request.'
            );
        }
        if (
            (context?.resumeRunId || context?.onRunStarted)
            && usernames.length > batchSize
        ) {
            throw new Error(
                'SCRAPING_CONFIG_ERROR: a durable Apify profile operation must fit in one batch.'
            );
        }
        const settings = profileSettings();
        const apify = client(context?.credentialSlot);
        const profilesByUsername = new Map<string, InstagramProfile>();
        const failuresByUsername = new Map<string, Error>();
        const notFoundUsernames = new Set<string>();
        let datasetContaminated = false;
        const durableRun = hasDurableProfileRunCheckpoint(context);
        for (let i = 0; i < usernames.length; i += batchSize) {
            const batch = usernames.slice(i, i + batchSize);
            const maximumChargeUsd = context?.maxChargeUsd
                ?? profileMaximumChargeUsd(batch.length, settings);
            let run;
            try {
                run = await runWithApifyActorSlot(
                    settings.actorConcurrency,
                    async () => {
                        throwIfApifyQueuedStartCancelled(context);
                        context?.recordUsage({ request_count: 1 });
                        // Apify executes the whole batch remotely, so expose one real
                        // representative only after the Actor slot is actually acquired.
                        if (batch[0]) await reportProfileStart(context, batch[0]);
                        return startOrResumeApifyActor(
                            apify,
                            APIFY_PROFILE_ACTOR_ID,
                            { usernames: batch },
                            {
                                logicalProvider: 'apify',
                                credentialSlot: settings.credentialSlot,
                                timeoutSecs: settings.timeoutSecs,
                                // Avoid turning an exactly complete batch into ABORTED at
                                // the platform boundary. Billing remains capped to the
                                // requested batch and the dataset parser rejects extras.
                                maxItems: batch.length + 1,
                                maxTotalChargeUsd: maximumChargeUsd,
                            },
                            context
                        );
                    }
                );
            } catch (error) {
                if (isTypedScrapingError(
                    error,
                    'SCRAPING_AMBIGUOUS_START_ERROR:',
                    APIFY_PROVIDER_START_REJECTED_ERROR_CODE,
                    'SCRAPING_RUN_CHECKPOINT_ERROR:',
                    'SCRAPING_RUN_PENDING_ERROR:',
                    APIFY_PROVIDER_QUOTA_ERROR_CODE,
                    'ANALYSIS_PERSISTENCE_ERROR:',
                    'ANALYSIS_V2_PROGRESS_',
                    'SCRAPING_CONFIG_ERROR:',
                    'SCRAPING_BUDGET_ERROR:',
                    'SCRAPING_SCHEMA_ERROR:'
                )
                    || isApifyProviderLifecycleError(error)
                    || isApifyQueuedStartCancellation(error)
                ) {
                    throw error;
                }
                if (
                    durableRun
                    && isTypedScrapingError(
                        error,
                        'SCRAPING_ERROR: Apify run status request failed.'
                    )
                ) {
                    throw profileRunPending(
                        'Apify profile run status is not yet observable; retry the checkpointed run.'
                    );
                }
                throw new Error('SCRAPING_ERROR: Apify profile actor transport request failed.');
            }
            if (run.status !== 'SUCCEEDED') {
                if (durableRun && RESUMABLE_APIFY_STATUSES.has(run.status)) {
                    throw profileRunPending(
                        `Apify profile run status=${run.status}; retry the checkpointed run.`
                    );
                }
                throw new Error(`SCRAPING_ERROR: Apify profile actor status=${run.status}`);
            }
            if (!run.defaultDatasetId) {
                throw new Error('SCRAPING_SCHEMA_ERROR: Apify profile run에 defaultDatasetId가 없습니다.');
            }
            await context?.onProviderDatasetResolved?.(run.defaultDatasetId);
            let page;
            try {
                page = await waitForSettledApifyProfileDataset(
                    apify,
                    run.defaultDatasetId,
                    batch.length,
                    settings
                );
            } catch (error) {
                if (
                    durableRun
                    && isTypedScrapingError(
                        error,
                        'SCRAPING_ERROR:',
                        'SCRAPING_INCOMPLETE_ERROR:'
                    )
                ) {
                    throw profileRunPending(
                        'Apify profile dataset is not yet readable; retry the checkpointed run.'
                    );
                }
                throw error;
            }
            context?.recordUsage({
                estimated_cost_usd: page.items.length * settings.estimatedCostPerResultUsd,
            });
            const parsed = parseApifyProfileDataset(page.items, batch);
            for (const [key, profile] of parsed.profilesByUsername) {
                profilesByUsername.set(key, profile);
            }
            for (const [key, error] of parsed.failuresByUsername) {
                failuresByUsername.set(key, error);
            }
            for (const key of parsed.notFoundUsernames) {
                notFoundUsernames.add(key);
            }
            datasetContaminated ||= parsed.datasetContaminated;
        }
        return {
            profilesByUsername,
            failuresByUsername,
            notFoundUsernames,
            datasetContaminated,
        };
    }

    async function getProfilesBatch(
        usernames: string[],
        batchSize: number = 10,
        context?: ProviderCallContext
    ): Promise<InstagramProfile[]> {
        const collected = await collectProfilesBatch(usernames, batchSize, context);
        const firstFailure = collected.failuresByUsername.values().next().value;
        if (firstFailure) throw firstFailure;
        if (collected.datasetContaminated) {
            throw new Error('SCRAPING_SCHEMA_ERROR: Apify profile dataset contains invalid rows.');
        }
        const results = [...collected.profilesByUsername.values()];
        context?.recordUsage({ result_count: results.length });
        const requested = new Set(usernames.map(username => username.toLowerCase()));
        const ambiguousOmissions = [...requested].filter(username => (
            !collected.profilesByUsername.has(username)
            && !collected.notFoundUsernames.has(username)
        ));
        if (ambiguousOmissions.length > 0) {
            if (hasDurableProfileRunCheckpoint(context)) {
                throw profileRunPending(
                    'Apify profile dataset omitted accounts without explicit not-found evidence.'
                );
            }
            throw new Error(
                'SCRAPING_INCOMPLETE_ERROR: Apify profile dataset omitted accounts without explicit not-found evidence.'
            );
        }
        return results;
    }

    async function getProfilesBatchOutcomes(
        usernames: string[],
        batchSize: number = 10,
        context?: ProviderCallContext
    ): Promise<ProfileAttemptResult[]> {
        const startedAt = Date.now();
        const collected = await collectProfilesBatch(usernames, batchSize, context);
        const latencyMs = profileAttemptLatency(startedAt);
        const results = buildApifyProfileAttemptResults(usernames, collected, latencyMs);
        for (const result of results) {
            if (result.outcome.status === 'success' && 'profile' in result) {
                await reportProfileResolved(context, result.profile);
            }
        }
        context?.recordUsage({
            result_count: results.filter(result => result.outcome.status === 'success').length,
        });
        return results;
    }

    async function collectRelationship(
        username: string,
        limit: number,
        kind: ApifyRelationshipKind,
        context?: ProviderCallContext
    ) {
        const primary = relationshipDefinition(env, context?.includeRelationshipUserIds === true);
        let definition = primary;
        if (context?.actorId === APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID) {
            definition = officialRelationshipDefinition(primary);
        } else if (context?.actorId === APIFY_PUBLIC_SIGNAL_FOLLOWING_ACTOR_ID) {
            if (kind !== 'following' || context.credentialSlot !== 'secondary'
                || context.maxChargeUsd !== publicSignalFollowingChargeCap(limit)
                || !context.resumeRunId && !(context.onBeforeRunStart && context.onRunStarted)) {
                throw new Error('SCRAPING_CONFIG_ERROR: Public Signal following requires the paid recovery fence.');
            }
            definition = publicSignalFollowingDefinition(primary);
        } else if (context?.actorId === APIFY_FOLLOWER_SUPPLEMENT_ACTOR_ID) {
            if (kind === 'following' && (context.credentialSlot !== 'secondary'
                || !context.resumeRunId && !(context.onBeforeRunStart && context.onRunStarted))) {
                throw new Error('SCRAPING_CONFIG_ERROR: supplementary following requires a paid recovery fence.');
            }
            definition = followerSupplementDefinition(primary);
        } else if (context?.actorId === APIFY_COREGENT_FOLLOWING_ACTOR_ID) {
            if (kind === 'followers'
                && (context.credentialSlot !== 'secondary'
                    || !context.resumeRunId && !(context.onBeforeRunStart && context.onRunStarted))) {
                throw new Error('SCRAPING_CONFIG_ERROR: Coregent followers requires a paid recovery fence.');
            }
            definition = coregentRelationshipDefinition(primary, kind);
        }
        return runApifyRelationshipActor(
            client(context?.credentialSlot),
            definition,
            username,
            kind,
            limit,
            context
        );
    }

    return {
        name: 'apify',
        paid: true,
        getProfileSummary,
        getProfile,
        getOrdinaryPreflightProfile,
        getFollowers: (username, limit, context) =>
            collectRelationship(username, limit, 'followers', context),
        getFollowing: (username, limit, context) =>
            collectRelationship(username, limit, 'following', context),
        getProfilesBatch,
        getProfilesBatchOutcomes,
    };
}

export const apifyProvider = makeApifyProvider();

async function finishDirectProfileInvocation(context?: ProviderCallContext): Promise<void> {
    // Direct preflight reads bypass scraper.runAttempt. Close the local renewal without changing
    // the provider result, including when polling or reading the existing Actor run failed.
    try {
        await context?.onInvocationFinished?.();
    } catch {
        // Durable ownership remains fenced.
    }
}

export async function getApifyOrdinaryPreflightProfile(
    username: string, context?: ProviderCallContext,
): Promise<OrdinaryPreflightProfile | null> {
    try {
        return await apifyProvider.getOrdinaryPreflightProfile(username, context);
    } finally {
        await finishDirectProfileInvocation(context);
    }
}

export async function getApifyProfile(
    username: string,
    context?: ProviderCallContext,
    options?: ApifyProfileReadOptions
): Promise<InstagramProfile | null> {
    if (!apifyProvider.getProfile) {
        throw new Error('SCRAPING_CONFIG_ERROR: Apify full profile capability is unavailable.');
    }
    try {
        return await (options
            ? apifyProvider.getProfile(username, context, options)
            : apifyProvider.getProfile(username, context));
    } finally {
        await finishDirectProfileInvocation(context);
    }
}

export async function getApifyProfileSummary(
    username: string,
    context?: ProviderCallContext
): Promise<InstagramProfile | null> {
    if (!apifyProvider.getProfileSummary) {
        throw new Error('SCRAPING_CONFIG_ERROR: Apify summary capability is unavailable.');
    }
    try {
        return await apifyProvider.getProfileSummary(username, context);
    } finally {
        await finishDirectProfileInvocation(context);
    }
}
