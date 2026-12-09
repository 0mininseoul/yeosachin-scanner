import { randomUUID } from 'node:crypto';
import { createImageProxyPath } from '@/lib/services/media/image-proxy-token';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { collectCherryProfilesWithFallback } from './checks';
import { CherryDeferError } from './errors';
import type { CherryProfile, CherryProfileResult } from './instagram';
import { assertNoDatabaseError, cherryRpc } from './rpc';
import { isCherryTargetBlocked, loadCherrySettings, type CherrySettings } from './store';
import { analyzeCherryTarget, readStoredCherryAnalysis, type CherryTargetAnalysis } from './target-analysis';

const LEASE_SECONDS = 150;
/**
 * A one-profile read finishes in 41 seconds or less 99 times in 100; a run still going at 60 is stuck, so it ends
 * then and the read usually moves to 'secondary' inside the same 120-second call instead of after Apify's usual 300.
 */
const LOOKUP_RUN_TIMEOUT_SECONDS = 60;
const MAX_ATTEMPTS = 4;
/** A list this short says too little to be useful and is usually a new or empty account. */
const MIN_RELATIONSHIPS = 2;

export type CherryTargetResult = 'ok' | 'private' | 'not_found' | 'too_large' | 'too_small' | 'verified' | 'blocked' | 'unavailable';

export interface CherryTargetCheck {
    id: string;
    username: string;
    status: 'queued' | 'running' | 'done' | 'failed';
    result_code: CherryTargetResult | null;
    instagram_id: string | null;
    full_name: string | null;
    followers_count: number | null;
    following_count: number | null;
    posts_count: number | null;
    profile_pic_url: string | null;
    attempts: number;
    user_id: string | null;
    expires_at: string;
    analysis: CherryTargetAnalysis | null;
}

/** Everything a browser may be told about an account lookup. */
export interface CherryTargetView {
    id: string;
    status: 'pending' | 'done';
    result: 'ok' | 'private' | 'not_found' | 'too_large' | 'too_small' | 'verified' | 'blocked' | 'unavailable' | null;
    username: string;
    fullName: string | null;
    followersCount: number | null;
    followingCount: number | null;
    postsCount: number | null;
    imagePath: string | null;
    /** A private account shows its profile but cannot be monitored yet. */
    isPrivate: boolean;
    /** AI account summary for a public account; null when it was off, failed or not applicable. */
    analysis: CherryTargetAnalysis | null;
}

const IP_DAILY_LIMIT = 15;
const TOTAL_DAILY_LIMIT = 1000;

export async function requestTargetCheck(username: string, userId: string | null, ipHash: string): Promise<{ id: string; created: boolean } | 'limited'> {
    const result = await cherryRpc<{ outcome: string; id?: string; created?: boolean }>('cherry_request_target_check', {
        p_username: username, p_user: userId, p_ip_hash: ipHash, p_ip_daily_limit: IP_DAILY_LIMIT, p_total_daily_limit: TOTAL_DAILY_LIMIT,
    });
    return result.outcome === 'accepted' && result.id ? { id: result.id, created: result.created === true } : 'limited';
}

/**
 * Best effort: where the visitor came from, kept only on the lookup this request created. A reused lookup keeps the
 * entry of the visit that made it, and a failure here never fails the lookup.
 */
export async function recordTargetCheckEntry(
    id: string, entry: { source: string; detail: string | null; tags: Record<string, string> | null },
): Promise<void> {
    try {
        const { error } = await supabaseAdmin.from('cherry_target_checks')
            .update({ entry_source: entry.source, entry_detail: entry.detail, entry_tags: entry.tags })
            .eq('id', id).is('entry_source', null);
        if (error) console.warn('[cherry] lookup entry not recorded', error.code ?? 'unknown');
    } catch {
        console.warn('[cherry] lookup entry not recorded');
    }
}

