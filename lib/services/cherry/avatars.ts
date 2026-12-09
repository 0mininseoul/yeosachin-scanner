import { deleteCherryImages, storeCherryAvatar } from './images';
import { cherryRpc } from './rpc';

/**
 * Copies the report pictures a check noted (avatar-sources.ts) into the private bucket, a few at a time each worker
 * minute. The copies stay after the subscription ends and go only with the account (owner decision 2026-12-09).
 */
const CONCURRENCY = 6;
const BATCH = 120;
// Too little time left to copy anything: leave the pictures for the next minute instead of leasing them.
const MIN_RUN_MS = 15_000;

interface ClaimedAvatar { subscriptionId: string; instagramId: string; url: string; anchor: string }

export async function captureCherryAvatars(deadlineAtMs: number): Promise<{ stored: number; failed: number; released: number } | 'skipped'> {
    if (deadlineAtMs - Date.now() < MIN_RUN_MS) return 'skipped';
    const claimed = await cherryRpc<ClaimedAvatar[]>('cherry_claim_avatars', { p_limit: BATCH });
    const outcomes: { subscriptionId: string; instagramId: string; anchor: string; key: string | null; released?: true }[] = [];
    let next = 0;
    const work = async () => {
        while (next < claimed.length) {
            const { url, ...item } = claimed[next++];
            // Out of time: hand the picture back untried, so it is neither held for 10 minutes nor counted as failed.
            if (Date.now() > deadlineAtMs - 5_000) {
                outcomes.push({ ...item, key: null, released: true });
                continue;
            }
            const key = await storeCherryAvatar({ ...item, url }).catch(() => null);
            outcomes.push({ ...item, key });
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, claimed.length) }, work));
    if (outcomes.length > 0) {
        const settled = await cherryRpc<{ orphans: string[] }>('cherry_settle_avatars', { p_items: outcomes });
        // Stored while the account was being deleted: nothing points at these copies any more.
        await deleteCherryImages(settled.orphans ?? []);
    }
    const stored = outcomes.filter(outcome => outcome.key).length;
    const released = outcomes.filter(outcome => outcome.released).length;
    return { stored, failed: outcomes.length - stored - released, released };
}
