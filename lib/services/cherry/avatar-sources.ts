import { INSTAGRAM_MEDIA_HOST_SUFFIXES } from '@/lib/services/media/secure-image-fetch';
import type { CherryListAccount } from './detection';
import type { CherryProfile } from './instagram';
import { cherryRpc } from './rpc';

/**
 * The picture links a check read, for the mutual report's pictures (migration 20261209090000). Kept apart from the
 * copying (avatars.ts) so the lookup routes that run checks do not load the image tools.
 */
export interface CherryAvatarSource { id: string; url: string; anchor: string; expires_at: string | null }

const ANCHOR = /^[\w.-]{1,200}$/;
// Instagram's `oe` is 8 hex digits; anything past 2100 is not a real expiry.
const LATEST_EXPIRY_SECONDS = 4_102_444_800;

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
    const known = Number.isFinite(expiry) && expiry > 0 && expiry < LATEST_EXPIRY_SECONDS;
    return { id, url, anchor, expires_at: known ? new Date(expiry * 1000).toISOString() : null };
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
