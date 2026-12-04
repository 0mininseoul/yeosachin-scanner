import type { InstagramProfile, InstagramFollower } from '@/lib/types/instagram';
import type { RelationshipCoveragePolicy } from '@/lib/analysis/relationship-coverage-policy';
import type {
    ProfileFetchOutcome,
    ProfileFetchSource,
} from '@/lib/domain/analysis/profile-fetch-outcome';

export type Capability = 'profile' | 'profilesBatch' | 'followers' | 'following';

export type ProviderName =
    | 'apify'
    | 'coderx'
    | 'flashapi'
    | 'rapidapi'
    | 'selfhosted'
    | 'selfhosted_auth';
export type InteractionProviderName = 'apify' | 'selfhosted_auth' | 'disabled';
export const APIFY_CREDENTIAL_SLOTS = [
    'primary',
    'secondary',
    'tertiary',
    'quaternary',
    'quinary',
    'senary',
    'septenary',
    'octonary',
    'nonary',
    'tenth',
] as const;
export type ApifyCredentialSlot = typeof APIFY_CREDENTIAL_SLOTS[number];

/** Stable same-name environment mapping for every configured Apify account. */
export const APIFY_CREDENTIAL_TOKEN_ENV: Readonly<Record<ApifyCredentialSlot, string>> =
    Object.freeze({
        primary: 'APIFY_PRIMARY_API_TOKEN',
        secondary: 'APIFY_SECONDARY_API_TOKEN',
        tertiary: 'APIFY_TERTIARY_API_TOKEN',
        quaternary: 'APIFY_QUATERNARY_API_TOKEN',
        quinary: 'APIFY_QUINARY_API_TOKEN',
        senary: 'APIFY_SENARY_API_TOKEN',
        septenary: 'APIFY_SEPTENARY_API_TOKEN',
        octonary: 'APIFY_OCTONARY_API_TOKEN',
        nonary: 'APIFY_NONARY_API_TOKEN',
        tenth: 'APIFY_TENTH_API_TOKEN',
    });

export type ApifyFreeCredentialSlot = Exclude<ApifyCredentialSlot, 'secondary'>;

export const APIFY_FREE_CREDENTIAL_SLOTS = Object.freeze(
    APIFY_CREDENTIAL_SLOTS.filter(
        (slot): slot is ApifyFreeCredentialSlot => slot !== 'secondary',
    ),
);

export function isApifyCredentialSlot(value: unknown): value is ApifyCredentialSlot {
    return typeof value === 'string'
        && APIFY_CREDENTIAL_SLOTS.includes(value as typeof APIFY_CREDENTIAL_SLOTS[number]);
}
export type ProviderCostTerminalStatus = 'succeeded' | 'failed' | 'aborted' | 'timed_out';

/** A start receipt may belong to a successor. Never abort this run after an uncertain DB acknowledgement. */
export class ProviderRunStartConfirmationPending extends Error {
    constructor(
        readonly receiptConfirmed: boolean,
        code: 'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR' | 'ANALYSIS_V2_PROVIDER_RUN_FENCE_MISMATCH'
            | 'ANALYSIS_V2_PROVIDER_RUN_RUN_CONFLICT' = 'ANALYSIS_V2_PROVIDER_RUN_PERSISTENCE_ERROR',
    ) {
        super(code);
    }
}

export interface ProviderCostRunStarted {
    logicalProvider: Extract<ProviderName, 'apify' | 'coderx'>;
    actorId: string;
    credentialSlot: ApifyCredentialSlot;
    runId: string;
    maxChargeUsd: number;
}

export interface ProviderCostRunFinished extends ProviderCostRunStarted {
    status: ProviderCostTerminalStatus;
    usageTotalUsd: number | null;
    /** Receipt from an authenticated poll of an already checkpointed Dev preflight run. */
    resumedReceipt?: { finishedAt: Date; usageTotalUsd: number };
}

interface ProviderCostRunCallbacks {
    onCostRunStarted?(input: ProviderCostRunStarted): void | Promise<void>;
    onCostRunFinished?(input: ProviderCostRunFinished): void | Promise<void>;
}

export interface ProviderRunStartRejected {
    logicalProvider: Extract<ProviderName, 'apify' | 'coderx'>;
    actorId: string;
    credentialSlot: ApifyCredentialSlot;
    maxChargeUsd: number;
    statusCode: number;
    errorType: string | null;
}

export interface ProviderRunStartAmbiguous {
    logicalProvider: Extract<ProviderName, 'apify' | 'coderx'>;
    actorId: string;
    credentialSlot: ApifyCredentialSlot;
    maxChargeUsd: number;
}

interface ProviderRunStartCallbacks {
    /** Present only on this invocation's newly reserved, unsubmitted ordinary preflight run. */
    checkFreshStartWindow?(): Promise<void>;
    onRunStartRejected?(input: ProviderRunStartRejected): void | Promise<void>;
    /**
     * The external start crossed the paid boundary but did not return a
     * trustworthy run ID.  Callers must preserve that ambiguity rather than
     * treating it as a no-call release.
     */
    onRunStartAmbiguous?(input: ProviderRunStartAmbiguous): void | Promise<void>;
}

