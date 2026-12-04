import { isInstagramUsername } from '../username';
import {
    buildApifyProfileAttemptResults,
    parseApifyProfileDataset,
    waitForSettledApifyProfileDataset,
} from './apify';
import {
    startOrResumeApifyActor,
    withinInvocationDeadline,
    type ApifyClientLike,
} from './apify-relationship';
import { profileAttemptLatency } from './profile-attempt';
import type {
    ApifyCredentialSlot,
    ProfileAttemptResult,
    ProviderCallContext,
} from './types';

export const REPLACEMENT_PROFILE_ACTOR = Object.freeze({
    actorId: 'apify/instagram-scraper',
    build: '0.0.692',
    inputContractVersion: 1,
    outputContractVersion: 1,
    estimatedResultCostUsd: 0.0027,
});

export const PAID_RETAINED_PROFILE_RECOVERY_BUILD = '0.0.888' as const;
export const PAID_BASIC_PROFILE_RECOVERY_BUILD = PAID_RETAINED_PROFILE_RECOVERY_BUILD;
export type ReplacementProfileBuild = typeof REPLACEMENT_PROFILE_ACTOR.build | typeof PAID_BASIC_PROFILE_RECOVERY_BUILD;

const REPLACEMENT_PROFILE_TIMEOUT_SECS = 60;
const RETAINED_PROFILE_BATCH_TIMEOUT_SECS = 420;
const REPLACEMENT_PROFILE_MAX_ITEMS = 30;
export const REPLACEMENT_PROFILE_MAX_CHARGE_USD = 0.09;
const REPLACEMENT_PROFILE_DATASET_READ_RETRIES = 2;
const REPLACEMENT_PROFILE_DATASET_RETRY_BASE_DELAY_MS = 250;

function canonicalUsernames(usernames: readonly string[]): string[] {
    if (usernames.length === 0) {
        throw new Error('SCRAPING_CONFIG_ERROR: replacement profile input is empty.');
    }
    if (usernames.length > REPLACEMENT_PROFILE_MAX_ITEMS) {
        throw new Error('SCRAPING_CONFIG_ERROR: replacement profile input exceeds 30 items.');
    }
    const canonical = usernames.map((username) => username.trim().toLowerCase());
    if (canonical.some(username => !isInstagramUsername(username))) {
        throw new Error('SCRAPING_CONFIG_ERROR: invalid replacement profile username.');
    }
    if (new Set(canonical).size !== canonical.length) {
        throw new Error('SCRAPING_CONFIG_ERROR: duplicate replacement profile username.');
    }
    return canonical;
}

export function buildReplacementProfileInput(usernames: readonly string[]) {
    const canonical = canonicalUsernames(usernames);
    return {
        directUrls: canonical.map(username => `https://www.instagram.com/${username}/`),
        resultsType: 'details' as const,
    };
}

function assertCostFence(requestedCount: number, maxTotalChargeUsd: number): void {
    if (
        !Number.isFinite(maxTotalChargeUsd)
        || maxTotalChargeUsd <= 0
        || maxTotalChargeUsd > REPLACEMENT_PROFILE_MAX_CHARGE_USD
    ) {
        throw new Error('SCRAPING_BUDGET_ERROR: invalid replacement profile maximum charge.');
    }
    const estimatedCost = requestedCount * REPLACEMENT_PROFILE_ACTOR.estimatedResultCostUsd;
    if (estimatedCost > maxTotalChargeUsd + Number.EPSILON) {
        throw new Error(
            'SCRAPING_BUDGET_ERROR: replacement profile estimated cost exceeds the hard cap.'
        );
    }
}

function assertDurableIdentity(input: {
    credentialSlot: ApifyCredentialSlot;
    maxTotalChargeUsd: number;
    context?: ProviderCallContext;
}): void {
    if (
        input.context?.credentialSlot !== undefined
        && input.context.credentialSlot !== input.credentialSlot
    ) {
        throw new Error('SCRAPING_RUN_CHECKPOINT_ERROR: credential slot does not match.');
    }
    if (
        input.context?.maxChargeUsd !== undefined
        && input.context.maxChargeUsd !== input.maxTotalChargeUsd
    ) {
        throw new Error('SCRAPING_RUN_CHECKPOINT_ERROR: maximum charge does not match.');
    }
}

function assertDeadlineNotExhausted(deadlineAtMs?: number): void {
    if (
        deadlineAtMs !== undefined
        && (!Number.isFinite(deadlineAtMs) || Date.now() >= deadlineAtMs)
    ) {
        throw new Error('SCRAPING_INVOCATION_DEADLINE_ERROR');
    }
}

function hasDurableRun(context?: ProviderCallContext): boolean {
    return Boolean(context?.resumeRunId || context?.onRunStarted);
}