/** The browser a new lookup came from, for the console's count per person; a failure never touches the lookup. */
export async function recordTargetCheckBrowser(id: string, browserId: string): Promise<void> {
    try {
        const { error } = await supabaseAdmin.from('cherry_target_checks').update({ browser_id: browserId }).eq('id', id).is('browser_id', null);
        if (error) console.warn('[cherry] lookup browser not recorded', error.code ?? 'unknown');
    } catch {
        console.warn('[cherry] lookup browser not recorded');
    }
}

type ClaimDb = Pick<typeof supabaseAdmin, 'from'>;

/**
 * A visitor who signs in owns the lookups they made signed out: every one from this browser, and the lookup the
 * sign-in came back to when it is from this browser or from before browsers were recorded. The console then shows the
 * member as the one who typed them, and the start page shows them only to that member. Best effort.
 */
export async function claimVisitorTargetChecks(
    userId: string, from: { browserId: string | null; checkId: string | null }, db: ClaimDb = supabaseAdmin,
): Promise<void> {
    try {
        const claim = () => db.from('cherry_target_checks').update({ user_id: userId }).is('user_id', null);
        const work = [];
        if (from.browserId) work.push(claim().eq('browser_id', from.browserId));
        if (from.checkId) {
            const one = claim().eq('id', from.checkId);
            // browserId is a checked UUID, so it is safe inside the filter.
            work.push(from.browserId ? one.or(`browser_id.is.null,browser_id.eq.${from.browserId}`) : one.is('browser_id', null));
        }
        const results = await Promise.all(work);
        if (results.some(result => result.error)) console.warn('[cherry] visitor lookups not claimed');
    } catch {
        console.warn('[cherry] visitor lookups not claimed');
    }
}

/** The row ID is an unguessable capability; a row already tied to a member is shown only to that member. */
export async function loadTargetCheck(id: string, userId: string | null): Promise<CherryTargetCheck | null> {
    const { data, error } = await supabaseAdmin.from('cherry_target_checks').select('*').eq('id', id).maybeSingle();
    assertNoDatabaseError('target_check', error);
    const row = data as CherryTargetCheck | null;
    if (!row || Date.parse(row.expires_at) <= Date.now() || (row.user_id && row.user_id !== userId)) return null;
    return row;
}

function proxiedImage(url: string | null): string | null {
    if (!url) return null;
    try {
        return createImageProxyPath(url) ?? null;
    } catch {
        return null;
    }
}

/** The columns a lookup's screen is drawn from. */
type CherryTargetViewRow = Pick<CherryTargetCheck,
    'id' | 'status' | 'result_code' | 'username' | 'full_name' | 'followers_count' | 'following_count' | 'posts_count' | 'profile_pic_url' | 'analysis'>;

export function targetView(row: CherryTargetViewRow): CherryTargetView {
    const done = row.status === 'done' || row.status === 'failed';
    // A private account shows the profile the provider returned, photo included (design §3-4).
    const visible = row.result_code === 'ok' || row.result_code === 'too_large' || row.result_code === 'private';
    return {
        id: row.id, status: done ? 'done' : 'pending', result: row.status === 'failed' ? 'unavailable' : row.result_code, username: row.username,
        fullName: visible ? row.full_name : null, followersCount: visible ? row.followers_count : null,
        followingCount: visible ? row.following_count : null, postsCount: visible ? row.posts_count : null,
        imagePath: visible ? proxiedImage(row.profile_pic_url) : null,
        isPrivate: row.result_code === 'private',
        analysis: row.result_code === 'ok' ? readStoredCherryAnalysis(row.analysis) : null,
    };
}

/** cherry_retention_batch clears a lookup's AI summary and photo address once it is this old. */
const LOOKUP_MEDIA_RETENTION_MS = 7 * 24 * 60 * 60_000;
const LOOKUP_ARMS = new Set(['bf', 'crush', 'ex']);
export type CherryLookupArm = 'bf' | 'crush' | 'ex';

