import { z } from 'zod';
import { INSTAGRAM_USERNAME_PATTERN } from '@/lib/services/instagram/username';
import type { CherryDirection, CherryListAccount } from './detection';

/**
 * Shapes of the actors Cherry uses. Parsing keeps the stable account ID that other paths drop.
 * Row prices are what the 'secondary' account (SCALE plan, the actors' SILVER tier) is charged; the run records of
 * 2026-12-16 show exactly $0.00065 and $0.0014 a row. Ceilings are the highest (FREE) tier, so a plan change cannot
 * make a run stop short.
 */
export const CHERRY_RELATIONSHIP_USD_PER_ITEM = 0.00065;
const RELATIONSHIP_CHARGE_CEILING_PER_ITEM = 0.00085;
/** The official Apify Actor reads a first list that came back short once more (see checks.ts). */
export const CHERRY_OFFICIAL_RELATIONSHIP_USD_PER_ITEM = 0.0014;
const OFFICIAL_RELATIONSHIP_CHARGE_CEILING_PER_ITEM = 0.002;
/** coregent's Actor reads a daily list that came back short once more. Its start fee began 2026-12-16. */
export const CHERRY_COREGENT_RELATIONSHIP_USD_PER_ITEM = 0.001;
export const CHERRY_COREGENT_RELATIONSHIP_USD_PER_RUN = 0.005;
const COREGENT_RELATIONSHIP_CHARGE_CEILING_PER_ITEM = 0.00125;
const COREGENT_RELATIONSHIP_START_CEILING_USD = 0.1;
export const CHERRY_PROFILE_USD = 0.0026;
/** The actor rejects a smaller limit. */
export const CHERRY_LIST_MIN = 25;

const decimalId = z.union([z.string().regex(/^[1-9]\d{0,30}$/), z.number().int().positive().safe()])
    .transform(value => String(value));

const relationshipRow = z.object({
    username_scrape: z.string().trim().min(1),
    type: z.string().trim().min(1),
    id: decimalId,
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    full_name: z.string().nullish(),
    is_private: z.boolean(),
    is_verified: z.boolean(),
    profile_pic_url: z.string().nullish(),
}).passthrough();

const officialRelationshipRow = z.object({
    sourceUsername: z.string().trim().min(1),
    type: z.string().trim().min(1),
    userId: decimalId,
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    fullName: z.string().nullish(),
    isPrivate: z.boolean(),
    isVerified: z.boolean(),
    profilePicUrl: z.string().nullish(),
}).passthrough();

const coregentScope = z.object({
    relationshipType: z.enum(['FOLLOWING', 'FOLLOWER']),
    sourceProfile: z.object({ username: z.string().trim().min(1), id: decimalId }).passthrough(),
}).passthrough();
const coregentRow = coregentScope.extend({
    rowType: z.literal('relationship'),
    user: z.object({
        id: decimalId,
        username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
        fullName: z.string().nullish(),
        profilePicUrl: z.string().nullish(),
        isPrivate: z.boolean(),
        isVerified: z.boolean(),
    }).passthrough(),
});
const coregentSummary = coregentScope.extend({
    rowType: z.literal('summary'),
    coverage: z.object({ rowsReturned: z.number().int().nonnegative() }).passthrough(),
});

const httpsUrl = z.string().url().refine(value => value.startsWith('https://'));
const postRow = z.object({
    id: z.union([z.string(), z.number()]).transform(value => String(value)).optional(),
    shortCode: z.string().max(40).optional(),
    caption: z.string().nullish(),
    displayUrl: httpsUrl.nullish(),
    timestamp: z.string().nullish(),
    type: z.string().nullish(),
    // A carousel lists all its pictures, in order, in images and again as its children's displayUrl.
    images: z.array(z.unknown()).nullish(),
    childPosts: z.array(z.unknown()).nullish(),
}).passthrough();

const profileRow = z.object({
    id: decimalId,
    username: z.string().trim().regex(INSTAGRAM_USERNAME_PATTERN),
    fullName: z.string().nullish(),
    biography: z.string().nullish(),
    followersCount: z.number().int().nonnegative(),
    followsCount: z.number().int().nonnegative(),
    postsCount: z.number().int().nonnegative(),
    private: z.boolean(),
    verified: z.boolean(),
    profilePicUrl: httpsUrl.nullish(),
    profilePicUrlHD: httpsUrl.nullish(),
    latestPosts: z.array(z.unknown()).nullish(),
}).passthrough();

const notFoundRow = z.object({ username: z.string().trim().min(1) }).passthrough().and(z.union([
    z.object({ statusCode: z.literal(404) }).passthrough(),
    z.object({ errorCode: z.enum(['NOT_FOUND', 'not_found']) }).passthrough(),
    z.object({ error: z.literal('not_found') }).passthrough(),
]));