function isFatalDatasetError(error: unknown): error is Error {
    return error instanceof Error && [
        'SCRAPING_SCHEMA_ERROR:',
        'SCRAPING_CONFIG_ERROR:',
        'SCRAPING_BUDGET_ERROR:',
    ].some(prefix => error.message.startsWith(prefix));
}

interface RunReplacementProfileDetailsInput {
    client: ApifyClientLike;
    retainedReadClient?: Pick<ApifyClientLike, 'run' | 'dataset'>;
    usernames: readonly string[];
    credentialSlot: ApifyCredentialSlot;
    maxTotalChargeUsd: number;
    actorBuild?: ReplacementProfileBuild;
    retainedProfileRepairCount?: 3 | 21 | 24 | 26 | 30;
    context?: ProviderCallContext;
}

const RETAINED_REPAIR_READ_BUDGET_MS = 12_000;
const RETAINED_REPAIR_READ_DELAYS_MS = [0, 500, 1_500, 3_000] as const;
const APIFY_RESOURCE_ID = /^[A-Za-z0-9]{8,64}$/;

type ReplacementRun = Awaited<ReturnType<typeof startOrResumeApifyActor>>;
type ReplacementDatasetPage = Awaited<ReturnType<ReturnType<ApifyClientLike['dataset']>['listItems']>>;

function retainedRepairReadError(code: string, reason: string) {
    console.warn(JSON.stringify({ event: 'analysis_v2_retained_repair_read', outcome: 'rejected', reason }));
    return new Error(`${code}: retained profile read failed (${reason}).`);
}

function assertRetainedRepairReadAccess(cause: unknown, reason: string) {
    const status = typeof cause === 'object' && cause !== null ? (cause as { statusCode?: unknown }).statusCode : null;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw retainedRepairReadError('SCRAPING_ERROR', reason);
    }
}

/** Verify only the receipt already bound to this job. No Actor invocation or data mutation occurs here. */
async function readSettledRetainedRepair(
    input: RunReplacementProfileDetailsInput,
    initial: ReplacementRun,
    runId: string,
    count: number,
): Promise<ReplacementDatasetPage> {
    if (!APIFY_RESOURCE_ID.test(runId)) {
        throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'RUN_ID_INVALID');
    }
    const client = input.retainedReadClient ?? input.client;
    const deadline = Math.min(input.context?.invocationDeadlineAtMs ?? Infinity, Date.now() + RETAINED_REPAIR_READ_BUDGET_MS);
    let datasetId: string | undefined;
    let datasetReported = false;
    let pendingReason = 'READ_DEADLINE';
    let schemaFailure = false;
    let observations = 0;

    for (const [attempt, delay] of RETAINED_REPAIR_READ_DELAYS_MS.entries()) {
        if (Date.now() + delay >= deadline) break;
        if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
        observations++;

        let observed: ReplacementRun | undefined = initial;
        if (attempt > 0) {
            try {
                observed = await withinInvocationDeadline(client.run(runId).get(), deadline);
            } catch (cause) {
                assertRetainedRepairReadAccess(cause, 'RUN_GET_REJECTED');
                pendingReason = 'RUN_GET_EXHAUSTED';
                schemaFailure = false;
                continue;
            }
        }
        if (observed?.id && observed.id !== runId) {
            throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'RUN_ID_DRIFT');
        }
        if (observed?.buildNumber && observed.buildNumber !== input.actorBuild) {
            throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'RUN_BUILD_DRIFT');
        }
        if (observed?.generalAccess && observed.generalAccess !== 'RESTRICTED') {
            throw retainedRepairReadError('SCRAPING_ACCESS_ERROR', 'RUN_ACCESS_DRIFT');
        }
        // Terminal run metadata may omit preliminary usage. The existing
        // provider ledger reconciles it separately against the approved cap.
        const cost = observed?.usageTotalUsd;
        if (cost !== undefined && cost !== null) {
            if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
                throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'RUN_COST_INVALID');
            }
            if (cost > input.maxTotalChargeUsd + Number.EPSILON) {
                throw retainedRepairReadError('SCRAPING_BUDGET_ERROR', 'RUN_COST_OVER_CAP');
            }
        }
        if (observed?.defaultDatasetId) {
            if (!APIFY_RESOURCE_ID.test(observed.defaultDatasetId)) {
                throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'DATASET_ID_INVALID');
            }
            if (datasetId && observed.defaultDatasetId !== datasetId) {
                throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'DATASET_ID_DRIFT');
            }
            datasetId = observed.defaultDatasetId;
        }

        schemaFailure = true;
        if (!observed?.id) { pendingReason = 'RUN_ID_MISSING'; continue; }
        if (observed.status !== 'SUCCEEDED') {
            if (['FAILED', 'ABORTED', 'TIMED-OUT'].includes(observed.status)) {
                throw retainedRepairReadError('SCRAPING_ERROR', 'RUN_TERMINAL_STATUS_DRIFT');
            }
            pendingReason = 'RUN_STATUS_UNSETTLED';
            schemaFailure = false;
            continue;
        }
        if (!observed.buildNumber) { pendingReason = 'RUN_BUILD_MISSING'; continue; }
        if (!observed.generalAccess) { pendingReason = 'RUN_ACCESS_MISSING'; continue; }
        if (!observed.defaultDatasetId || !datasetId) { pendingReason = 'DATASET_ID_MISSING'; continue; }
        if (!datasetReported) {
            await input.context?.onProviderDatasetResolved?.(datasetId);
            datasetReported = true;
        }

        let page: ReplacementDatasetPage;
        try {
            page = await withinInvocationDeadline(client.dataset(datasetId).listItems({ limit: count + 1 }), deadline);
        } catch (cause) {
            assertRetainedRepairReadAccess(cause, 'DATASET_GET_REJECTED');
            pendingReason = 'DATASET_GET_EXHAUSTED';
            schemaFailure = false;
            continue;
        }
        if (!Array.isArray(page?.items)) { pendingReason = 'DATASET_ITEMS_INVALID'; continue; }
        if (!Number.isInteger(page.total) || page.total < 0 || page.total > count) {
            pendingReason = 'DATASET_TOTAL_INVALID';
            continue;
        }
        if (page.offset !== 0) { pendingReason = 'DATASET_OFFSET_INVALID'; continue; }
        if (page.count !== page.items.length) { pendingReason = 'DATASET_COUNT_MISMATCH'; continue; }
        if (page.total !== page.items.length) { pendingReason = 'DATASET_TOTAL_MISMATCH'; continue; }
        if (page.total === 0) { pendingReason = 'DATASET_EMPTY'; continue; }
        if (attempt > 0) {
            console.warn(JSON.stringify({
                event: 'analysis_v2_retained_repair_read', outcome: 'read_recovered', reason: pendingReason, rechecks: attempt,
            }));
        }
        return page;
    }
    const exhaustedSchemaChecks = schemaFailure && observations === RETAINED_REPAIR_READ_DELAYS_MS.length;
    throw retainedRepairReadError(
        exhaustedSchemaChecks ? 'SCRAPING_SCHEMA_ERROR' : 'SCRAPING_RUN_PENDING_ERROR', pendingReason,
    );
}