/**
 * A dataset identifier is transient at the adapter boundary. Trusted callers
 * may durably bind an opaque digest after the provider run itself is already
 * checkpointed; no raw identifier is retained by the callback contract.
 */
interface ProviderFreshDatasetCallbacks {
    onProviderDatasetResolved?(datasetId: string): void | Promise<void>;
}

export type ScraperTelemetryStatus = 'success' | 'error';
export type ScraperFailureCategory =
    | 'configuration'
    | 'schema'
    | 'incomplete'
    | 'budget'
    | 'timeout'
    | 'provider';

export interface ScraperTelemetryEvent {
    requestId?: string;
    provider: ProviderName;
    capability: Capability;
    request_count: number;
    result_count: number;
    raw_result_count: number;
    unique_result_count: number;
    unique_ratio: number;
    fallback: boolean;
    latency_ms: number;
    status: ScraperTelemetryStatus;
    expected_result_count?: number;
    minimum_complete_count?: number;
    coverage_ratio?: number;
    failure_category?: ScraperFailureCategory;
    estimated_cost_usd: number;
    rate_limit_limit?: number;
    rate_limit_remaining?: number;
}

export type ScraperTelemetryHook = (
    event: ScraperTelemetryEvent
) => void | Promise<void>;

/** Optional trailing arguments accepted by every public scraper operation. */
export interface ScrapeRequestOptions {
    provider?: ProviderName;
    fallback?: boolean;
    expectedResultCount?: number;
    relationshipCoveragePolicy?: RelationshipCoveragePolicy;
    /** Internal paid-follower evidence handoff before the shared coverage check. */
    onIncompleteFollowerRows?(rows: readonly InstagramFollower[]): void;
    requestId?: string;
    /** Absolute deadline for ordinary (non-durable) provider I/O. */
    invocationDeadlineAtMs?: number;
    /** Cancellation fence for ordinary calls before provider work starts. */
    startCancellationSignal?: AbortSignal;
    onTelemetry?: ScraperTelemetryHook;
    /** Internal UX heartbeat emitted only when work for an exact profile starts. */
    onProfileStart?(username: string): void | Promise<void>;
    /** Internal-only profile handoff for a presentation heartbeat after collection. */
    onProfileResolved?(profile: InstagramProfile): void | Promise<void>;
    onSelfHostedAuthRunFinished?(receipt: SelfHostedAuthRunReceipt): void | Promise<void>;
    /** Required for `selfhosted_auth`; callers must forward a V2-derived identity verbatim. */
    selfHostedAuthIdentity?: SelfHostedAuthOperationIdentity;
    providerRun?: ProviderRunCheckpoint;
}

export interface SelfHostedAuthRunReceipt {
    provider: 'selfhosted_auth';
    runId: string;
    accountSlot: 'primary';
}

/** Stable V2 identity forwarded verbatim to the authenticated worker for one operation. */
export interface SelfHostedAuthOperationIdentity {
    operationKey: string;
    inputHash: string;
}

/** Durable hand-off for paid provider runs that may outlive one serverless invocation. */
export interface ProviderRunCheckpoint
    extends ProviderCostRunCallbacks, ProviderRunStartCallbacks, ProviderFreshDatasetCallbacks {
    resumeRunId?: string;
    logicalProvider?: Extract<ProviderName, 'apify' | 'coderx'>;
    actorId?: string;
    credentialSlot?: ApifyCredentialSlot;
    maxChargeUsd?: number;
    /** Required only by the named CoderX paid recovery, before its Dataset is consumed. */
    requireVerifiedActorInput?: true;
    serverStartErrorsAreAmbiguous?: true;
    startReserved?: boolean;
    /** Per-invocation wait budget; it is not part of the durable billing identity. */
    invocationWaitLimitSecs?: number;
    /** Absolute runtime deadline for provider I/O; it is not a durable billing identity. */
    invocationDeadlineAtMs?: number;
    /** Internal request fence checked only before a new paid provider run is reserved. */
    startCancellationSignal?: AbortSignal;
    onBeforeRunStart?(input: {
        logicalProvider: Extract<ProviderName, 'apify' | 'coderx'>;
        actorId: string;
        credentialSlot: ApifyCredentialSlot;
        maxChargeUsd: number;
    }): void | Promise<void>;
    onRunStarted?(runId: string): void | Promise<void>;
    /**
     * Ends the local invocation scope without releasing durable provider
     * ownership. A resumed/pending provider call may return before any
     * terminal callback, so callers must invoke this in their finally path.
     */
    onInvocationFinished?(): void | Promise<void>;
    /**
     * Internal, adopted-dataset-only allowance. It is emitted exclusively by
     * `adoptedProviderCheckpoint` for a cross-count relationship adoption.
     */
    allowAdoptedRelationshipTruncation?: true;
    /** Source declared count paired with the adopted-only allowance above. */
    adoptedRelationshipSourceDeclaredCount?: number;
}