/** The console's copy of the screen a lookup ended on. */
export interface CherryLookupPreview {
    /** What the start page was given for this lookup. */
    target: CherryTargetView;
    /** A member made the lookup, so the start page showed it signed in. */
    signedIn: boolean;
    /** The ad arm (`v`) the visit came through, which words the start page; null when the entry did not say. */
    arm: CherryLookupArm | null;
    /** The week-old clean-up took the photo and AI summary the visitor saw. */
    mediaRemoved: boolean;
}

export type CherryLookupPreviewRow = CherryTargetViewRow & Pick<CherryTargetCheck, 'user_id'> & {
    created_at: string; entry_source: string | null; entry_detail: string | null; entry_tags: unknown;
};

/** `v` from the stored tags, else the arm a Meta-ad entry kept as its detail ("crush" or "crush:<utm_content>"). */
function lookupArm(row: Pick<CherryLookupPreviewRow, 'entry_source' | 'entry_detail' | 'entry_tags'>): CherryLookupArm | null {
    const tags = row.entry_tags && typeof row.entry_tags === 'object' && !Array.isArray(row.entry_tags)
        ? row.entry_tags as Record<string, unknown> : null;
    if (typeof tags?.v === 'string' && LOOKUP_ARMS.has(tags.v)) return tags.v as CherryLookupArm;
    const detail = row.entry_source === 'meta_ad' ? row.entry_detail?.split(':')[0] : undefined;
    return detail && LOOKUP_ARMS.has(detail) ? detail as CherryLookupArm : null;
}

/**
 * The operator's copy of what the start page showed after a lookup, through the same `targetView`. Unlike the
 * visitor's route it has no 30-minute expiry or member check, and it carries no IP hash or contact details.
 */
export function targetLookupPreview(row: CherryLookupPreviewRow, nowMs = Date.now()): CherryLookupPreview {
    const target = targetView(row);
    const profileShown = target.result === 'ok' || target.result === 'private' || target.result === 'too_large';
    return {
        target, signedIn: row.user_id !== null, arm: lookupArm(row),
        mediaRemoved: profileShown && row.profile_pic_url === null && row.analysis === null
            && Date.parse(row.created_at) <= nowMs - LOOKUP_MEDIA_RETENTION_MS,
    };
}

export function judgeTarget(profile: CherryProfile, limits: { maxRelationships: number }): CherryTargetResult {
    if (profile.isPrivate) return 'private';
    // Verified accounts often return only the first page of a list.
    if (profile.isVerified) return 'verified';
    const total = profile.followersCount + profile.followingCount;
    if (total > limits.maxRelationships) return 'too_large';
    if (total < MIN_RELATIONSHIPS) return 'too_small';
    return 'ok';
}

async function claim(id: string): Promise<ClaimedTargetCheck | null> {
    const now = new Date();
    const { data: current, error: readError } = await supabaseAdmin.from('cherry_target_checks').select('attempts').eq('id', id).maybeSingle();
    assertNoDatabaseError('target_check_read', readError);
    if (!current) return null;
    const { data, error } = await supabaseAdmin.from('cherry_target_checks').update({
        status: 'running', attempts: current.attempts + 1, lease_token: randomUUID(),
        lease_expires_at: new Date(now.getTime() + LEASE_SECONDS * 1000).toISOString(),
    }).eq('id', id).eq('attempts', current.attempts)
        .or(`status.eq.queued,and(status.eq.running,lease_expires_at.lt."${now.toISOString()}")`).select('*');
    assertNoDatabaseError('target_check_claim', error);
    return (data?.[0] as ClaimedTargetCheck | undefined) ?? null;
}

async function finish(check: { id: string; lease_token: string }, patch: Record<string, unknown>): Promise<void> {
    const { error } = await supabaseAdmin.from('cherry_target_checks')
        .update({ ...patch, lease_token: null, lease_expires_at: null }).eq('id', check.id).eq('lease_token', check.lease_token);
    assertNoDatabaseError('target_check_finish', error);
}

type ClaimedTargetCheck = CherryTargetCheck & { lease_token: string };

