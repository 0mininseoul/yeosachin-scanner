import { supabaseAdmin } from '@/lib/supabase/admin';
import { summarizeCherryAccount } from './ai-summary';
import { collectCherryProfilesWithFallback } from './checks';
import { CherryDeferError, cherryErrorCode } from './errors';
import { CHERRY_REPORT_POST_IMAGES, deleteCherryImages, storeCherryImage, type CherryStoredImage } from './images';
import type { CherryProfile } from './instagram';
import { assertNoDatabaseError, cherryRpc } from './rpc';
import { loadCherrySettings, type CherryEventImage, type CherryEventRow, type CherryReportRow } from './store';
import { isCherrySubscriptionSuspended } from './target-reports';

/** Details are read for the first accounts of a day; the rest stay a plain list. */
export const CHERRY_REPORT_DETAIL_LIMIT = 10;
/** A notice must not wait on details for longer than this. */
const MAX_WAIT_MS = 90 * 60_000;
/** The worker builds two reports at a time, so this keeps Cherry at two AI calls. */
const AI_CONCURRENCY = 1;

async function loadEvents(reportId: string): Promise<CherryEventRow[]> {
    const { data, error } = await supabaseAdmin.from('cherry_mutual_events').select('*').eq('report_id', reportId).order('position');
    assertNoDatabaseError('report_events', error);
    return (data ?? []) as CherryEventRow[];
}

async function updateEvent(id: string, patch: Record<string, unknown>): Promise<boolean> {
    const { data, error } = await supabaseAdmin.from('cherry_mutual_events').update(patch).eq('id', id).select('id');
    assertNoDatabaseError('report_event_update', error);
    return (data?.length ?? 0) > 0;
}

/**
 * The pictures a report keeps of one account: the profile picture, every post's first picture, then the rest of each
 * carousel in post order, up to CHERRY_REPORT_POST_IMAGES post pictures. Every post shows before a carousel fills the
 * rest. The summary reads the first seven stored: with six posts the same covers as before, with fewer the carousel
 * pictures fill its free places.
 */
export function cherryReportImageSources(profile: Pick<CherryProfile, 'profilePicUrl' | 'posts'>) {
    const covers = profile.posts.flatMap((post, index) => post.imageUrls.length > 0
        ? [{ slot: `post-${index}`, url: post.imageUrls[0]!, role: 'post' as const, shortCode: post.shortCode }] : []);
    const rest = profile.posts.flatMap((post, index) => post.imageUrls.slice(1).map((url, child) => (
        { slot: `post-${index}-${child + 1}`, url, role: 'post' as const, shortCode: post.shortCode })));
    return [
        ...(profile.profilePicUrl ? [{ slot: 'profile', url: profile.profilePicUrl, role: 'profile' as const, shortCode: null }] : []),
        ...[...covers, ...rest].slice(0, CHERRY_REPORT_POST_IMAGES),
    ];
}

async function storeImages(report: CherryReportRow, event: CherryEventRow, profile: CherryProfile): Promise<CherryStoredImage[]> {
    const sources = cherryReportImageSources(profile);
    const settled = await Promise.allSettled(sources.map(source => storeCherryImage({
        subscriptionId: report.subscription_id, eventId: event.id, slot: source.slot, url: source.url,
    })));
    const images: CherryEventImage[] = [];
    const stored: CherryStoredImage[] = [];
    settled.forEach((item, index) => {
        if (item.status !== 'fulfilled') return;
        stored.push(item.value);
        images.push({ key: item.value.key, role: sources[index].role, shortCode: sources[index].shortCode });
    });
    // The member may have left while images were being stored; nothing may outlive its record.
    if (!await updateEvent(event.id, { images })) await deleteCherryImages(images.map(image => image.key));
    return stored;
}

async function buildEvent(report: CherryReportRow, event: CherryEventRow, profile: CherryProfile, aiEnabled: boolean): Promise<void> {
    await updateEvent(event.id, { profile: {
        biography: profile.biography, followersCount: profile.followersCount,
        followingCount: profile.followingCount, postsCount: profile.postsCount,
    }, is_private: profile.isPrivate, is_verified: profile.isVerified });
    const images = await storeImages(report, event, profile);
    await updateEvent(event.id, { detail_status: 'done' });
    // A private account shows nothing to summarize.
    if (!aiEnabled || profile.isPrivate || (profile.posts.length === 0 && !profile.biography)) {
        await updateEvent(event.id, { ai_status: 'skipped' });
        return;
    }
    try {
        const summary = await summarizeCherryAccount({
            eventId: event.id, username: event.username, fullName: event.full_name, biography: profile.biography,
            captions: profile.posts.map(post => post.caption.slice(0, 300)).filter(Boolean),
            images: images.map(image => image.jpegBase64), attempt: report.attempts,
        });
        await updateEvent(event.id, { summary, ai_status: 'done' });
    } catch {
        // The notice does not depend on the summary.
        await updateEvent(event.id, { ai_status: 'failed' });
    }
}