export interface CherryPost {
    id: string;
    shortCode: string | null;
    caption: string;
    /** The post's first picture (a carousel's first, a video's cover). */
    imageUrl: string | null;
    /** Every picture of the post in order, first one first: a carousel's all, otherwise the one. */
    imageUrls: string[];
    takenAt: string | null;
}

export interface CherryProfile {
    id: string;
    username: string;
    fullName: string | null;
    biography: string;
    followersCount: number;
    followingCount: number;
    postsCount: number;
    isPrivate: boolean;
    isVerified: boolean;
    profilePicUrl: string | null;
    posts: CherryPost[];
}

export function relationshipInput(username: string, direction: CherryDirection, limit: number) {
    return { Account: [username], resultsLimit: Math.max(CHERRY_LIST_MIN, limit),
        dataToScrape: direction === 'followers' ? 'Followers' : 'Followings' };
}

export function relationshipMaxCharge(limit: number): number {
    return Number((Math.max(CHERRY_LIST_MIN, limit) * RELATIONSHIP_CHARGE_CEILING_PER_ITEM).toFixed(6));
}

export function officialRelationshipInput(username: string, direction: CherryDirection, limit: number) {
    return { usernames: [username], resultsLimit: Math.max(1, limit), dataToScrape: direction };
}

export function officialRelationshipMaxCharge(limit: number): number {
    return Number((Math.max(1, limit) * OFFICIAL_RELATIONSHIP_CHARGE_CEILING_PER_ITEM).toFixed(6));
}

/** The official Actor's rows, in the same shape; an empty list comes back as one 'no_items' row. */
export function parseOfficialRelationshipRows(
    rows: readonly unknown[], username: string, direction: CherryDirection,
): CherryListAccount[] {
    if (rows.length === 1 && (rows[0] as { error?: unknown } | null)?.error === 'no_items') return [];
    const expected = direction === 'followers' ? 'follower' : 'following';
    const result = new Map<string, CherryListAccount>();
    for (const row of rows) {
        const parsed = officialRelationshipRow.safeParse(row);
        if (!parsed.success) throw new Error('CHERRY_RELATIONSHIP_SCHEMA');
        if (parsed.data.sourceUsername.toLowerCase() !== username.toLowerCase()
            || parsed.data.type.toLowerCase() !== expected) throw new Error('CHERRY_RELATIONSHIP_MISMATCH');
        if (result.has(parsed.data.userId)) continue;
        result.set(parsed.data.userId, {
            id: parsed.data.userId, username: parsed.data.username.toLowerCase(),
            fullName: parsed.data.fullName?.trim().slice(0, 120) || null,
            isPrivate: parsed.data.isPrivate, isVerified: parsed.data.isVerified,
            ...(parsed.data.profilePicUrl?.startsWith('https://') && { pictureUrl: parsed.data.profilePicUrl }),
        });
    }
    return [...result.values()];
}

/** The same input the paid analysis sends coregent's Actor. */
export function coregentRelationshipInput(username: string, direction: CherryDirection, limit: number) {
    const count = Math.max(1, limit);
    return {
        profiles: [username],
        ...(direction === 'following'
            ? { relationshipType: 'FOLLOWING', maxFollowingPerProfile: count }
            : { relationshipType: 'FOLLOWERS', maxFollowersPerProfile: count }),
        includePrivateAccounts: true, includeProfileMetrics: false, verifiedOnly: false,
        maxConcurrency: 1, maxRetries: 0, proxyConfiguration: { useApifyProxy: false },
    };
}

export function coregentRelationshipMaxCharge(limit: number): number {
    return Number((Math.max(1, limit) * COREGENT_RELATIONSHIP_CHARGE_CEILING_PER_ITEM + COREGENT_RELATIONSHIP_START_CEILING_USD).toFixed(6));
}

/** coregent's rows: one 'summary' row that counts the 'relationship' rows, which hold the accounts. */
export function parseCoregentRelationshipRows(
    rows: readonly unknown[], username: string, direction: CherryDirection,
): CherryListAccount[] {
    const type = direction === 'followers' ? 'FOLLOWER' : 'FOLLOWING';
    const summaries = rows.filter(row => (row as { rowType?: unknown } | null)?.rowType === 'summary');
    const summary = coregentSummary.safeParse(summaries[0]);
    if (summaries.length !== 1 || !summary.success || summary.data.coverage.rowsReturned !== rows.length - 1) {
        throw new Error('CHERRY_RELATIONSHIP_SCHEMA');
    }
    if (summary.data.relationshipType !== type || summary.data.sourceProfile.username.toLowerCase() !== username.toLowerCase()) {
        throw new Error('CHERRY_RELATIONSHIP_MISMATCH');
    }
    const result = new Map<string, CherryListAccount>();
    for (const row of rows) {
        if (row === summaries[0]) continue;
        const parsed = coregentRow.safeParse(row);
        if (!parsed.success) throw new Error('CHERRY_RELATIONSHIP_SCHEMA');
        if (parsed.data.relationshipType !== type
            || parsed.data.sourceProfile.username.toLowerCase() !== username.toLowerCase()) throw new Error('CHERRY_RELATIONSHIP_MISMATCH');
        const user = parsed.data.user;
        if (result.has(user.id)) continue;
        result.set(user.id, {
            id: user.id, username: user.username.toLowerCase(), fullName: user.fullName?.trim().slice(0, 120) || null,
            isPrivate: user.isPrivate, isVerified: user.isVerified,
            ...(user.profilePicUrl?.startsWith('https://') && { pictureUrl: user.profilePicUrl }),
        });
    }
    return [...result.values()];
}

