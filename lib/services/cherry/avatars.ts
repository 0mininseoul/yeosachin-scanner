import { INSTAGRAM_MEDIA_HOST_SUFFIXES } from '@/lib/services/media/secure-image-fetch';
import { deleteCherryImages, storeCherryAvatar } from './images';
import type { CherryProfile } from './instagram';
import type { CherryListAccount } from './detection';
import { cherryRpc } from './rpc';

/**
 * Profile pictures for the mutual report (migration 20261209090000). A check notes the picture links it read; the
 * worker copies each new picture into the private bucket a few at a time, and the copy stays until the subscription
 * is purged. The provider's links expire within days, so they are copied soon after they are read.
 */
export interface CherryAvatarSource { id: string; url: string; anchor: string; expires_at: string | null }

const ANCHOR = /^[\w.-]{1,200}$/;
const CONCURRENCY = 6;
const BATCH = 120;

/** A picture link from the provider, keyed by its file name: a new picture comes with a new file name. */
export function cherryAvatarSource(id: string, url: string | null | undefined): CherryAvatarSource | null {
    if (!url) return null;
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || url.length > 2048
        || !INSTAGRAM_MEDIA_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) return null;
    const anchor = parsed.pathname.split('/').pop() ?? '';
    if (!ANCHOR.test(anchor)) return null;
    // `oe` is the link's expiry as hex epoch seconds.
    const expiry = Number.parseInt(parsed.searchParams.get('oe') ?? '', 16);
    return { id, url, anchor, expires_at: Number.isFinite(expiry) && expiry > 0 ? new Date(expiry * 1000).toISOString() : null };
}

/** The registered account's picture and every listed account's; the database keeps only current mutuals. */
export function cherryAvatarSources(profile: CherryProfile, lists: Iterable<readonly CherryListAccount[]>): CherryAvatarSource[] {
    const sources = new Map<string, CherryAvatarSource>();
    const add = (id: string, url: string | null | undefined) => {
        const source = cherryAvatarSource(id, url);
        if (source && !sources.has(id)) sources.set(id, source);
    };
    add(profile.id, profile.profilePicUrl);
    for (const accounts of lists) for (const account of accounts) add(account.id, account.pictureUrl);
    return [...sources.values()];
}

export async function noteCherryAvatars(subscriptionId: string, sources: readonly CherryAvatarSource[]): Promise<void> {
    if (sources.length === 0) return;
    await cherryRpc('cherry_note_avatars', { p_subscription: subscriptionId, p_items: sources });
}

interface ClaimedAvatar { subscriptionId: string; instagramId: string; url: string; anchor: string }

/** One worker minute's copies, stopping early near the deadline. A failed copy is retried later (3 tries). */
export async function captureCherryAvatars(deadlineAtMs: number): Promise<{ stored: number; failed: number }> {
    const claimed = await cherryRpc<ClaimedAvatar[]>('cherry_claim_avatars', { p_limit: BATCH });
    const outcomes: (ClaimedAvatar & { key: string | null })[] = [];
    let next = 0;
    const work = async () => {
        while (next < claimed.length) {
            const item = claimed[next++];
            // Past the deadline the rest stay leased and come back in 10 minutes.
            if (Date.now() > deadlineAtMs - 5_000) return;
            const key = await storeCherryAvatar(item).catch(() => null);
            outcomes.push({ ...item, key });
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, claimed.length) }, work));
    if (outcomes.length > 0) {
        await cherryRpc('cherry_settle_avatars', {
            p_items: outcomes.map(({ subscriptionId, instagramId, anchor, key }) => ({ subscriptionId, instagramId, anchor, key })),
        });
    }
    const stored = outcomes.filter(outcome => outcome.key).length;
    return { stored, failed: outcomes.length - stored };
}

/** Pictures of purged subscriptions, or of ones ended 30 days ago: the copies go first, then the records. */
export async function forgetCherryAvatars(limit = 500): Promise<number> {
    const expired = await cherryRpc<{ subscriptionId: string; instagramId: string; key: string | null }[]>('cherry_avatar_retention', { p_limit: limit });
    if (expired.length === 0) return 0;
    await deleteCherryImages(expired.flatMap(item => item.key ? [item.key] : []));
    return cherryRpc<number>('cherry_drop_avatars', { p_items: expired.map(({ subscriptionId, instagramId }) => ({ subscriptionId, instagramId })) });
}
