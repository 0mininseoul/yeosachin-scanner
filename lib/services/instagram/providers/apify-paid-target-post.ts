import { createHash } from 'node:crypto';
import type { InstagramProfile } from '@/lib/types/instagram';
import { parseBoundApifyTargetPost, parseRetainedSinglePostProfile } from './apify';
import {
    getApifyClient,
    startOrResumeApifyActor,
    withinInvocationDeadline,
    type ApifyClientLike,
} from './apify-relationship';
import { PAID_RETAINED_PROFILE_RECOVERY_BUILD } from './apify-profile-details';
import type { ProviderRunCheckpoint } from './types';

export const PAID_TARGET_POST_ACTOR = 'apify/instagram-scraper';
export const PAID_TARGET_POST_BUILD = '0.0.888';
export const PAID_TARGET_POST_CAP = 0.0027;

export interface PaidTargetPostReference {
    shortcode: string;
    shortcodeSha: string;
    kind: 'p' | 'reel';
}

const resourceId = /^[A-Za-z0-9]{8,64}$/;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const incomplete = () => new Error('ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE');

async function oneSettledRow(
    client: ApifyClientLike,
    run: Awaited<ReturnType<typeof startOrResumeApifyActor>>,
    deadline: number,
) {
    if (run.status !== 'SUCCEEDED' || !run.defaultDatasetId || !resourceId.test(run.defaultDatasetId)) throw incomplete();
    const page = await withinInvocationDeadline(client.dataset(run.defaultDatasetId).listItems({ limit: 2 }), deadline);
    if (page.items.length !== 1 || page.total !== 1) throw incomplete();
    return page.items[0];
}

export async function readPaidTargetSinglePostProfile(input: {
    target: string;
    retainedRunId: string;
    env: Record<string, string | undefined>;
    client?: ApifyClientLike;
}): Promise<InstagramProfile> {
    if (!resourceId.test(input.retainedRunId)) throw incomplete();
    const client = input.client ?? getApifyClient(input.env, 'secondary', 3);
    const deadline = Date.now() + 12_000;
    let reason: 'run_lookup' | 'run_identity' | 'run_access' | 'dataset' | 'profile_schema' = 'run_lookup';
    try {
        const run = await withinInvocationDeadline(client.run(input.retainedRunId).get(), deadline);
        reason = 'run_identity';
        if (!run || run.id !== input.retainedRunId || run.status !== 'SUCCEEDED'
            || run.buildNumber !== PAID_RETAINED_PROFILE_RECOVERY_BUILD) throw incomplete();
        reason = 'run_access';
        if (run.generalAccess !== 'RESTRICTED') throw incomplete();
        reason = 'dataset';
        const row = await oneSettledRow(client, run, deadline);
        reason = 'profile_schema';
        return parseRetainedSinglePostProfile(row, input.target);
    } catch {
        console.warn(JSON.stringify({ event: 'analysis_v2_retained_target_profile_read', outcome: 'blocked', reason }));
        throw incomplete();
    }
}

export async function runPaidTargetSinglePost(input: {
    target: string;
    reference: PaidTargetPostReference;
    checkpoint: ProviderRunCheckpoint;
    env: Record<string, string | undefined>;
    client?: ApifyClientLike;
}) {
    const { kind, shortcode, shortcodeSha } = input.reference;
    if (!['p', 'reel'].includes(kind) || !/^[A-Za-z0-9_-]{5,64}$/.test(shortcode)
        || sha(shortcode) !== shortcodeSha
        || input.checkpoint.logicalProvider !== 'apify' || input.checkpoint.actorId !== PAID_TARGET_POST_ACTOR
        || input.checkpoint.credentialSlot !== 'secondary' || input.checkpoint.maxChargeUsd !== PAID_TARGET_POST_CAP
        || (!input.checkpoint.resumeRunId && !(input.checkpoint.onBeforeRunStart && input.checkpoint.onRunStarted))) {
        throw new Error('ANALYSIS_V2_STANDARD_TARGET_POST_ATTESTATION_DRIFT');
    }
    const client = input.client ?? getApifyClient(input.env, 'secondary');
    const deadline = Date.now() + 70_000;
    const context = { ...input.checkpoint, serverStartErrorsAreAmbiguous: true as const, recordUsage: () => undefined };
    try {
        const run = await startOrResumeApifyActor(client, PAID_TARGET_POST_ACTOR, {
            directUrls: [`https://www.instagram.com/${kind}/${shortcode}/`],
            resultsType: kind === 'reel' ? 'reels' : 'posts',
            resultsLimit: 1,
        }, {
            logicalProvider: 'apify', credentialSlot: 'secondary', actorBuild: PAID_TARGET_POST_BUILD,
            requireExplicitRestrictedAccess: true, timeoutSecs: 60, invocationWaitLimitSecs: 60,
            maxItems: 1, maxTotalChargeUsd: PAID_TARGET_POST_CAP,
        }, context);
        if (run.buildNumber !== PAID_TARGET_POST_BUILD || run.generalAccess !== 'RESTRICTED'
            || (input.checkpoint.resumeRunId && run.id !== input.checkpoint.resumeRunId)
            || (run.usageTotalUsd != null && (!Number.isFinite(run.usageTotalUsd)
                || run.usageTotalUsd < 0 || run.usageTotalUsd > PAID_TARGET_POST_CAP))) throw incomplete();
        const row = await oneSettledRow(client, run, deadline);
        try {
            return parseBoundApifyTargetPost(row, input.target, shortcode, kind);
        } catch {
            throw incomplete();
        }
    } finally {
        await context.onInvocationFinished?.();
    }
}