/** Serializable subset stored with an analysis request. */
export interface ScraperProviderSelection {
    profile?: ProviderName;
    profilesBatch?: ProviderName;
    followers?: ProviderName;
    following?: ProviderName;
    likers?: InteractionProviderName;
    comments?: InteractionProviderName;
    fallback?: boolean;
}

export interface ProviderUsageDelta {
    request_count?: number;
    result_count?: number;
    raw_result_count?: number;
    unique_result_count?: number;
    estimated_cost_usd?: number;
    rate_limit_limit?: number;
    rate_limit_remaining?: number;
}

export interface ProviderCallContext
    extends ProviderCostRunCallbacks, ProviderRunStartCallbacks, ProviderFreshDatasetCallbacks {
    /** B-lite can project the posts actually returned. Paid profile reads require a complete snapshot. */
    preflightPreview?: true;
    includeRelationshipUserIds?: boolean;
    requestId?: string;
    resumeRunId?: string;
    logicalProvider?: Extract<ProviderName, 'apify' | 'coderx'>;
    actorId?: string;
    credentialSlot?: ApifyCredentialSlot;
    maxChargeUsd?: number;
    requireVerifiedActorInput?: true;
    serverStartErrorsAreAmbiguous?: true;
    startReserved?: boolean;
    invocationWaitLimitSecs?: number;
    invocationDeadlineAtMs?: number;
    /** Internal request fence checked only before a new paid provider run is reserved. */
    startCancellationSignal?: AbortSignal;
    onBeforeRunStart?(input: {
        logicalProvider: Extract<ProviderName, 'apify' | 'coderx'>;
        actorId: string;
        credentialSlot: ApifyCredentialSlot;
        maxChargeUsd: number;
    }): void | Promise<void>;
    onRunStarted?(runId: string): void | Promise<void>;
    /** Ends local renewal for this invocation; durable ownership remains fenced. */
    onInvocationFinished?(): void | Promise<void>;
    /** Internal, adopted-dataset-only allowance; never set for a live run. */
    allowAdoptedRelationshipTruncation?: true;
    /** Source declared count paired with the adopted-only allowance above. */
    adoptedRelationshipSourceDeclaredCount?: number;
    onProfileStart?(username: string): void | Promise<void>;
    onProfileResolved?(profile: InstagramProfile): void | Promise<void>;
    onSelfHostedAuthRunFinished?(receipt: SelfHostedAuthRunReceipt): void | Promise<void>;
    /** Required for authenticated worker calls; never derive a content-only replacement. */
    selfHostedAuthIdentity?: SelfHostedAuthOperationIdentity;
    recordUsage(delta: ProviderUsageDelta): void;
}

export type ProfileAttemptProvider = Extract<ProfileFetchSource, 'selfhosted' | 'apify'>;
export type ProfileAttemptSuccessOutcome = Extract<ProfileFetchOutcome, { status: 'success' }>;
export type ProfileAttemptUnavailableOutcome = Extract<
    ProfileFetchOutcome,
    { status: 'unavailable' }
>;
export type ProfileAttemptFailedOutcome = Extract<ProfileFetchOutcome, { status: 'failed' }>;

/**
 * One terminal result for one requested username in one provider attempt. Profiles are
 * carried only on success; the persistence layer can store telemetry and profile data atomically.
 */
export type ProfileAttemptResult =
    | { outcome: ProfileAttemptSuccessOutcome; profile: InstagramProfile }
    | { outcome: ProfileAttemptUnavailableOutcome }
    | { outcome: ProfileAttemptFailedOutcome };

/**
 * 스크래핑 프로바이더. 각 프로바이더는 지원하는 기능만 구현한다.
 * (예: rapidapi는 getFollowing만, selfhosted는 getProfile/getProfilesBatch만)
 */
export interface ScraperProvider {
    readonly name: ProviderName;
    readonly paid?: boolean;
    /**
     * Lightweight identity/count contract. It deliberately does not parse timeline media, so
     * checkout admission cannot fail because a post or carousel snapshot is incomplete.
     */
    getProfileSummary?(
        username: string,
        context?: ProviderCallContext
    ): Promise<InstagramProfile | null>;
    getProfile?(username: string, context?: ProviderCallContext): Promise<InstagramProfile | null>;
    getFollowers?(
        username: string,
        limit: number,
        context?: ProviderCallContext
    ): Promise<InstagramFollower[]>;
    getFollowing?(
        username: string,
        limit: number,
        context?: ProviderCallContext
    ): Promise<InstagramFollower[]>;
    getProfilesBatch?(
        usernames: string[],
        batchSize?: number,
        context?: ProviderCallContext
    ): Promise<InstagramProfile[]>;
    getProfilesBatchOutcomes?(
        usernames: string[],
        batchSize?: number,
        context?: ProviderCallContext
    ): Promise<ProfileAttemptResult[]>;
}
