import { randomUUID } from 'node:crypto';
import {
    createApifyAccountCreditInventoryStore, type ApifyAccountCreditInventoryClient,
} from '@/lib/services/analysis/apify-account-credit-inventory';
import { selectPreflightApifyCredentialSlot } from '@/lib/services/instagram/providers/apify-relationship';
import { APIFY_CREDENTIAL_TOKEN_ENV, type ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import { createImageProxyPath } from '@/lib/services/media/image-proxy-token';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { collectCherryProfiles } from './checks';
import { CherryDeferError } from './errors';
import type { CherryProfile, CherryProfileResult } from './instagram';
import { assertNoDatabaseError, cherryRpc } from './rpc';
import { isCherryTargetBlocked, loadCherrySettings, type CherrySettings } from './store';
import { analyzeCherryTarget, readStoredCherryAnalysis, type CherryTargetAnalysis } from './target-analysis';

const LEASE_SECONDS = 150;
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

export function targetView(row: CherryTargetCheck): CherryTargetView {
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

export function judgeTarget(profile: CherryProfile, limits: { maxRelationships: number }): CherryTargetResult {
    if (profile.isPrivate) return 'private';
    // Verified accounts often return only the first page of a list.
    if (profile.isVerified) return 'verified';
    const total = profile.followersCount + profile.followingCount;
    if (total > limits.maxRelationships) return 'too_large';
    if (total < MIN_RELATIONSHIPS) return 'too_small';
    return 'ok';
}

/** Uses the free account with the most credit left; the paid account never pays for a lookup. */
async function lookupSlot(checkId: string): Promise<ApifyCredentialSlot> {
    try {
        const inventory = await createApifyAccountCreditInventoryStore(supabaseAdmin as unknown as ApifyAccountCreditInventoryClient).load(900);
        const best = inventory
            .filter(row => row.workloadRole === 'free' && !row.manuallyExcluded && row.healthState === 'healthy'
                && (row.effectiveRemainingUsd ?? 0) > 0.05 && Boolean(process.env[APIFY_CREDENTIAL_TOKEN_ENV[row.credentialSlot]]?.trim()))
            .sort((a, b) => (b.effectiveRemainingUsd ?? 0) - (a.effectiveRemainingUsd ?? 0))[0];
        if (best) return best.credentialSlot;
    } catch {
        // An unreadable balance falls back to the same fixed spread the analyzer uses.
    }
    return selectPreflightApifyCredentialSlot(checkId);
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
        const { profiles } = await collectCherryProfiles({
            ownerKey: `target:${check.id}`, operation: 'profile', subscriptionId: null, slot: await lookupSlot(check.id),
            usernames: [check.username], deadlineAtMs, reuseSeconds: 3600,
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
    const complete = (result_code: CherryTargetResult, profile?: CherryProfile, analysis: CherryTargetAnalysis | null = null) => deps.finish(check, {
        status: 'done', result_code, completed_at: new Date().toISOString(),
        ...(profile ? {
            instagram_id: profile.id, full_name: profile.fullName, followers_count: profile.followersCount,
            following_count: profile.followingCount, posts_count: profile.postsCount, profile_pic_url: profile.profilePicUrl, analysis,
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
            await complete(verdict, result.profile, analysis);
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