/**
 * Which accounts a round reads details for. `batch` is the first CHERRY_REPORT_DETAIL_LIMIT accounts, by position,
 * of one detection: the earliest whose batch still has an account waiting. One check writes all of its accounts at
 * once, and an operator's re-run of a check adds another detection to the same report, numbered from 0 again.
 * `pending` is the part of the batch still waiting.
 *
 * The batch is fixed, so a round that resumes after a stopped one asks the profile read for the same accounts and
 * reads the same paid run again (the worker ran out of memory mid-report on 2026-12-19). Taking the next waiting
 * accounts instead left them out of that run and marked them as failed. Asking for fewer accounts lowered the row
 * limit below the run's rows.
 */
export function cherryReportDetailBatch<T extends Pick<CherryEventRow, 'detail_status' | 'position' | 'detected_at'>>(
    events: readonly T[],
): { batch: T[]; pending: T[] } {
    const detections = [...new Set(events.map(event => Date.parse(event.detected_at)))].sort((a, b) => a - b);
    for (const detectedAt of detections) {
        const batch = events.filter(event => Date.parse(event.detected_at) === detectedAt)
            .sort((a, b) => a.position - b.position).slice(0, CHERRY_REPORT_DETAIL_LIMIT);
        const pending = batch.filter(event => event.detail_status === 'pending');
        if (pending.length > 0) return { batch, pending };
    }
    return { batch: [], pending: [] };
}

async function runLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
        for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item);
    }));
}

export function claimCherryReports(limit: number, leaseSeconds: number): Promise<CherryReportRow[]> {
    return cherryRpc<CherryReportRow[]>('cherry_claim_reports', { p_limit: limit, p_lease_seconds: leaseSeconds });
}

async function releaseReport(report: CherryReportRow, delaySeconds: number): Promise<void> {
    const { error } = await supabaseAdmin.from('cherry_reports')
        .update({ lease_expires_at: new Date(Date.now() + delaySeconds * 1000).toISOString() })
        .eq('id', report.id).eq('lease_token', report.lease_token);
    assertNoDatabaseError('report_release', error);
}

export async function processCherryReport(report: CherryReportRow, deadlineAtMs: number): Promise<{ outcome: 'done' | 'deferred'; code?: string }> {
    const events = await loadEvents(report.id);
    const { batch, pending } = cherryReportDetailBatch(events);
    const overdue = Date.now() - Date.parse(report.created_at) > MAX_WAIT_MS;
    // A reported account is not looked at again. Its notice is held at sending, so finishing late is harmless.
    const suspended = pending.length > 0 && await isCherrySubscriptionSuspended(report.subscription_id);
    if (suspended && !overdue) {
        await releaseReport(report, 900);
        return { outcome: 'deferred', code: 'target_reported' };
    }
    try {
        if (pending.length > 0 && !suspended) {
            const settings = await loadCherrySettings();
            const { profiles } = await collectCherryProfilesWithFallback({
                ownerKey: `report:${report.id}`, operation: `details_${events.length}`, subscriptionId: report.subscription_id,
                usernames: batch.map(event => event.username), deadlineAtMs, reuseSeconds: 6 * 3600,
            });
            await runLimited(pending, AI_CONCURRENCY, async event => {
                const found = profiles.get(event.username.toLowerCase());
                // The same handle must still be the account that was detected.
                if (found?.status === 'found' && found.profile.id === event.instagram_id) {
                    await buildEvent(report, event, found.profile, settings.ai_enabled);
                } else {
                    await updateEvent(event.id, { detail_status: 'failed', ai_status: 'skipped' });
                }
            });
        }
    } catch (error) {
        if (!overdue) {
            // The lease is released early so the next minute can resume the same paid run.
            await releaseReport(report, error instanceof CherryDeferError ? error.options.delaySeconds : 300);
            return { outcome: 'deferred', code: cherryErrorCode(error) };
        }
    }
    const after = await loadEvents(report.id);
    // Another detection of this report (an operator re-ran a check while it was building) still waits for its own
    // first accounts: the next round reads them, instead of listing them plain here.
    if (!overdue && cherryReportDetailBatch(after).pending.length > 0) {
        await releaseReport(report, 0);
        return { outcome: 'deferred', code: 'next_detection' };
    }
    const left = after.filter(event => event.detail_status === 'pending');
    for (const event of left) await updateEvent(event.id, { detail_status: 'skipped', ai_status: 'skipped' });
    await cherryRpc('cherry_finish_report', { p_report: report.id, p_lease: report.lease_token });
    return { outcome: 'done' };
}
