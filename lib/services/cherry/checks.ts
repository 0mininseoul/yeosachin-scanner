import { type CherryAvatarSource, cherryAvatarSources, noteCherryAvatars } from './avatar-sources';
import {
    APIFY_COREGENT_FOLLOWING_ACTOR_ID, APIFY_COREGENT_FOLLOWING_BUILD, APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID,
    APIFY_OFFICIAL_RELATIONSHIP_BUILD, APIFY_PROFILE_ACTOR_ID, APIFY_RELATIONSHIP_ACTOR_ID, DEFAULT_APIFY_RELATIONSHIP_BUILD,
} from '@/lib/services/instagram/providers/apify';
import type { ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import {
    canCollect, CHERRY_DIRECTIONS, CHERRY_LIST_COVERAGE, CHERRY_SECOND_LIST_COVERAGE, countsSuggestMutual, coverageRatio,
    diffBaseline, diffObservations, listGap, replayCounts, unionLists, type CherryCountRecord, type CherryCounts, type CherryDiff, type CherryDirection,
    type CherryListAccount, type CherryObservation, type CherryRelation,
} from './detection';
import { cherryProfileSlots } from './apify-slots';
import { CherryDeferError, cherryErrorCode } from './errors';
import {
    CHERRY_COREGENT_RELATIONSHIP_USD_PER_ITEM, CHERRY_COREGENT_RELATIONSHIP_USD_PER_RUN, CHERRY_LIST_MIN,
    CHERRY_OFFICIAL_RELATIONSHIP_USD_PER_ITEM, CHERRY_PROFILE_USD, CHERRY_RELATIONSHIP_USD_PER_ITEM, coregentRelationshipInput,
    coregentRelationshipMaxCharge, officialRelationshipInput, officialRelationshipMaxCharge, parseCoregentRelationshipRows,
    parseOfficialRelationshipRows, parseProfileRows, parseRelationshipRows, relationshipInput, relationshipMaxCharge,
    type CherryProfile, type CherryProfileResult,
} from './instagram';
import {
    cherryProfileReadSlots, hasCherryShortRun, readCherryShortRun, rejectCherryRun, runCherryActor, type CherryRunRequest, type CherryRunResult,
} from './provider-runs';
import { CherryDatabaseError, cherryRpc } from './rpc';
import {
    isCherryTargetBlocked, loadCherryCountHistory, loadCherryRelations, loadCherrySettings, loadCherrySubscription,
    type CherryCheck, type CherrySettings, type CherrySubscription,
} from './store';
import { isCherryTargetSuspended } from './target-reports';

/**
 * Public lists above this are not read; the provider cost and completeness both degrade. It is also the total at which a
 * registered account ends with a refund ('too_large'), so it stays 500 above the registration limit
 * (cherry_settings.max_relationships, 2,000 since 2026-12-09) to leave a registered account room to grow.
 */
const HARD_LIST_LIMIT = 2500;
const CONFIRM_UNAVAILABLE_SECONDS = 3600;
const HIDDEN_ALLOWANCE = 3;
/** A public count must be recent, because a private account is confirmed by a second look an hour later. */
const PROFILE_REUSE_SECONDS = 45 * 60;
const LIST_REUSE_SECONDS = 12 * 3600;
/**
 * A short daily list is read once more an hour later by coregent's Actor, then left to the next day. Reads by the same
 * Actor minutes apart came back cut at the same place (2026-12-15: 277 of 352 four times in 33 minutes; 11 of 11
 * retries the same), and every failed read is paid for and counts against the month's rows. The retry keeps the first
 * try's public counts (see collectCherryProfiles' reuse below), so it reads the same lists against the same numbers,
 * and is judged on both reads together at the first read's bar.
 */
const DAILY_LIST_RETRY_SECONDS = 3600;
/**
 * How long a short list's retry keeps the first try's counts: the whole life of a daily check (cherry_claim_checks
 * expires one after 20 hours), so a retry the second read itself delays is still judged against the same numbers.
 */
const LIST_RETRY_PROFILE_REUSE_SECONDS = 20 * 3600;
/**
 * A first list has no next day: a new member waits for it. A short one is read once more at once by the official Actor,
 * because reads minutes apart by the same Actor were always identical (11 of 11 retries, 2026-12-15..16), and the two
 * reads together are judged (CHERRY_SECOND_LIST_COVERAGE). When even both stay short, coregent's Actor reads it a third
 * time and the three are judged together (owner, 2026-12-17: a following list that both Actors cut at its first page of
 * 25). The three reads cost at most about $0.003 a listed account.
 */
const BASELINE_SECOND_READ_SECONDS = 60;
/** Tries that wait for the first read to be read again; after them the second read is judged on its own. */
const SHORT_RUN_TRIES = 3;

/** Another Actor that reads a short list once more; its rows are added to the short read's (see collectSecondList). */
interface CherrySecondReader {
    name: string; actorId: string; actorBuild: string; coverage: number; usdPerItem: number; usdPerRun?: number;
    /** Dataset rows beyond the accounts, such as a summary row. */
    extraRows: number;
    memoryMbytes?(direction: CherryDirection): number | undefined;
    input(username: string, direction: CherryDirection, limit: number): unknown;
    maxCharge(limit: number): number;
    parse(rows: readonly unknown[], username: string, direction: CherryDirection): CherryListAccount[];
}

/** A first list's second read (owner, 2026-12-16): the official Actor, judged at 93%. */
const FIRST_LIST_READER: CherrySecondReader = {
    name: 'official', actorId: APIFY_OFFICIAL_RELATIONSHIP_ACTOR_ID, actorBuild: APIFY_OFFICIAL_RELATIONSHIP_BUILD,
    coverage: CHERRY_SECOND_LIST_COVERAGE, usdPerItem: CHERRY_OFFICIAL_RELATIONSHIP_USD_PER_ITEM, extraRows: 0,
    input: officialRelationshipInput, maxCharge: officialRelationshipMaxCharge, parse: parseOfficialRelationshipRows,
};

/**
 * A daily list's second read (owner, 2026-12-16): coregent's Actor, cheaper than the official one ($0.001 a row and a
 * $0.005 start against $0.0014), judged at the daily 95%. The paid analysis gives its followers read 1 GB.
 */
const DAILY_LIST_READER: CherrySecondReader = {
    name: 'coregent', actorId: APIFY_COREGENT_FOLLOWING_ACTOR_ID, actorBuild: APIFY_COREGENT_FOLLOWING_BUILD,
    coverage: CHERRY_LIST_COVERAGE, usdPerItem: CHERRY_COREGENT_RELATIONSHIP_USD_PER_ITEM,
    usdPerRun: CHERRY_COREGENT_RELATIONSHIP_USD_PER_RUN, extraRows: 1,
    memoryMbytes: direction => direction === 'followers' ? 1_024 : undefined,
    input: coregentRelationshipInput, maxCharge: coregentRelationshipMaxCharge, parse: parseCoregentRelationshipRows,
};
/** A first list's third read (owner, 2026-12-17): coregent's Actor after the official one, judged at the first list's 93%. */
const FIRST_LIST_THIRD_READER: CherrySecondReader = { ...DAILY_LIST_READER, coverage: CHERRY_SECOND_LIST_COVERAGE };
/** The reads a short list gets after its first, in order; the last one ends the check when the reads together stay short. */
const FIRST_LIST_READERS = [FIRST_LIST_READER, FIRST_LIST_THIRD_READER] as const;
const DAILY_LIST_READERS = [DAILY_LIST_READER] as const;
/** A direction is read again after this long even when its public count never moved. */
const RELIST_DAYS = 14;

export interface CherryCheckDeps {
    run(request: CherryRunRequest): Promise<CherryRunResult>;
    reject(ledgerId: string, code: string): Promise<void>;
    /** The rows of an operation's latest read set aside as too short, or null (see readCherryShortRun). */
    shortRun(ownerKey: string, operation: string, deadlineAtMs: number): Promise<unknown[] | null>;
    /** Whether any of these operations has a read set aside as too short (see hasCherryShortRun). */
    hasShortRun(ownerKey: string, operations: readonly string[]): Promise<boolean>;
    /** The account of the last profile read of the target that returned data by a time (see cherryProfileReadSlots). */
    profileReadSlots(subscriptionId: string, before: string): Promise<ApifyCredentialSlot[]>;
    rpc<T>(name: string, params: Record<string, unknown>): Promise<T>;
    loadSubscription(id: string): Promise<CherrySubscription | null>;
    loadRelations(id: string): Promise<Map<string, CherryRelation>>;
    /** Finished checks' counts, oldest first (see replayCounts). */
    loadCountHistory(subscriptionId: string): Promise<CherryCountRecord[]>;
    loadSettings(): Promise<CherrySettings>;
    isBlocked(instagramId: string, username: string): Promise<boolean>;
    /** An open report or a block. Checked right before anything is bought. */
    isSuspended(target: { instagramId: string | null; username: string }): Promise<boolean>;
    rowsUsed(subscriptionId: string, since: string, checkId: string): Promise<number>;
    /** The free accounts for a profile read, first choice first (see cherryProfileSlots); empty means 'secondary'. Lists always use 'secondary'. */
    profileSlots(): Promise<ApifyCredentialSlot[]>;
    now(): number;
    /** Records the picture links a check read for the report's pictures. Best effort; absent in tests. */
    noteAvatars?(subscriptionId: string, sources: readonly CherryAvatarSource[]): Promise<void>;
}

const defaultDeps: CherryCheckDeps = {
    run: request => runCherryActor(request),
    reject: (id, code) => rejectCherryRun(id, code),
    shortRun: (ownerKey, op, deadlineAtMs) => readCherryShortRun(ownerKey, op, deadlineAtMs),
    hasShortRun: (ownerKey, operations) => hasCherryShortRun(ownerKey, operations),
    profileReadSlots: (subscriptionId, before) => cherryProfileReadSlots(subscriptionId, before),
    rpc: (name, params) => cherryRpc(name, params),
    loadSubscription: loadCherrySubscription,
    loadRelations: loadCherryRelations,
    loadCountHistory: loadCherryCountHistory,
    loadSettings: loadCherrySettings,
    isBlocked: isCherryTargetBlocked,
    isSuspended: isCherryTargetSuspended,
    profileSlots: () => cherryProfileSlots(),
    rowsUsed: (subscriptionId, since, checkId) => cherryRpc<number>('cherry_rows_used', { p_subscription: subscriptionId, p_since: since, p_check: checkId }),
    now: () => Date.now(),
    noteAvatars: noteCherryAvatars,
};

export function relationshipBuild(env: Record<string, string | undefined> = process.env): string {
    const build = env.APIFY_RELATIONSHIP_BUILD?.trim();
    // The paid analysis's pinned build: the provider deletes old builds, and a start on a deleted one is refused (403).
    return build && /^\d+\.\d+\.\d+$/.test(build) ? build : DEFAULT_APIFY_RELATIONSHIP_BUILD;
}

/** One ledger series per check; an operator retry starts a new one. */
function operation(base: string, check: CherryCheck): string {
    return `${base}_s${check.series}`;
}

export async function collectCherryProfiles(input: {
    ownerKey: string; operation: string; subscriptionId: string | null; slot: ApifyCredentialSlot;
    usernames: readonly string[]; deadlineAtMs: number; reuseSeconds?: number;
    /** The Apify run's own limit; see CherryRunRequest.waitUntilDeadline for a lookup's shorter one. */
    timeoutSecs?: number; waitUntilDeadline?: boolean;
}, run: CherryCheckDeps['run'] = defaultDeps.run): Promise<{ profiles: Map<string, CherryProfileResult>; ledgerId: string }> {
    const charge = Number((input.usernames.length * CHERRY_PROFILE_USD).toFixed(6));
    const result = await run({
        ownerKey: input.ownerKey, operation: input.operation, subscriptionId: input.subscriptionId, slot: input.slot,
        actorId: APIFY_PROFILE_ACTOR_ID, input: { usernames: [...input.usernames] }, items: input.usernames.length + 1,
        maxChargeUsd: charge, executionMaxChargeUsd: Number((charge + 0.0004).toFixed(6)),
        estimatedUsdPerItem: 0.0023, timeoutSecs: input.timeoutSecs ?? 300, deadlineAtMs: input.deadlineAtMs,
        reuseSeconds: input.reuseSeconds ?? PROFILE_REUSE_SECONDS,
        ...(input.waitUntilDeadline ? { waitUntilDeadline: true } : {}),
    });
    return { profiles: parseProfileRows(result.rows, input.usernames), ledgerId: result.ledgerId };
}

/** Apify's answers that the account itself cannot run: unauthorized, out of credit, or forbidden. */
const ACCOUNT_REJECTIONS = new Set([401, 402, 403]);

/**
 * Only failures known to have bought nothing more: the account refused the start, or the run ended without data.
 * An unconfirmed start may still be running and is never bought again elsewhere; a run still going, or too little
 * time, waits for the next try.
 */
function freeAccountFailed(error: unknown): error is CherryDeferError {
    if (!(error instanceof CherryDeferError)) return false;
    if (error.code === 'provider_run_failed') return true;
    return error.code === 'provider_rejected' && ACCOUNT_REJECTIONS.has(error.options.providerStatus ?? 0);
}

/** Free accounts a profile read may try before 'secondary': the first choice and one other. */
const FREE_PROFILE_TRIES = 2;

/**
 * A profile read on a free account (see cherryProfileSlots). When that account surely bought nothing, the read runs
 * once on 'secondary'; a failed run's ledger row lets the same owner and operation reserve again there.
 *
 * A start the free account refused at once (401/402/403, as a busy account answers), on a read with no refusal before,
 * first tries one other free account. Only then: every refusal counts toward the five that end the read
 * (cherry_reserve_run), and a run that failed after waiting leaves too little time for a second free run.
 */
export async function collectCherryProfilesWithFallback(
    { avoidSlots = [], ...input }: Omit<Parameters<typeof collectCherryProfiles>[0], 'slot'> & {
        /** Accounts this read must not use: a second look at a target is read by another account than the first. */
        avoidSlots?: readonly ApifyCredentialSlot[];
    },
    deps: { run?: CherryCheckDeps['run']; profileSlots?: CherryCheckDeps['profileSlots'] } = {},
): Promise<{ profiles: Map<string, CherryProfileResult>; ledgerId: string }> {
    const run = deps.run ?? defaultDeps.run;
    const free = (await (deps.profileSlots ?? defaultDeps.profileSlots)())
        .filter(slot => slot !== 'secondary' && !avoidSlots.includes(slot)).slice(0, FREE_PROFILE_TRIES);
    for (const slot of free) {
        try {
            return await collectCherryProfiles({ ...input, slot }, run);
        } catch (error) {
            if (!freeAccountFailed(error)) throw error;
            console.warn('[cherry] profile read refused by a free account', { reason: error.code, status: error.options.providerStatus ?? null, free: slot });
            if (error.code !== 'provider_rejected' || error.options.attempt !== 1) break;
        }
    }
    // With 'secondary' itself to avoid and no other account free, the look waits for one rather than read twice there.
    if (avoidSlots.includes('secondary')) throw new CherryDeferError('profile_confirm_waiting', { delaySeconds: 900 });
    if (free.length > 0) console.warn('[cherry] profile read on secondary', { reason: 'free_accounts_refused', tried: free.length });
    return collectCherryProfiles({ ...input, slot: 'secondary' }, run);
}

async function collectList(input: {
    check: CherryCheck; subscription: CherrySubscription; profile: CherryProfile; direction: CherryDirection; deadlineAtMs: number;
}, deps: CherryCheckDeps): Promise<CherryListAccount[]> {
    const declared = input.direction === 'followers' ? input.profile.followersCount : input.profile.followingCount;
    if (declared === 0) return [];
    const limit = Math.max(CHERRY_LIST_MIN, Math.min(HARD_LIST_LIMIT, declared + 10));
    const ownerKey = `check:${input.check.id}`;
    const baseline = input.check.kind === 'baseline';
    const earlier = await readShortRun(deps, ownerKey, operation(input.direction, input.check), input.check, input.deadlineAtMs);
    if (earlier) {
        const readers = baseline ? FIRST_LIST_READERS : DAILY_LIST_READERS;
        return collectSecondList({ ...input, declared, limit, ownerKey, earlier, readers }, deps);
    }
    const result = await deps.run({
        ownerKey, operation: operation(input.direction, input.check),
        subscriptionId: input.subscription.id, slot: 'secondary', actorId: APIFY_RELATIONSHIP_ACTOR_ID,
        actorBuild: relationshipBuild(), input: relationshipInput(input.profile.username, input.direction, limit), items: limit,
        maxChargeUsd: relationshipMaxCharge(limit), estimatedUsdPerItem: CHERRY_RELATIONSHIP_USD_PER_ITEM,
        timeoutSecs: 900, deadlineAtMs: input.deadlineAtMs, reuseSeconds: LIST_REUSE_SECONDS,
    });
    let accounts: CherryListAccount[];
    try {
        accounts = parseRelationshipRows(result.rows, input.profile.username, input.direction);
    } catch {
        await deps.reject(result.ledgerId, 'schema');
        throw new CherryDeferError('list_schema', { delaySeconds: 1800 });
    }
    // In a short list a single hidden account is a large share, so a few are accepted once a retry agrees.
    const fewHidden = result.attempt >= 2 && accounts.length > 0 && listGap(accounts.length, declared) <= HIDDEN_ALLOWANCE;
    if (!fewHidden && coverageRatio(accounts.length, declared) < CHERRY_LIST_COVERAGE) {
        await deps.reject(result.ledgerId, 'incomplete');
        throw new CherryDeferError('list_incomplete', { delaySeconds: baseline ? BASELINE_SECOND_READ_SECONDS : DAILY_LIST_RETRY_SECONDS });
    }
    return accounts;
}

/**
 * The rows of a read set aside as too short, or null when there is none. One that cannot be read back is waited for a
 * few tries, then counts as empty.
 */
async function readShortRun(
    deps: CherryCheckDeps, ownerKey: string, op: string, check: CherryCheck, deadlineAtMs: number,
): Promise<unknown[] | null> {
    return deps.shortRun(ownerKey, op, deadlineAtMs).catch(error => {
        if (error instanceof CherryDeferError && check.attempts >= SHORT_RUN_TRIES) return [];
        throw error;
    });
}

/**
 * A later reader's own read set aside as too short on an earlier try, or null to buy it. One that cannot be read back is
 * waited for a few tries like a first read, then bought again rather than dropped: the reads together may need it.
 */
async function readKeptRead(
    deps: CherryCheckDeps, ownerKey: string, op: string, check: CherryCheck, deadlineAtMs: number,
): Promise<unknown[] | null> {
    return deps.shortRun(ownerKey, op, deadlineAtMs).catch(error => {
        if (error instanceof CherryDeferError && !error.options.terminal && check.attempts >= SHORT_RUN_TRIES) return null;
        throw error;
    });
}

/**
 * A short list's further reads, each by another Actor and each added to the reads before it. The first reader that
 * brings the reads together to its coverage ends it; after the last one the check fails for the operator. A reader
 * set aside as too short on an earlier try (a later one was still running then) is read back, not bought again.
 */
async function collectSecondList(input: {
    check: CherryCheck; subscription: CherrySubscription; profile: CherryProfile; direction: CherryDirection; deadlineAtMs: number;
    declared: number; limit: number; ownerKey: string; earlier: readonly unknown[]; readers: readonly CherrySecondReader[];
}, deps: CherryCheckDeps): Promise<CherryListAccount[]> {
    let accounts: CherryListAccount[] = [];
    try {
        accounts = parseRelationshipRows(input.earlier, input.profile.username, input.direction);
    } catch {
        // The first read was parsed once already; a read that no longer parses only adds nothing.
    }
    for (const [index, reader] of input.readers.entries()) {
        const last = index === input.readers.length - 1;
        const op = operation(`${input.direction}_${reader.name}`, input.check);
        const kept = last ? null : await readKeptRead(deps, input.ownerKey, op, input.check, input.deadlineAtMs);
        let read: CherryListAccount[] = [];
        let ledgerId: string | null = null;
        if (kept) {
            try {
                read = reader.parse(kept, input.profile.username, input.direction);
            } catch {
                // Parsed once already when it was set aside; a read that no longer parses only adds nothing.
                console.warn('[cherry] a list read set aside no longer parses', { reader: reader.name, direction: input.direction });
            }
        } else {
            const memory = reader.memoryMbytes?.(input.direction);
            const result = await deps.run({
                ownerKey: input.ownerKey, operation: op,
                subscriptionId: input.subscription.id, slot: 'secondary', actorId: reader.actorId, actorBuild: reader.actorBuild,
                input: reader.input(input.profile.username, input.direction, input.limit), items: input.limit + reader.extraRows,
                maxChargeUsd: reader.maxCharge(input.limit), estimatedUsdPerItem: reader.usdPerItem,
                ...(reader.usdPerRun ? { estimatedUsdPerRun: reader.usdPerRun } : {}), ...(memory ? { memoryMbytes: memory } : {}),
                timeoutSecs: 900, deadlineAtMs: input.deadlineAtMs, reuseSeconds: LIST_REUSE_SECONDS,
            });
            ledgerId = result.ledgerId;
            try {
                read = reader.parse(result.rows, input.profile.username, input.direction);
            } catch {
                await deps.reject(result.ledgerId, 'schema');
                throw new CherryDeferError('list_schema', { delaySeconds: 1800 });
            }
        }
        accounts = unionLists(read, accounts);
        const fewHidden = accounts.length > 0 && listGap(accounts.length, input.declared) <= HIDDEN_ALLOWANCE;
        if (fewHidden || coverageRatio(accounts.length, input.declared) >= reader.coverage) return accounts;
        if (ledgerId) await deps.reject(ledgerId, 'incomplete');
    }
    throw new CherryDeferError('list_incomplete', { delaySeconds: 0, terminal: true });
}

/** Both directions run together; one failure still lets the other finish and be resumed. */
async function collectBoth(
    directions: readonly CherryDirection[], task: (direction: CherryDirection) => Promise<CherryListAccount[]>,
): Promise<Map<CherryDirection, CherryListAccount[]>> {
    const settled = await Promise.allSettled(directions.map(task));
    const failure = settled.find(item => item.status === 'rejected');
    if (failure?.status === 'rejected') {
        // Prefer a failure that needs a person over one that only waits.
        const terminal = settled.find(item => item.status === 'rejected'
            && item.reason instanceof CherryDeferError && item.reason.options.terminal);
        throw terminal?.status === 'rejected' ? terminal.reason : failure.reason;
    }
    return new Map(settled.map((item, index) => [directions[index], (item as PromiseFulfilledResult<CherryListAccount[]>).value]));
}

function relationPayload(diff: CherryDiff) {
    return diff.changed.map(row => ({
        id: row.id, username: row.username, full_name: row.fullName, is_private: row.isPrivate, is_verified: row.isVerified,
        follower: row.follower, following: row.following, follower_new: row.followerNew, following_new: row.followingNew,
        follower_misses: row.followerMisses, following_misses: row.followingMisses,
        follower_missing_since: row.followerMissingSince, following_missing_since: row.followingMissingSince,
    }));
}

/** Why lists went unread: 'paced' were wanted but the month's rows were short; 'moved' changed but hold no new mutual. */
interface CherryUnread { paced: readonly CherryDirection[]; moved: readonly CherryDirection[] }

/** A saved read not bought from a provider: where it came from, and the rows it charges against the month's (none). */
interface CherryReadSource { source: string; items: number }

async function applyDiff(
    check: CherryCheck, diff: CherryDiff, profile: CherryProfile, lists: ReadonlyMap<CherryDirection, CherryListAccount[]>,
    unread: CherryUnread, deps: CherryCheckDeps, readSource?: CherryReadSource,
): Promise<void> {
    const listed = (direction: CherryDirection, count: number) => {
        const accounts = lists.get(direction);
        return accounts ? { [direction]: { count, gap: listGap(accounts.length, count) } } : {};
    };
    await deps.rpc('cherry_apply_check', { p_check: check.id, p_lease: check.lease_token, p_payload: {
        ...listed('followers', profile.followersCount), ...listed('following', profile.followingCount),
        items: readSource?.items ?? [...lists.values()].reduce((sum, accounts) => sum + accounts.length, 0), mutuals: diff.mutuals,
        relations: relationPayload(diff),
        events: diff.events.map(event => ({
            id: event.id, username: event.username, full_name: event.fullName, is_private: event.isPrivate,
            is_verified: event.isVerified, kind: event.kind, certainty: event.certainty, position: event.position,
        })),
        result: {
            read: [...lists.keys()], paced: unread.paced, moved: unread.moved,
            followers: profile.followersCount, following: profile.followingCount,
            new: diff.events.filter(event => event.kind === 'new').length,
            supplement: diff.events.filter(event => event.kind === 'supplement').length,
            ...(readSource ? { source: readSource.source } : {}),
        },
    } });
    // After the lists are applied, so the database knows the current mutuals. Never fails the applied check.
    try {
        await deps.noteAvatars?.(check.subscription_id, cherryAvatarSources(profile, lists.values()));
    } catch (error) {
        console.warn('[cherry] avatar links not recorded', { code: cherryErrorCode(error) });
    }
}

/** A target that can no longer be served ends with a refund instead of failing, and charging, every day. */
function unavailableCode(observed: CherryProfileResult, subscription: CherrySubscription): 'private' | 'not_found' | 'too_large' | null {
    if (observed.status === 'not_found') return 'not_found';
    if (observed.status !== 'found') return null;
    // A recycled handle belongs to someone else, so the registered account is gone.
    if (observed.profile.id !== subscription.target_instagram_id) return 'not_found';
    if (observed.profile.isPrivate) return 'private';
    return observed.profile.followersCount + observed.profile.followingCount > HARD_LIST_LIMIT ? 'too_large' : null;
}

/** The reservation's own budget test without the unsettled runs: a fresh balance with room left above the reserve. */
function secondaryBudgetOpen(settings: CherrySettings, nowMs: number): boolean {
    const observedAt = Date.parse(settings.apify_observed_at ?? '');
    if (!Number.isFinite(observedAt) || nowMs - observedAt > 60 * 60_000) return false;
    const left = (settings.apify_limit_usd ?? 0) - (settings.apify_usage_usd ?? 0) - settings.analyzer_reserve_usd;
    return left > CHERRY_PROFILE_USD;
}

/** The counts a daily check measures change from: the lowest since each list was last read, else the stored ones. */
async function lowCounts(subscription: CherrySubscription, declared: CherryCounts, deps: CherryCheckDeps): Promise<{
    low: CherryCounts; pending: ReadonlySet<CherryDirection>;
}> {
    const replay = replayCounts(await deps.loadCountHistory(subscription.id));
    const low: CherryCounts = replay?.low ?? {
        followers: subscription.followers_count ?? declared.followers, following: subscription.following_count ?? declared.following,
    };
    return { low, pending: new Set(replay?.pending ?? []) };
}

function observationsOf(
    subscription: CherrySubscription, lists: ReadonlyMap<CherryDirection, CherryListAccount[]>, declared: CherryCounts, low: CherryCounts,
): CherryObservation[] {
    return [...lists].map(([direction, accounts]) => ({
        direction, accounts, declaredCount: declared[direction], previousCount: low[direction],
        previousGap: direction === 'followers' ? subscription.followers_gap : subscription.following_gap,
    }));
}

/**
 * What an operator's signed-in read of both lists changes (owner, 2026-12-18), for a target Instagram cuts for every
 * logged-out reader: a first list as diffBaseline, a daily one against the stored relations as a check's own lists are
 * judged. A signed-in read passes at 90%, below the daily 95%, so two reads can leave out different accounts: an unseen
 * account that is only 'possible' (more unseen than the count grew) is kept as a supplement instead of reported as new,
 * and only confirmed new mutuals reach the member.
 */
export async function diffCherryOperatorLists(
    kind: CherryCheck['kind'], subscription: CherrySubscription, profile: CherryProfile,
    lists: ReadonlyMap<CherryDirection, CherryListAccount[]>, deps: CherryCheckDeps = defaultDeps,
): Promise<CherryDiff> {
    if (kind === 'baseline') return diffBaseline(lists.get('followers') ?? [], lists.get('following') ?? []);
    const declared: CherryCounts = { followers: profile.followersCount, following: profile.followingCount };
    const { low } = await lowCounts(subscription, declared, deps);
    const relations = await deps.loadRelations(subscription.id);
    return diffObservations(relations, observationsOf(subscription, lists, declared, low), deps.now(), { reportPossible: false });
}

/** Saves an operator's read on the check it replaces, held with a lease; nothing was bought, so no rows are charged. */
export async function applyCherryOperatorLists(
    check: CherryCheck, diff: CherryDiff, profile: CherryProfile, lists: ReadonlyMap<CherryDirection, CherryListAccount[]>,
    deps: CherryCheckDeps = defaultDeps,
): Promise<void> {
    await applyDiff(check, diff, profile, lists, { paced: [], moved: [] }, deps, { source: 'operator_logged_in_read', items: 0 });
}

async function runCheck(check: CherryCheck, deadlineAtMs: number, deps: CherryCheckDeps): Promise<void> {
    const [subscription, settings] = await Promise.all([deps.loadSubscription(check.subscription_id), deps.loadSettings()]);
    if (!subscription || !['preparing', 'active'].includes(subscription.status)) {
        throw new CherryDeferError('subscription_inactive', { delaySeconds: 0, terminal: true });
    }
    if (await deps.isBlocked(subscription.target_instagram_id, subscription.target_username)) {
        const ended = await deps.rpc<{ refundKrw?: number }>('cherry_end_with_refund', { p_subscription: subscription.id, p_reason: 'target_blocked' });
        await deps.rpc('cherry_queue_notification', {
            p_subscription: subscription.id, p_kind: 'target_unavailable', p_dedupe: `unavailable:${subscription.id}`,
            p_payload: { code: 'blocked', refundKrw: ended?.refundKrw ?? 0 }, p_report: null,
        });
        throw new CherryDeferError('target_blocked', { delaySeconds: 0, terminal: true });
    }
    // A report stops the account before anyone checks who sent it. The paused subscription is not
    // claimed again until an operator releases it, so this attempt is not counted.
    if (await deps.isSuspended({ instagramId: subscription.target_instagram_id, username: subscription.target_username })) {
        await deps.rpc('cherry_hold_reported_subscription', { p_subscription: subscription.id });
        throw new CherryDeferError('target_reported', { delaySeconds: 600, countAttempt: false });
    }
    // The lists need 'secondary'. While its budget is closed, a count read on a free account would only be bought again
    // every hour for nothing, so the check waits the way a reservation refused for budget does.
    if (!secondaryBudgetOpen(settings, deps.now())) {
        throw new CherryDeferError('provider_budget', { delaySeconds: 1800, countAttempt: false });
    }
    // The daily count read runs on a free account; 'secondary' pays for the follower and following lists, and for this
    // read only when the free account fails.
    // A short list's retry keeps the first try's counts whatever delayed it since (its second read still running, the
    // first read not readable at once); any other try (a private target's second look an hour later included) buys a
    // fresh one. The ledger, not the last error, says whether a list came back short.
    const listRetry = check.kind === 'daily'
        && await deps.hasShortRun(`check:${check.id}`, CHERRY_DIRECTIONS.map(direction => operation(direction, check)));
    // A target that looked private, gone or too large is looked at again before the subscription ends with a refund, and
    // by another Apify account than the read that marked it, so one account's answer never ends a subscription alone
    // (owner, 2026-12-19: three ended as private on one free account's two reads, all public when looked at signed in).
    // The marking read is found by the subscription, so a new check or series the next day still avoids it. Only reads
    // from before the mark are kept from being read again; this look's own run is reused like any other on a later try.
    // A short list's retry comes after a look that read the target, so its own reuse rule goes first.
    const since = Date.parse(subscription.unavailable_since ?? '');
    const confirming = !listRetry && Boolean(subscription.unavailable_code) && Number.isFinite(since);
    const avoidSlots = confirming ? await deps.profileReadSlots(subscription.id, new Date(since).toISOString()) : [];
    const sinceMark = Math.floor((deps.now() - since) / 1000) - 60;
    const { profiles, ledgerId } = await collectCherryProfilesWithFallback({
        ownerKey: `check:${check.id}`, operation: operation('profile', check),
        subscriptionId: subscription.id, usernames: [subscription.target_username], deadlineAtMs,
        ...(listRetry ? { reuseSeconds: LIST_RETRY_PROFILE_REUSE_SECONDS }
            : confirming ? { avoidSlots, reuseSeconds: Math.max(0, Math.min(PROFILE_REUSE_SECONDS, sinceMark)) } : {}),
    }, deps);
    const observed = profiles.get(subscription.target_username.toLowerCase());
    if (!observed || observed.status === 'unavailable') {
        await deps.reject(ledgerId, 'profile_unusable');
        throw new CherryDeferError('profile_unavailable', { delaySeconds: 900 });
    }
    const unavailable = unavailableCode(observed, subscription);
    if (unavailable) {
        await deps.rpc('cherry_mark_unavailable', {
            p_check: check.id, p_lease: check.lease_token, p_code: unavailable, p_confirm_seconds: CONFIRM_UNAVAILABLE_SECONDS,
        });
        return;
    }
    if (observed.status !== 'found') throw new CherryDeferError('profile_unavailable', { delaySeconds: 900 });
    const profile = observed.profile;
    const collect = (direction: CherryDirection) => collectList({ check, subscription, profile, direction, deadlineAtMs }, deps);

    if (check.kind === 'baseline') {
        const lists = await collectBoth(CHERRY_DIRECTIONS, collect);
        await applyDiff(check, diffBaseline(lists.get('followers') ?? [], lists.get('following') ?? []), profile, lists,
            { paced: [], moved: [] }, deps);
        return;
    }

    const nowMs = deps.now();
    const declared: CherryCounts = { followers: profile.followersCount, following: profile.followingCount };
    // Measured from the lowest count since each list was last read; the stored counts are those of the last read.
    const { low, pending } = await lowCounts(subscription, declared, deps);
    const suggests = countsSuggestMutual(declared, low);
    const moved = CHERRY_DIRECTIONS.filter(direction => declared[direction] !== low[direction]);
    const listedAt = { followers: subscription.followers_listed_at, following: subscription.following_listed_at };
    const stale = (direction: CherryDirection) => {
        const at = listedAt[direction];
        return at === null || nowMs - Date.parse(at) >= RELIST_DAYS * 86_400_000;
    };
    // Counted from the paid-run ledger over at most the last 30 days, so unusable lists are included
    // and a list that never succeeds cannot start a new month of its own.
    const periodStartMs = Math.max(nowMs - 30 * 86_400_000, Date.parse(subscription.items_period_start ?? subscription.created_at));
    let used = await deps.rowsUsed(subscription.id, new Date(periodStartMs).toISOString(), check.id);
    const wanted: CherryDirection[] = [];
    const paced: CherryDirection[] = [];
    for (const direction of CHERRY_DIRECTIONS) {
        if (stale(direction) || pending.has(direction) || suggests) {
            const allowed = canCollect({
                nowMs, periodStartMs, used, planned: declared[direction],
                monthlyLimit: settings.monthly_item_limit, listTotal: declared.followers + declared.following,
            });
            (allowed ? wanted : paced).push(direction);
            if (allowed) used += declared[direction];
        }
    }
    const lists = await collectBoth(wanted, collect);
    const unread: CherryUnread = { paced, moved: lists.size === 0 && paced.length === 0 ? moved : [] };
    if (lists.size === 0) {
        await applyDiff(check, { changed: [], events: [], mutuals: 0 }, profile, lists, unread, deps);
        return;
    }
    const relations = await deps.loadRelations(subscription.id);
    await applyDiff(check, diffObservations(relations, observationsOf(subscription, lists, declared, low), nowMs), profile, lists, unread, deps);
}

export async function processCherryCheck(
    check: CherryCheck, deadlineAtMs: number, deps: CherryCheckDeps = defaultDeps,
): Promise<{ outcome: 'done' | 'deferred' | 'failed' | 'fenced'; code?: string }> {
    try {
        await runCheck(check, deadlineAtMs, deps);
        return { outcome: 'done' };
    } catch (error) {
        // Another worker owns this check now; its result stands.
        if (error instanceof CherryDatabaseError && error.databaseCode === 'CHERRY_CHECK_FENCE') return { outcome: 'fenced' };
        const defer = error instanceof CherryDeferError ? error.options : { delaySeconds: 600 };
        const code = cherryErrorCode(error);
        await deps.rpc('cherry_defer_check', {
            p_check: check.id, p_lease: check.lease_token, p_error: code, p_delay_seconds: defer.delaySeconds,
            p_terminal: defer.terminal ?? false, p_count_attempt: defer.countAttempt ?? true,
        });
        return { outcome: defer.terminal ? 'failed' : 'deferred', code };
    }
}