/** Runs or resumes exactly one pinned public-profile details Actor. External cleanup is owned by
 * the orchestrator after it durably checkpoints the returned terminal outcomes and cost. */
export async function runReplacementProfileDetails(
    input: RunReplacementProfileDetailsInput
): Promise<ProfileAttemptResult[]> {
    const startedAt = Date.now();
    const usernames = canonicalUsernames(input.usernames);
    const actorBuild = input.actorBuild ?? REPLACEMENT_PROFILE_ACTOR.build;
    if (input.retainedProfileRepairCount || actorBuild === PAID_RETAINED_PROFILE_RECOVERY_BUILD) {
        const expectedCount = input.retainedProfileRepairCount ?? 1;
        if (actorBuild !== PAID_RETAINED_PROFILE_RECOVERY_BUILD || usernames.length !== expectedCount
            || input.credentialSlot !== 'secondary'
            || input.maxTotalChargeUsd !== expectedCount * REPLACEMENT_PROFILE_ACTOR.estimatedResultCostUsd) {
            throw new Error('SCRAPING_CONFIG_ERROR: scoped profile recovery input or credential does not match.');
        }
    }
    assertCostFence(usernames.length, input.maxTotalChargeUsd);
    assertDurableIdentity(input);
    assertDeadlineNotExhausted(input.context?.invocationDeadlineAtMs);

    const largeRetainedBatch = (input.retainedProfileRepairCount ?? 0) >= 21;
    const originalContext = input.context;
    if (largeRetainedBatch && !originalContext?.resumeRunId && !originalContext?.onRunStarted) {
        throw new Error('SCRAPING_CONFIG_ERROR: large retained profile repair requires a run checkpoint.');
    }
    let retainedRunId = input.retainedProfileRepairCount ? originalContext?.resumeRunId?.trim() : undefined;
    const context = input.retainedProfileRepairCount && !retainedRunId && originalContext?.onRunStarted
        ? {
            ...originalContext,
            onRunStarted: async (runId: string) => {
                await originalContext.onRunStarted!(runId);
                retainedRunId = runId;
            },
        }
        : originalContext;
    input.context?.recordUsage({ request_count: 1 });
    const run = await startOrResumeApifyActor(
        input.client,
        REPLACEMENT_PROFILE_ACTOR.actorId,
        buildReplacementProfileInput(usernames),
        {
            logicalProvider: 'apify',
            credentialSlot: input.credentialSlot,
            actorBuild,
            requireExplicitRestrictedAccess: true,
            timeoutSecs: largeRetainedBatch ? RETAINED_PROFILE_BATCH_TIMEOUT_SECS : REPLACEMENT_PROFILE_TIMEOUT_SECS,
            invocationWaitLimitSecs: largeRetainedBatch ? undefined : REPLACEMENT_PROFILE_TIMEOUT_SECS,
            maxItems: usernames.length,
            maxTotalChargeUsd: input.maxTotalChargeUsd,
        },
        context
    );

    const page = retainedRunId
        ? await readSettledRetainedRepair(input, run, retainedRunId, usernames.length)
        : await readReplacementProfileDataset(input, run, actorBuild, usernames.length);
    const estimatedCostUsd = Number((
        page.items.length * REPLACEMENT_PROFILE_ACTOR.estimatedResultCostUsd
    ).toFixed(12));
    input.context?.recordUsage({
        raw_result_count: page.items.length,
        estimated_cost_usd: estimatedCostUsd,
    });
    const parsed = parseApifyProfileDataset(page.items, usernames);
    if (retainedRunId && parsed.datasetContaminated) {
        throw retainedRepairReadError('SCRAPING_SCHEMA_ERROR', 'DATASET_ATTRIBUTION_DRIFT');
    }
    const results = buildApifyProfileAttemptResults(
        usernames,
        parsed,
        profileAttemptLatency(startedAt)
    );
    input.context?.recordUsage({
        result_count: results.filter(result => result.outcome.status === 'success').length,
    });
    return results;
}