export interface CherryTargetCheckDeps {
    claim(id: string): Promise<ClaimedTargetCheck | null>;
    finish(check: { id: string; lease_token: string }, patch: Record<string, unknown>): Promise<void>;
    collectProfile(check: ClaimedTargetCheck, deadlineAtMs: number): Promise<CherryProfileResult | undefined>;
    loadSettings(): Promise<Pick<CherrySettings, 'max_relationships' | 'ai_enabled'>>;
    isBlocked(instagramId: string, username: string): Promise<boolean>;
    /** Must settle by `deadlineAtMs`, the same deadline the collection had. */
    analyze(profile: CherryProfile, deadlineAtMs: number): Promise<CherryTargetAnalysis | null>;
}

const defaultDeps: CherryTargetCheckDeps = {
    claim,
    finish,
    collectProfile: async (check, deadlineAtMs) => {
        const { profiles } = await collectCherryProfilesWithFallback({
            ownerKey: `target:${check.id}`, operation: 'profile', subscriptionId: null,
            usernames: [check.username], deadlineAtMs, reuseSeconds: 3600,
            timeoutSecs: LOOKUP_RUN_TIMEOUT_SECONDS, waitUntilDeadline: true,
        });
        return profiles.get(check.username);
    },
    loadSettings: loadCherrySettings,
    isBlocked: isCherryTargetBlocked,
    analyze: (profile, deadlineAtMs) => analyzeCherryTarget(profile, { deadlineAtMs }),
};

export async function processTargetCheck(
    id: string, deadlineAtMs: number, overrides: Partial<CherryTargetCheckDeps> = {},
): Promise<'done' | 'deferred' | 'skipped'> {
    const deps = { ...defaultDeps, ...overrides };
    const check = await deps.claim(id);
    if (!check) return 'skipped';
    const complete = (
        result_code: CherryTargetResult, found?: { profile: CherryProfile; relationshipLimit: number }, analysis: CherryTargetAnalysis | null = null,
    ) => deps.finish(check, {
        status: 'done', result_code, completed_at: new Date().toISOString(),
        ...(found ? {
            instagram_id: found.profile.id, full_name: found.profile.fullName, followers_count: found.profile.followersCount,
            following_count: found.profile.followingCount, posts_count: found.profile.postsCount, profile_pic_url: found.profile.profilePicUrl, analysis,
            // The limit the counts were judged against, so the console can show the total against it after the setting moves.
            relationship_limit: found.relationshipLimit,
        } : {}),
    });
    try {
        const result = await deps.collectProfile(check, deadlineAtMs);
        if (result?.status === 'not_found') await complete('not_found');
        else if (result?.status === 'found') {
            const settings = await deps.loadSettings();
            const blocked = await deps.isBlocked(result.profile.id, result.profile.username);
            const verdict = blocked ? 'blocked' : judgeTarget(result.profile, { maxRelationships: settings.max_relationships });
            // Only an account that can be registered gets the AI summary; its failure never changes the verdict.
            const analysis = verdict === 'ok' && settings.ai_enabled ? await deps.analyze(result.profile, deadlineAtMs).catch(() => null) : null;
            await complete(verdict, { profile: result.profile, relationshipLimit: settings.max_relationships }, analysis);
        } else await complete('unavailable');
        return 'done';
    } catch (error) {
        const stop = check.attempts >= MAX_ATTEMPTS || (error instanceof CherryDeferError && error.options.terminal);
        if (stop) await complete('unavailable');
        else await deps.finish(check, { status: 'queued' });
        return stop ? 'done' : 'deferred';
    }
}

export async function pendingTargetChecks(limit: number): Promise<string[]> {
    const { data, error } = await supabaseAdmin.from('cherry_target_checks').select('id').in('status', ['queued', 'running'])
        .gt('created_at', new Date(Date.now() - 30 * 60_000).toISOString()).order('created_at').limit(limit);
    assertNoDatabaseError('target_check_pending', error);
    return (data ?? []).map(row => row.id as string);
}
