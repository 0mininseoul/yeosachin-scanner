import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import {
    InvalidPreflightExclusionError,
    PreflightImmutableError,
    launchStatusSnapshot,
    planCatalogSnapshot,
    preflightPolicyVersions,
    pricingSnapshot,
    storedPreflightFromRow,
    type CreatedPreflight,
    type StoredPreflight,
} from './preflight';
import {
    hashAnonymousPreflightClaim,
    readAnonymousPreflightClaim,
} from './anonymous-preflight-claim';
import type { PreflightRateLimitSource } from './preflight-failure-ledger';
import { FREE_PREFLIGHT_DAILY_LIMIT_CODE, FreePreflightDailyLimitError } from '@/lib/domain/analysis/free-preflight-limit';
import { PLAN_PRICING_VERSION } from '@/lib/domain/analysis/plan-catalog';
import {
    captureAndBindLandingLeadJourney,
    deriveAnonymousPrincipalHash,
    landingLeadCaptureSecret,
    type LandingLeadJourneyRpcClient,
} from '@/lib/services/landing/landing-lead-journey';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

export const ANONYMOUS_PREFLIGHT_DATABASE_NAMES = Object.freeze({
    createRpc: 'create_daily_budgeted_anonymous_analysis_v2_preflight',
    legacyCreateRpc: 'create_budgeted_anonymous_analysis_v2_preflight',
    readRpc: 'read_anonymous_analysis_v2_preflight_public',
    claimRpc: 'claim_anonymous_analysis_v2_preflight',
    claimWithLandingRpc: 'claim_anonymous_analysis_v2_preflight_with_landing',
    exclusionRpc: 'set_analysis_v2_preflight_exclusion_with_landing',
    // New anonymous producers stamp the same trusted preflight dispatch
    // contract as authenticated producers. The historical RPCs remain
    // marker-free for roleless mixed-version drain only.
    reserveDispatchRpc: 'reserve_anonymous_analysis_v2_preflight_dispatch_v2',
    markDispatchedRpc: 'mark_anonymous_analysis_v2_preflight_dispatched_v2',
});

interface RpcError {
    code?: string;
    message?: string;
}

interface RpcResult {
    data: unknown;
    error: RpcError | null;
}

export interface AnonymousPreflightClient {
    rpc(name: string, params: Record<string, unknown>): PromiseLike<RpcResult>;
}

interface ServiceOptions {
    client?: AnonymousPreflightClient;
    landingClient?: LandingLeadJourneyRpcClient;
    env?: Record<string, string | undefined>;
}

export class AnonymousPreflightClaimInvalidError extends Error {
    constructor() {
        super('ANONYMOUS_PREFLIGHT_CLAIM_INVALID');
        this.name = 'AnonymousPreflightClaimInvalidError';
    }
}

export class AnonymousPreflightPersistenceError extends Error {
    constructor(
        readonly operation: string,
        readonly rpcCode: string | null,
    ) {
        super(`ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:${operation}`);
        this.name = 'AnonymousPreflightPersistenceError';
    }
}

export class AnonymousPreflightIdempotencyConflictError extends Error {
    constructor() {
        super('ANONYMOUS_PREFLIGHT_IDEMPOTENCY_CONFLICT');
        this.name = 'AnonymousPreflightIdempotencyConflictError';
    }
}

export class AnonymousPreflightRateLimitedError extends Error {
    constructor(readonly reason: Extract<PreflightRateLimitSource, `anonymous_${string}`>) {
        super('ANONYMOUS_PREFLIGHT_RATE_LIMITED');
        this.name = 'AnonymousPreflightRateLimitedError';
    }
}

export class AnonymousPreflightLandingCaptureError extends Error {
    constructor(
        readonly preflightId: string,
        cause: unknown,
    ) {
        super(cause instanceof Error ? cause.message : 'ANONYMOUS_PREFLIGHT_LANDING_CAPTURE_FAILED');
        this.name = 'AnonymousPreflightLandingCaptureError';
    }
}

function rpcRow(data: unknown, label: string): Record<string, unknown> | null {
    if (Array.isArray(data)) {
        if (data.length === 0) return null;
        if (data.length !== 1 || !data[0] || typeof data[0] !== 'object') {
            throw new Error(`ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:${label}`);
        }
        return data[0] as Record<string, unknown>;
    }
    if (data && typeof data === 'object') return data as Record<string, unknown>;
    if (data === null) return null;
    throw new Error(`ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:${label}`);
}

