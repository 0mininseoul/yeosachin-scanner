import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    getApifyClient,
    startOrResumeApifyActor,
    withinInvocationDeadline,
    type ApifyClientLike,
} from '@/lib/services/instagram/providers/apify-relationship';
import type { ApifyCredentialSlot, ProviderCallContext } from '@/lib/services/instagram/providers/types';
import { CherryDeferError } from './errors';
import { assertNoDatabaseError, cherryRpc } from './rpc';

export interface CherryRunRequest {
    ownerKey: string;
    operation: string;
    subscriptionId: string | null;
    slot: ApifyCredentialSlot;
    actorId: string;
    actorBuild?: string;
    input: unknown;
    /** Largest dataset this run may return. */
    items: number;
    maxChargeUsd: number;
    /** Runtime cap; a little above the billing ceiling so the last charge does not abort the run. */
    executionMaxChargeUsd?: number;
    estimatedUsdPerItem: number;
    /** A fee charged once a run, such as an Actor's start fee. */
    estimatedUsdPerRun?: number;
    memoryMbytes?: number;
    timeoutSecs: number;
    deadlineAtMs: number;
    /** A finished run younger than this is read again instead of being bought again. */
    reuseSeconds: number;
    /**
     * Keep waiting for a running actor until the deadline instead of handing it to the next try: for a lookup someone
     * is watching, whose short run timeout then ends a stuck run in this call.
     */
    waitUntilDeadline?: boolean;
}

interface Reservation {
    outcome: 'reserved' | 'resume' | 'busy' | 'capacity' | 'budget' | 'ambiguous' | 'exhausted';
    id: string;
    runId?: string;
    slot: ApifyCredentialSlot;
    maxChargeUsd: number;
    attempt: number;
    status?: string;
}

export interface CherryRunResult {
    ledgerId: string;
    /** One more than the number of runs that failed or could not be used. */
    attempt: number;
    rows: unknown[];
}

export interface CherryRunDeps {
    reserve(request: CherryRunRequest): Promise<Reservation>;
    update(id: string, patch: Record<string, unknown>): Promise<void>;
    client(slot: ApifyCredentialSlot): ApifyClientLike;
    sleep(ms: number): Promise<void>;
}

const DEFERRED: Record<string, { delaySeconds: number; terminal?: boolean; countAttempt?: boolean }> = {
    busy: { delaySeconds: 120, countAttempt: false },
    capacity: { delaySeconds: 60, countAttempt: false },
    budget: { delaySeconds: 1800, countAttempt: false },
    ambiguous: { delaySeconds: 0, terminal: true },
    exhausted: { delaySeconds: 0, terminal: true },
};