async function readReplacementProfileDataset(
    input: RunReplacementProfileDetailsInput,
    run: ReplacementRun,
    actorBuild: ReplacementProfileBuild,
    count: number,
): Promise<ReplacementDatasetPage> {
    if (run.status !== 'SUCCEEDED') {
        throw new Error(
            `SCRAPING_ERROR: replacement profile Actor status=${run.status}`
        );
    }
    if (run.buildNumber !== actorBuild) {
        throw new Error('SCRAPING_SCHEMA_ERROR: replacement profile Actor build drift.');
    }
    if (run.generalAccess !== 'RESTRICTED') {
        throw new Error(
            'SCRAPING_ACCESS_ERROR: replacement profile Actor run is not restricted.'
        );
    }
    if (
        run.usageTotalUsd !== undefined
        && (
            typeof run.usageTotalUsd !== 'number'
            || !Number.isFinite(run.usageTotalUsd)
            || run.usageTotalUsd < 0
        )
    ) {
        throw new Error('SCRAPING_SCHEMA_ERROR: replacement profile Actor cost is invalid.');
    }
    if (
        typeof run.usageTotalUsd === 'number'
        && run.usageTotalUsd > input.maxTotalChargeUsd + Number.EPSILON
    ) {
        throw new Error('SCRAPING_BUDGET_ERROR: replacement profile Actor exceeded its hard cap.');
    }
    if (!run.defaultDatasetId) {
        throw new Error(
            'SCRAPING_SCHEMA_ERROR: replacement profile Actor has no default dataset.'
        );
    }
    await input.context?.onProviderDatasetResolved?.(run.defaultDatasetId);

    let page: ReplacementDatasetPage;
    try {
        page = await waitForSettledApifyProfileDataset(
            input.client,
            run.defaultDatasetId,
            count,
            {
                datasetReadRetries: REPLACEMENT_PROFILE_DATASET_READ_RETRIES,
                datasetRetryBaseDelayMs:
                    REPLACEMENT_PROFILE_DATASET_RETRY_BASE_DELAY_MS,
                strictEnvelope: true,
            },
            input.context?.invocationDeadlineAtMs
        );
    } catch (error) {
        if (isFatalDatasetError(error)) throw error;
        if (hasDurableRun(input.context)) {
            throw new Error(
                'SCRAPING_RUN_PENDING_ERROR: replacement profile dataset is not yet readable; retry the checkpointed run.'
            );
        }
        if (
            error instanceof Error
            && error.message.startsWith('SCRAPING_INCOMPLETE_ERROR:')
        ) {
            throw error;
        }
        throw new Error('SCRAPING_ERROR: replacement profile dataset read failed.');
    }
    if (
        !Array.isArray(page.items)
        || !Number.isInteger(page.total)
        || page.total < 0
        || page.total > count
        || page.items.length !== page.total
    ) {
        throw new Error('SCRAPING_SCHEMA_ERROR: replacement profile dataset did not settle.');
    }

    return page;
}