function rpcError(error: RpcError, operation: string): never {
    switch (error.message) {
        case FREE_PREFLIGHT_DAILY_LIMIT_CODE:
            throw new FreePreflightDailyLimitError();
        case 'ANONYMOUS_PREFLIGHT_BUDGET_DAILY_CAP':
            throw new AnonymousPreflightRateLimitedError('anonymous_daily_cap');
        case 'ANONYMOUS_PREFLIGHT_BUDGET_ACTOR_TARGETS':
            throw new AnonymousPreflightRateLimitedError('anonymous_actor_targets');
        case 'ANONYMOUS_PREFLIGHT_BUDGET_REPEAT_CAP':
            throw new AnonymousPreflightRateLimitedError('anonymous_repeat_cap');
    }
    if (error.message === 'ANONYMOUS_PREFLIGHT_IDEMPOTENCY_CONFLICT') {
        throw new AnonymousPreflightIdempotencyConflictError();
    }
    if (
        error.message === 'ANONYMOUS_PREFLIGHT_CLAIM_INVALID'
        || error.message === 'ANONYMOUS_PREFLIGHT_NOT_FOUND'
    ) {
        throw new AnonymousPreflightClaimInvalidError();
    }
    if (error.message === 'ANALYSIS_V2_INVALID_EXCLUSION') {
        throw new InvalidPreflightExclusionError();
    }
    if (error.message === 'ANALYSIS_V2_PREFLIGHT_EXPIRED') {
        throw new PreflightImmutableError(error.message);
    }
    if (
        error.message === 'PREFLIGHT_IMMUTABLE'
        || error.message === 'ANALYSIS_V2_PREFLIGHT_CONSUMED'
        || error.message === 'ANALYSIS_V2_PREFLIGHT_NOT_READY'
    ) {
        throw new PreflightImmutableError(error.message);
    }
    const rpcCode = typeof error.code === 'string'
        && /^[A-Za-z0-9_]{1,32}$/.test(error.code)
        ? error.code
        : null;
    throw new AnonymousPreflightPersistenceError(operation, rpcCode);
}

function requireClaim(
    token: string,
    env: Record<string, string | undefined>,
): { tokenHash: string; expiresAt: string } {
    const parsed = readAnonymousPreflightClaim(token, { env });
    if (!parsed) throw new AnonymousPreflightClaimInvalidError();
    return {
        tokenHash: hashAnonymousPreflightClaim(token),
        expiresAt: parsed.expiresAt,
    };
}

function requireUuid(value: string, field: string): string {
    if (!UUID_PATTERN.test(value)) throw new Error(`ANONYMOUS_PREFLIGHT_INVALID_${field}`);
    return value.toLowerCase();
}

function requireHash(value: string, field: string): string {
    if (!HASH_PATTERN.test(value)) throw new Error(`ANONYMOUS_PREFLIGHT_INVALID_${field}`);
    return value;
}

function requireIdempotency(value: string): string {
    if (!IDEMPOTENCY_PATTERN.test(value)) {
        throw new Error('ANONYMOUS_PREFLIGHT_INVALID_IDEMPOTENCY');
    }
    return value;
}

function requireCreatedStatus(value: unknown): CreatedPreflight['status'] {
    if (
        value !== 'pending'
        && value !== 'processing'
        && value !== 'ready'
        && value !== 'blocked'
        && value !== 'expired'
        && value !== 'consumed'
    ) throw new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:status');
    return value;
}

export interface CreateAnonymousPreflightInput {
    targetInstagramId: string;
    targetInputHash: string;
    idempotencyKey: string;
    claimToken: string;
    /** Opaque landing capture token, kept in memory and never persisted raw. */
    landingCaptureToken?: string;
    /** Compatibility alias for callers already naming the value captureToken. */
    captureToken?: string;
    /** Used only to derive a server-side principal HMAC. */
    anonymousDeviceId: string;
    ipHash: string;
    deviceHash: string;
    dailyLimit: number;
    /** Bounded first-touch acquisition label stored on the landing journey. */
    attributionLabel?: string | null;
    /** Referrer origin (scheme and host) stored next to that label. */
    attributionOrigin?: string | null;
    env?: Record<string, string | undefined>;
}

export interface CreatedAnonymousPreflight extends CreatedPreflight {
    claimToken: string;
    claimExpiresAt: string;
}

export interface AnonymousPreflightClaimResult {
    claimed: boolean;
    /**
     * When the authenticated user already owns a ready preflight for the same
     * target, the database keeps that owner row authoritative and returns its
     * id so OAuth can resume checkout against it.
     */
    ownerPreflightId: string | null;
}