/** Keeps the provider order; a repeated account keeps its first position. */
export function parseRelationshipRows(
    rows: readonly unknown[], username: string, direction: CherryDirection,
): CherryListAccount[] {
    const expected = direction === 'followers' ? ['followers'] : ['following', 'followings'];
    const result = new Map<string, CherryListAccount>();
    for (const row of rows) {
        const parsed = relationshipRow.safeParse(row);
        if (!parsed.success) throw new Error('CHERRY_RELATIONSHIP_SCHEMA');
        if (parsed.data.username_scrape.toLowerCase() !== username.toLowerCase()
            || !expected.includes(parsed.data.type.toLowerCase())) throw new Error('CHERRY_RELATIONSHIP_MISMATCH');
        if (result.has(parsed.data.id)) continue;
        result.set(parsed.data.id, {
            id: parsed.data.id, username: parsed.data.username.toLowerCase(),
            fullName: parsed.data.full_name?.trim().slice(0, 120) || null,
            isPrivate: parsed.data.is_private, isVerified: parsed.data.is_verified,
            ...(parsed.data.profile_pic_url?.startsWith('https://') && { pictureUrl: parsed.data.profile_pic_url }),
        });
    }
    return [...result.values()];
}

function parsePost(value: unknown): CherryPost | null {
    const parsed = postRow.safeParse(value);
    if (!parsed.success) return null;
    const { data } = parsed;
    const id = data.id ?? data.shortCode;
    if (!id) return null;
    const https = (value: unknown): value is string => httpsUrl.safeParse(value).success;
    const listed = (data.images ?? []).filter(https);
    const children = (data.childPosts ?? []).map(child => (child as { displayUrl?: unknown } | null)?.displayUrl).filter(https);
    const carousel = listed.length > 0 ? listed : children;
    const imageUrls = (carousel.length > 0 ? carousel : data.displayUrl ? [data.displayUrl] : []).slice(0, 20);
    return { id, shortCode: data.shortCode ?? null, caption: (data.caption ?? '').slice(0, 600),
        imageUrl: data.displayUrl ?? imageUrls[0] ?? null, imageUrls, takenAt: data.timestamp ?? null };
}

export type CherryProfileResult =
    | { status: 'found'; profile: CherryProfile }
    | { status: 'not_found' }
    | { status: 'unavailable' };

/** One result per requested username; a missing row is 'unavailable', never 'not found'. */
export function parseProfileRows(rows: readonly unknown[], usernames: readonly string[]): Map<string, CherryProfileResult> {
    const results = new Map<string, CherryProfileResult>(
        usernames.map(username => [username.toLowerCase(), { status: 'unavailable' } as const]),
    );
    for (const row of rows) {
        const found = profileRow.safeParse(row);
        if (found.success) {
            const { data } = found;
            const key = data.username.toLowerCase();
            if (!results.has(key)) continue;
            results.set(key, { status: 'found', profile: {
                id: data.id, username: key, fullName: data.fullName?.trim().slice(0, 120) || null,
                biography: (data.biography ?? '').slice(0, 500), followersCount: data.followersCount,
                followingCount: data.followsCount, postsCount: data.postsCount, isPrivate: data.private,
                isVerified: data.verified, profilePicUrl: data.profilePicUrlHD ?? data.profilePicUrl ?? null,
                posts: data.private ? [] : (data.latestPosts ?? []).map(parsePost)
                    .filter((post): post is CherryPost => post !== null).slice(0, 6),
            } });
            continue;
        }
        const missing = notFoundRow.safeParse(row);
        if (missing.success) {
            const key = missing.data.username.toLowerCase();
            if (results.has(key)) results.set(key, { status: 'not_found' });
        }
    }
    return results;
}

const reserved = new Set(['explore', 'reels', 'accounts', 'direct', 'stories', 'p', 'reel', 'tv', 'about', 'developer']);

/** Accepts an ID, an @ID, or a profile link. */
export function normalizeTargetUsername(input: string): string | null {
    let value = input.trim();
    if (/^(?:https?:\/\/)?(?:www\.)?instagram\.com\//i.test(value)) {
        try {
            value = new URL(/^https?:/i.test(value) ? value : `https://${value}`).pathname.split('/')[1] ?? '';
        } catch {
            return null;
        }
    }
    value = value.replace(/^@/, '').toLowerCase();
    return INSTAGRAM_USERNAME_PATTERN.test(value) && !reserved.has(value) ? value : null;
}