const defaultDeps: CherryRunDeps = {
    reserve: request => cherryRpc<Reservation>('cherry_reserve_run', {
        p_owner_key: request.ownerKey, p_operation: request.operation, p_subscription: request.subscriptionId,
        p_slot: request.slot, p_actor: request.actorId, p_items: request.items, p_max_charge: request.maxChargeUsd, p_reuse_seconds: request.reuseSeconds,
    }),
    async update(id, patch) {
        const { error } = await supabaseAdmin.from('cherry_provider_runs').update(patch).eq('id', id);
        assertNoDatabaseError('provider_run_update', error);
    },
    client: slot => getApifyClient(process.env, slot),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/** One dataset page that does not answer is asked again; the Apify client alone would wait 360 seconds for it. */
const DATASET_PAGE_TIMEOUT_MS = 30_000;

async function readDataset(
    client: ApifyClientLike, datasetId: string, limit: number, deadlineAtMs: number, deps: CherryRunDeps,
): Promise<unknown[]> {
    const rows: unknown[] = [];
    let retries = 0;
    for (;;) {
        // The run is finished and stays recorded as started, so the next try reads it again without buying it again.
        if (Date.now() >= deadlineAtMs) throw new CherryDeferError('dataset_unsettled', { delaySeconds: 30, countAttempt: false });
        let page;
        try {
            page = await withinInvocationDeadline(
                client.dataset(datasetId).listItems({ offset: rows.length, limit: Math.min(1000, limit - rows.length + 1) }),
                Math.min(Date.now() + DATASET_PAGE_TIMEOUT_MS, deadlineAtMs),
            );
        } catch {
            page = null;
        }
        // A finished run can briefly report an unsettled dataset.
        const settled = page && Array.isArray(page.items) && rows.length + page.items.length <= page.total
            && (page.items.length > 0 || rows.length >= page.total) && (page.total > 0 || retries > 0);
        if (!page || !settled) {
            retries += 1;
            if (retries > 4) throw new CherryDeferError('dataset_unsettled', { delaySeconds: 120 });
            await deps.sleep(500 * 2 ** retries);
            continue;
        }
        rows.push(...page.items);
        if (rows.length > limit) throw new CherryDeferError('dataset_limit_exceeded', { delaySeconds: 0, terminal: true });
        if (rows.length >= page.total) return rows;
    }
}

/** Starts one paid run at most once per ledger row and resumes it after an interruption. */
export async function runCherryActor(request: CherryRunRequest, deps: CherryRunDeps = defaultDeps): Promise<CherryRunResult> {
    const waitSecs = Math.floor((request.deadlineAtMs - Date.now()) / 1000) - 20;
    if (waitSecs < 20) throw new CherryDeferError('deadline', { delaySeconds: 5, countAttempt: false });
    const reservation = await deps.reserve(request);
    const deferred = DEFERRED[reservation.outcome];
    if (deferred) throw new CherryDeferError(`provider_${reservation.outcome}`, deferred);

    const client = deps.client(reservation.slot);
    let rejectedStatus: number | undefined;
    let startedRunId: string | undefined;
    const context = {
        resumeRunId: reservation.outcome === 'resume' ? reservation.runId : undefined,
        logicalProvider: 'apify', actorId: request.actorId,
        credentialSlot: reservation.slot, maxChargeUsd: Number(reservation.maxChargeUsd),
        invocationDeadlineAtMs: request.deadlineAtMs,
        recordUsage: () => undefined,
        onRunStarted: (runId: string) => {
            startedRunId = runId;
            return deps.update(reservation.id, { status: 'started', run_id: runId });
        },
        onRunStartRejected: ({ statusCode }: { statusCode: number }) => {
            rejectedStatus = statusCode;
            return deps.update(reservation.id, {
                status: 'rejected', error_code: `http_${statusCode}`, finished_at: new Date().toISOString(),
            });
        },
        onRunStartAmbiguous: () => deps.update(reservation.id, {
            status: 'ambiguous', error_code: 'start_unconfirmed', finished_at: new Date().toISOString(),
        }),
    } as unknown as ProviderCallContext;

    let run;
    let resumeRunId = context.resumeRunId;
    let waitLimitSecs = waitSecs;
    for (let waits = 1; ; waits += 1) {
        try {
            run = await startOrResumeApifyActor(client, request.actorId, request.input, {
                logicalProvider: 'apify', credentialSlot: reservation.slot,
                ...(request.actorBuild ? { actorBuild: request.actorBuild } : {}),
                ...(request.memoryMbytes ? { memoryMbytes: request.memoryMbytes } : {}),
                timeoutSecs: request.timeoutSecs, maxItems: request.items,
                maxTotalChargeUsd: Number(reservation.maxChargeUsd),
                executionMaxTotalChargeUsd: Math.max(request.executionMaxChargeUsd ?? 0, Number(reservation.maxChargeUsd)),
                invocationWaitLimitSecs: Math.min(240, waitLimitSecs),
            }, { ...context, resumeRunId });
            break;
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.startsWith('SCRAPING_RUN_PENDING_ERROR') || message.startsWith('SCRAPING_INVOCATION_DEADLINE_ERROR')) {
                // The wait ends with the run's own timeout, a moment before Apify reports the run timed out, so a
                // lookup waits on the same run while this call has time left.
                waitLimitSecs = Math.floor((request.deadlineAtMs - Date.now()) / 1000) - 20;
                const runId = startedRunId ?? resumeRunId;
                if (request.waitUntilDeadline && waitLimitSecs >= 5 && runId && waits < 4) {
                    resumeRunId = runId;
                    // A status read that failed at once is not asked again in a tight loop.
                    await deps.sleep(1000);
                    continue;
                }
                throw new CherryDeferError('provider_pending', { delaySeconds: 30, countAttempt: false });
            }
            if (message.startsWith('SCRAPING_PROVIDER_START_REJECTED_ERROR')) {
                throw new CherryDeferError('provider_rejected', { delaySeconds: 600, providerStatus: rejectedStatus, attempt: reservation.attempt });
            }
            throw new CherryDeferError('provider_start_failed', { delaySeconds: 300 });
        }
    }
    const resumable = run.status === 'READY' || run.status === 'RUNNING' || run.status === 'TIMING-OUT' || run.status === 'ABORTING';
    if (resumable) throw new CherryDeferError('provider_pending', { delaySeconds: 30, countAttempt: false });
    if (run.status !== 'SUCCEEDED' || !run.defaultDatasetId) {
        await deps.update(reservation.id, {
            status: 'failed', error_code: `run_${String(run.status).toLowerCase().slice(0, 24)}`, finished_at: new Date().toISOString(),
        });
        throw new CherryDeferError('provider_run_failed', { delaySeconds: 300 });
    }
    const rows = await readDataset(client, run.defaultDatasetId, request.items, request.deadlineAtMs, deps);
    // Reading a finished run again must not make it look newly finished.
    if (reservation.status !== 'succeeded') await deps.update(reservation.id, {
        status: 'succeeded', items_returned: rows.length, finished_at: new Date().toISOString(),
        estimated_cost_usd: Number((rows.length * request.estimatedUsdPerItem + (request.estimatedUsdPerRun ?? 0)).toFixed(6)),
    });
    return { ledgerId: reservation.id, attempt: reservation.attempt, rows };
}