export async function createAnonymousAnalysisV2Preflight(
    input: CreateAnonymousPreflightInput,
    options: ServiceOptions = {},
): Promise<CreatedAnonymousPreflight> {
    const env = input.env ?? options.env ?? process.env;
    const claim = requireClaim(input.claimToken, env);
    const targetInputHash = requireHash(input.targetInputHash, 'TARGET_HASH');
    const idempotencyKey = requireIdempotency(input.idempotencyKey);
    const client = options.client ?? supabaseAdmin;
    const params = {
        p_target_instagram_id: input.targetInstagramId,
        p_target_input_hash: targetInputHash,
        p_idempotency_key: idempotencyKey,
        p_ip_hash: requireHash(input.ipHash, 'IP_HASH'),
        p_device_hash: requireHash(input.deviceHash, 'DEVICE_HASH'),
        p_daily_limit: input.dailyLimit,
        p_anonymous_principal_hash: deriveAnonymousPrincipalHash(input.anonymousDeviceId, landingLeadCaptureSecret(env)),
        p_claim_token_hash: claim.tokenHash,
        p_claim_expires_at: claim.expiresAt,
        p_launch_status_snapshot: launchStatusSnapshot(),
        p_plan_catalog_snapshot: planCatalogSnapshot(),
        p_pricing_version: PLAN_PRICING_VERSION,
        p_pricing_snapshot: pricingSnapshot(),
        p_policy_versions_snapshot: preflightPolicyVersions('production'),
    };
    let { data, error } = await client.rpc(ANONYMOUS_PREFLIGHT_DATABASE_NAMES.createRpc, params);
    // Deploy the web route before the migration. PostgREST returns PGRST202
    // before executing any RPC, so this compatibility call cannot double-charge.
    if (error?.code === 'PGRST202') {
        ({ data, error } = await client.rpc(ANONYMOUS_PREFLIGHT_DATABASE_NAMES.legacyCreateRpc, params));
    }
    if (error) rpcError(error, 'create');
    const row = rpcRow(data, 'create');
    if (!row) throw new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:create');
    const createdPreflightId = requireUuid(String(row.preflight_id), 'ID');
    if (options.landingClient) {
        // The preflight is only acknowledged after the exact target capture is
        // positively persisted and bound. A caller can retry the same
        // idempotency key when this repair path fails.
        try {
            await captureAndBindLandingLeadJourney(
                options.landingClient,
                {
                    preflightId: createdPreflightId,
                    targetInstagramId: input.targetInstagramId,
                    landingCaptureToken: input.landingCaptureToken ?? input.captureToken,
                    anonymousDeviceId: input.anonymousDeviceId,
                    attributionLabel: input.attributionLabel,
                    attributionOrigin: input.attributionOrigin,
                    env,
                },
            );
        } catch (error) {
            // Preserve the exact durable preflight identity for the failure
            // ledger. The caller cannot otherwise assign it because this
            // function must reject until capture/bind succeeds.
            throw new AnonymousPreflightLandingCaptureError(createdPreflightId, error);
        }
    }
    return {
        preflightId: createdPreflightId,
        expiresAt: String(row.expires_at),
        created: row.created === true,
        status: requireCreatedStatus(row.preflight_status),
        claimToken: input.claimToken,
        claimExpiresAt: claim.expiresAt,
    };
}

export async function readAnonymousAnalysisV2Preflight(
    preflightId: string,
    claimToken: string,
    options: ServiceOptions = {},
): Promise<StoredPreflight | null> {
    const id = requireUuid(preflightId, 'ID');
    const env = options.env ?? process.env;
    const claim = requireClaim(claimToken, env);
    const client = options.client ?? supabaseAdmin;
    const { data, error } = await client.rpc(ANONYMOUS_PREFLIGHT_DATABASE_NAMES.readRpc, {
        p_preflight_id: id,
        p_claim_token_hash: claim.tokenHash,
    });
    if (error) rpcError(error, 'read');
    const row = rpcRow(data, 'read');
    // The anonymous RPC deliberately omits the raw provider image URL. Keep the
    // shared row parser strict without widening the public projection.
    return row
        ? storedPreflightFromRow({ ...row, target_profile_image_url: null })
        : null;
}

export async function claimAnonymousAnalysisV2Preflight(
    preflightId: string,
    claimToken: string,
    userId: string,
    options: ServiceOptions = {},
): Promise<AnonymousPreflightClaimResult> {
    const id = requireUuid(preflightId, 'ID');
    const ownerId = requireUuid(userId, 'USER');
    const env = options.env ?? process.env;
    const claim = requireClaim(claimToken, env);
    const client = options.client ?? supabaseAdmin;
    const { data, error } = await client.rpc(
        options.landingClient
            ? ANONYMOUS_PREFLIGHT_DATABASE_NAMES.claimWithLandingRpc
            : ANONYMOUS_PREFLIGHT_DATABASE_NAMES.claimRpc,
        {
            p_preflight_id: id,
            p_claim_token_hash: claim.tokenHash,
            p_user_id: ownerId,
        },
    );
    if (error) rpcError(error, 'claim');
    const row = rpcRow(data, 'claim');
    if (!row || typeof row.claimed !== 'boolean') {
        throw new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:claim');
    }
    const ownerPreflightId = row.owner_preflight_id === null
        || row.owner_preflight_id === undefined
        ? null
        : requireUuid(String(row.owner_preflight_id), 'OWNER_PREFLIGHT_ID');
    return { claimed: row.claimed, ownerPreflightId };
}

export async function setAnonymousAnalysisV2PreflightExclusion(input: {
    preflightId: string;
    claimToken: string;
    decision: 'exclude' | 'skip';
    excludedInstagramId: string | null;
}, options: ServiceOptions = {}): Promise<boolean> {
    const id = requireUuid(input.preflightId, 'ID');
    const env = options.env ?? process.env;
    const claim = requireClaim(input.claimToken, env);
    const client = options.client ?? supabaseAdmin;
    const { data, error } = await client.rpc(ANONYMOUS_PREFLIGHT_DATABASE_NAMES.exclusionRpc, {
        p_preflight_id: id,
        p_user_id: null,
        p_claim_token_hash: claim.tokenHash,
        p_decision: input.decision,
        p_excluded_instagram_id: input.excludedInstagramId,
    });
    if (error) rpcError(error, 'exclusion');
    if (typeof data !== 'boolean') {
        throw new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:exclusion');
    }
    return data;
}

export interface AnonymousDispatchReservation {
    shouldEnqueue: boolean;
    generation: number;
    reservationToken: string | null;
    status: CreatedPreflight['status'] | 'missing';
}

export async function reserveAnonymousAnalysisV2PreflightDispatch(
    preflightId: string,
    claimToken: string,
    options: ServiceOptions = {},
): Promise<AnonymousDispatchReservation> {
    const id = requireUuid(preflightId, 'ID');
    const env = options.env ?? process.env;
    const claim = requireClaim(claimToken, env);
    const client = options.client ?? supabaseAdmin;
    const dispatchToken = randomUUID();
    const { data, error } = await client.rpc(
        ANONYMOUS_PREFLIGHT_DATABASE_NAMES.reserveDispatchRpc,
        {
            p_preflight_id: id,
            p_claim_token_hash: claim.tokenHash,
            p_dispatch_token: dispatchToken,
            p_workload_role: 'preflight',
            p_contract_version: 2,
        },
    );
    if (error) rpcError(error, 'dispatch reserve');
    const row = rpcRow(data, 'dispatch reserve');
    if (
        !row
        || typeof row.should_enqueue !== 'boolean'
        || !Number.isSafeInteger(row.dispatch_generation)
        || typeof row.preflight_status !== 'string'
    ) throw new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:dispatch reserve');
    const reservationToken = row.reservation_token === null
        ? null
        : requireUuid(String(row.reservation_token), 'DISPATCH_TOKEN');
    return {
        shouldEnqueue: row.should_enqueue,
        generation: row.dispatch_generation as number,
        reservationToken,
        status: row.preflight_status as AnonymousDispatchReservation['status'],
    };
}

export async function markAnonymousAnalysisV2PreflightDispatched(input: {
    preflightId: string;
    claimToken: string;
    generation: number;
    reservationToken: string;
}, options: ServiceOptions = {}): Promise<boolean> {
    const id = requireUuid(input.preflightId, 'ID');
    const reservationToken = requireUuid(input.reservationToken, 'DISPATCH_TOKEN');
    const env = options.env ?? process.env;
    const claim = requireClaim(input.claimToken, env);
    const client = options.client ?? supabaseAdmin;
    const { data, error } = await client.rpc(
        ANONYMOUS_PREFLIGHT_DATABASE_NAMES.markDispatchedRpc,
        {
            p_preflight_id: id,
            p_claim_token_hash: claim.tokenHash,
            p_dispatch_generation: input.generation,
            p_dispatch_token: reservationToken,
            p_workload_role: 'preflight',
            p_contract_version: 2,
        },
    );
    if (error) rpcError(error, 'dispatch mark');
    if (typeof data !== 'boolean') {
        throw new Error('ANONYMOUS_PREFLIGHT_PERSISTENCE_ERROR:dispatch mark');
    }
    return data;
}

export function preflightStatusFromAnonymousRow(
    row: Record<string, unknown>,
): StoredPreflight {
    return storedPreflightFromRow(row);
}