/**
 * The rows of the latest run of one operation that was set aside as too short, read again from the provider, or null
 * when there is none. A first list's second read adds them to its own (see checks.ts). A run the provider no longer
 * has gives no rows; a read that fails is tried again later (checks.ts stops waiting for it after a few tries).
 */
export async function readCherryShortRun(
    ownerKey: string, operation: string, deadlineAtMs: number, deps: CherryRunDeps = defaultDeps,
): Promise<unknown[] | null> {
    const { data, error } = await supabaseAdmin.from('cherry_provider_runs').select('run_id, credential_slot, requested_items')
        .eq('owner_key', ownerKey).eq('operation', operation).eq('status', 'failed').eq('error_code', 'incomplete')
        .not('run_id', 'is', null).order('attempt', { ascending: false }).limit(1).maybeSingle();
    assertNoDatabaseError('provider_run_short', error);
    if (!data) return null;
    const client = deps.client(data.credential_slot as ApifyCredentialSlot);
    let run;
    try {
        run = await withinInvocationDeadline(client.run(String(data.run_id)).get(), deadlineAtMs);
    } catch {
        throw new CherryDeferError('short_run_unreadable', { delaySeconds: 60 });
    }
    if (!run?.defaultDatasetId) return [];
    return readDataset(client, run.defaultDatasetId, Number(data.requested_items), deadlineAtMs, deps);
}

/**
 * The account of a check's last profile read of a subscription's target that returned data by `before`: a check marks
 * the target unavailable right after such a read, so read at the mark's time it is the read that marked it, whichever
 * check or series it was.
 */
export async function cherryProfileReadSlots(subscriptionId: string, before: string): Promise<ApifyCredentialSlot[]> {
    const { data, error } = await supabaseAdmin.from('cherry_provider_runs').select('credential_slot')
        .eq('subscription_id', subscriptionId).like('owner_key', 'check:%').like('operation', 'profile_s%')
        .eq('status', 'succeeded').lte('finished_at', before).order('finished_at', { ascending: false }).limit(1);
    assertNoDatabaseError('provider_run_slots', error);
    return (data ?? []).map(row => String(row.credential_slot) as ApifyCredentialSlot);
}

/** Whether any of these operations has a read set aside as too short: the check is a short list's retry. */
export async function hasCherryShortRun(ownerKey: string, operations: readonly string[]): Promise<boolean> {
    const { data, error } = await supabaseAdmin.from('cherry_provider_runs').select('id')
        .eq('owner_key', ownerKey).in('operation', [...operations]).eq('status', 'failed').eq('error_code', 'incomplete').limit(1);
    assertNoDatabaseError('provider_run_short_any', error);
    return (data ?? []).length > 0;
}

/** A finished run whose data cannot be used; the next try starts a new run. */
export async function rejectCherryRun(ledgerId: string, code: string, deps: CherryRunDeps = defaultDeps): Promise<void> {
    await deps.update(ledgerId, { status: 'failed', error_code: code });
}
