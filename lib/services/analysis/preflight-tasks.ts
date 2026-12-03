import type { CloudTasksClient } from '@google-cloud/tasks';
import { OAuth2Client } from 'google-auth-library';
import {
    getCloudTasksCallerAuthConfig,
    type CloudTasksCallerAuthConfig,
} from '@/lib/services/google/vercel-wif';
import { createCloudTasksClient } from './background-tasks';
import { getAnalysisWorkloadRole } from './workload-role';
import {
    PREFLIGHT_TASK_DISPATCH_DEADLINE_SECONDS,
    assertPreflightRuntimePolicy,
} from './preflight-runtime-policy';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const LOCATION_PATTERN = /^[a-z]+-[a-z]+[0-9]$/;
const QUEUE_PATTERN = /^[a-z](?:[a-z0-9-]{0,98}[a-z0-9])?$/;
const SERVICE_ACCOUNT_PATTERN = /^[a-z0-9-]{1,63}@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

export interface PreflightTasksConfig {
    workloadRole?: 'preflight';
    project: string;
    location: string;
    queue: string;
    targetUrl: string;
    oidcAudience: string;
    serviceAccountEmail: string;
    callerAuth: CloudTasksCallerAuthConfig;
}

export type PreflightDispatchPolicy =
    | Readonly<{ mode: 'queue'; config: PreflightTasksConfig }>
    | Readonly<{ mode: 'local_after' }>
    | Readonly<{ mode: 'unavailable' }>;

interface CloudTasksClientLike {
    queuePath(project: string, location: string, queue: string): string;
    taskPath(project: string, location: string, queue: string, task: string): string;
    createTask(request: Record<string, unknown>): PromiseLike<unknown>;
}

interface CloudTasksLookupClientLike {
    getTask(request: { name: string; responseView: 'BASIC' }): PromiseLike<unknown>;
}

export type PreflightTaskEnqueueFailureDisposition = 'terminal' | 'replayable';

export type PreflightEnqueueFailureCode =
    | 'OIDC_TOKEN_UNAVAILABLE'
    | 'VERCEL_OIDC_EXCHANGE_REJECTED'
    | 'WIF_STS_REJECTED'
    | 'SERVICE_ACCOUNT_IMPERSONATION_REJECTED'
    | 'CLOUD_TASKS_BILLING_DISABLED'
    | 'CLOUD_TASKS_PERMISSION_DENIED'
    | 'CLOUD_TASKS_UNAUTHENTICATED'
    | 'CLOUD_TASKS_DEADLINE'
    | 'CLOUD_TASKS_UNAVAILABLE'
    | 'UNKNOWN';

export interface PreflightEnqueueFailureMetadata {
    readonly errorName: string;
    readonly providerCode: string;
    readonly missingModule: string;
}

export class PreflightTaskEnqueueError extends Error {
    constructor(
        readonly disposition: PreflightTaskEnqueueFailureDisposition,
        readonly failureCode: PreflightEnqueueFailureCode = 'UNKNOWN',
        readonly failureMetadata: PreflightEnqueueFailureMetadata = {
            errorName: 'UnknownError',
            providerCode: 'ABSENT',
            missingModule: 'ABSENT',
        },
    ) {
        super('PREFLIGHT_TASKS_ENQUEUE_ERROR: task creation failed.');
        this.name = 'PreflightTaskEnqueueError';
    }
}

/** Keeps only bounded machine-readable provider metadata; messages are discarded. */
export function preflightEnqueueFailureMetadata(
    error: unknown,
): PreflightEnqueueFailureMetadata {
    const seen = new Set<unknown>();
    let current = error;
    let errorName = 'UnknownError';
    let providerCode = 'ABSENT';
    let missingModule = 'ABSENT';
    for (let depth = 0; depth < 5 && current && !seen.has(current); depth += 1) {
        seen.add(current);
        if (typeof current !== 'object') break;
        const value = current as {
            name?: unknown;
            code?: unknown;
            message?: unknown;
            cause?: unknown;
        };
        if (
            typeof value.name === 'string'
            && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(value.name)
            && (errorName === 'UnknownError' || errorName === 'Error')
        ) {
            errorName = value.name;
        }
        if (providerCode === 'ABSENT') {
            if (typeof value.code === 'number' && Number.isSafeInteger(value.code)) {
                providerCode = String(value.code);
            } else if (
                typeof value.code === 'string'
                && /^[A-Z][A-Z0-9_]{0,39}$/.test(value.code)
            ) {
                providerCode = value.code;
            }
        }
        if (
            missingModule === 'ABSENT'
            && value.code === 'MODULE_NOT_FOUND'
            && typeof value.message === 'string'
        ) {
            const match = /Cannot find module ['"]([^'"]+)['"]/.exec(value.message);
            if (match) {
                const requested = match[1];
                if (requested.startsWith('.') || requested.startsWith('/')) {
                    const basename = requested.split('/').at(-1) ?? '';
                    missingModule = /^[A-Za-z0-9_.-]{1,80}\.(?:js|cjs|mjs|json|node|proto)$/.test(
                        basename,
                    )
                        ? basename
                        : 'REDACTED';
                } else {
                    const parts = requested.split('/');
                    const root = requested.startsWith('@')
                        ? parts.slice(0, 2).join('/')
                        : parts[0];
                    missingModule = /^@?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?$/.test(root)
                        ? root
                        : 'REDACTED';
                }
            }
        }
        current = value.cause;
    }
    return { errorName, providerCode, missingModule };
}

/** Returns a fixed diagnostic enum without retaining or logging provider error text. */
export function preflightEnqueueFailureCode(error: unknown): PreflightEnqueueFailureCode {
    const seen = new Set<unknown>();
    let current = error;
    for (let depth = 0; depth < 5 && current && !seen.has(current); depth += 1) {
        seen.add(current);
        if (typeof current !== 'object') break;
        const value = current as { code?: unknown; reason?: unknown; message?: unknown; cause?: unknown };
        if (value.reason === 'BILLING_DISABLED') return 'CLOUD_TASKS_BILLING_DISABLED';
        const message = typeof value.message === 'string'
            ? value.message.toLowerCase()
            : '';
        if (message.includes('x-vercel-oidc-token') && message.includes('missing')) {
            return 'OIDC_TOKEN_UNAVAILABLE';
        }
        if (message.includes('failed to exchange token')) {
            return 'VERCEL_OIDC_EXCHANGE_REJECTED';
        }
        if (
            message.includes('iamcredentials.googleapis.com')
            || message.includes('generateaccesstoken')
            || message.includes('impersonat')
        ) {
            return 'SERVICE_ACCOUNT_IMPERSONATION_REJECTED';
        }
        if (
            message.includes('sts.googleapis.com')
            || message.includes('invalid_grant')
            || message.includes('subject token')
        ) {
            return 'WIF_STS_REJECTED';
        }
        if (value.code === 7 || value.code === 'PERMISSION_DENIED') {
            return 'CLOUD_TASKS_PERMISSION_DENIED';
        }
        if (value.code === 16 || value.code === 'UNAUTHENTICATED') {
            return 'CLOUD_TASKS_UNAUTHENTICATED';
        }
        if (value.code === 4 || value.code === 'DEADLINE_EXCEEDED') {
            return 'CLOUD_TASKS_DEADLINE';
        }
        if (value.code === 14 || value.code === 'UNAVAILABLE') {
            return 'CLOUD_TASKS_UNAVAILABLE';
        }
        current = value.cause;
    }
    return 'UNKNOWN';
}

interface IdTokenTicketLike {
    getPayload(): {
        email?: string;
        email_verified?: boolean;
    } | undefined;
}

interface IdTokenVerifierLike {
    verifyIdToken(options: { idToken: string; audience: string }): PromiseLike<IdTokenTicketLike>;
}

let sharedTasksClient: CloudTasksClient | undefined;
let sharedTokenVerifier: OAuth2Client | undefined;

function strictBoolean(value: string | undefined, key: string): boolean {
    const normalized = value?.trim().toLowerCase();
    if (!normalized || ['0', 'false', 'off', 'no'].includes(normalized)) return false;
    if (['1', 'true', 'on', 'yes'].includes(normalized)) return true;
    throw new Error(`PREFLIGHT_TASKS_CONFIG_ERROR: ${key} must be boolean.`);
}

function validHttpsUrl(value: string | undefined, key: string): URL {
    let url: URL;
    try {
        url = new URL(value ?? '');
    } catch {
        throw new Error(`PREFLIGHT_TASKS_CONFIG_ERROR: ${key} must be a valid HTTPS URL.`);
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
        throw new Error(`PREFLIGHT_TASKS_CONFIG_ERROR: ${key} must be a valid HTTPS URL.`);
    }
    return url;
}

export function getPreflightTasksConfig(
    env: Record<string, string | undefined> = process.env
): PreflightTasksConfig | null {
    if (!strictBoolean(env.PREFLIGHT_TASKS_ENABLED, 'PREFLIGHT_TASKS_ENABLED')) return null;

    const project = (env.PREFLIGHT_TASKS_PROJECT ?? env.GOOGLE_CLOUD_PROJECT ?? '').trim();
    const location = (env.PREFLIGHT_TASKS_LOCATION ?? '').trim();
    const queue = (env.PREFLIGHT_TASKS_QUEUE ?? '').trim();
    const serviceAccountEmail = (env.PREFLIGHT_TASKS_SERVICE_ACCOUNT_EMAIL ?? '').trim();
    if (!PROJECT_PATTERN.test(project)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid project.');
    }
    if (!LOCATION_PATTERN.test(location)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid location.');
    }
    if (!QUEUE_PATTERN.test(queue)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid queue.');
    }
    if (!SERVICE_ACCOUNT_PATTERN.test(serviceAccountEmail)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid service account.');
    }

    const target = validHttpsUrl(
        env.PREFLIGHT_TASKS_TARGET_URL,
        'PREFLIGHT_TASKS_TARGET_URL'
    );
    const audience = validHttpsUrl(
        env.PREFLIGHT_TASKS_OIDC_AUDIENCE,
        'PREFLIGHT_TASKS_OIDC_AUDIENCE'
    );
    if (target.pathname !== '/api/analysis/preflight/worker' || target.search) {
        throw new Error(
            'PREFLIGHT_TASKS_CONFIG_ERROR: task target must be /api/analysis/preflight/worker.'
        );
    }
    if (audience.pathname !== '/' || audience.search || target.origin !== audience.origin) {
        throw new Error(
            'PREFLIGHT_TASKS_CONFIG_ERROR: OIDC audience must be the task target origin.'
        );
    }

    const callerAuth = getCloudTasksCallerAuthConfig({
        env,
        projectId: project,
        modeKey: 'PREFLIGHT_TASKS_CALLER_AUTH_MODE',
        enqueuerServiceAccountEmailKey:
            'PREFLIGHT_TASKS_ENQUEUER_SERVICE_ACCOUNT_EMAIL',
        errorPrefix: 'PREFLIGHT_TASKS_CONFIG_ERROR',
    });

    const configuredRole = env.ANALYSIS_WORKLOAD_ROLE?.trim();
    if (configuredRole !== undefined) {
        if (getAnalysisWorkloadRole(env) !== 'preflight') {
            throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: workload role must be preflight.');
        }
    }

    return Object.freeze({
        workloadRole: 'preflight' as const,
        project,
        location,
        queue,
        targetUrl: target.toString(),
        oidcAudience: audience.origin,
        serviceAccountEmail,
        callerAuth,
    });
}

export function resolvePreflightDispatchPolicy(
    env: Record<string, string | undefined> = process.env
): PreflightDispatchPolicy {
    assertPreflightRuntimePolicy(env);
    const config = getPreflightTasksConfig(env);
    if (config) return Object.freeze({ mode: 'queue', config });

    if (!strictBoolean(env.PREFLIGHT_LOCAL_AFTER_ENABLED, 'PREFLIGHT_LOCAL_AFTER_ENABLED')) {
        return Object.freeze({ mode: 'unavailable' });
    }
    if (env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production') {
        throw new Error(
            'PREFLIGHT_TASKS_CONFIG_ERROR: local after execution is forbidden in production.'
        );
    }
    return Object.freeze({ mode: 'local_after' });
}

async function getSharedTasksClient(
    config: PreflightTasksConfig
): Promise<CloudTasksClientLike> {
    sharedTasksClient ??= await createCloudTasksClient({
        callerAuth: config.callerAuth,
    });
    return sharedTasksClient;
}

export function preflightTaskId(preflightId: string, generation: number): string {
    if (!UUID_PATTERN.test(preflightId)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid preflight id.');
    }
    if (!Number.isSafeInteger(generation) || generation < 1 || generation > 100) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid dispatch generation.');
    }
    return `preflight-${preflightId.toLowerCase()}-g${generation}`;
}

export function precheckoutBliteTaskId(
    preflightId: string,
    dispatchGeneration?: number,
): string {
    if (!UUID_PATTERN.test(preflightId)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid preflight id.');
    }
    if (dispatchGeneration !== undefined && (
        !Number.isSafeInteger(dispatchGeneration)
        || dispatchGeneration < 1
        || dispatchGeneration > 100
    )) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid B-lite dispatch generation.');
    }
    return `preflight-blite-${preflightId.toLowerCase()}`
        + (dispatchGeneration === undefined ? '' : `-g${dispatchGeneration}`);
}

export function freshAdmissionTaskId(
    preflightId: string,
    generation: number,
    dispatchGeneration: number
): string {
    if (!UUID_PATTERN.test(preflightId)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid preflight id.');
    }
    if (!Number.isSafeInteger(generation) || generation < 1 || generation > 100) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid admission generation.');
    }
    if (
        !Number.isSafeInteger(dispatchGeneration)
        || dispatchGeneration < 1
        || dispatchGeneration > 100
    ) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid admission dispatch generation.');
    }
    return `preflight-admission-${preflightId.toLowerCase()}-g${generation}-d${dispatchGeneration}`;
}

export function betaPreflightPrepareTaskId(
    preflightId: string,
    prepareGeneration: number,
    prepareToken: string
): string {
    if (!UUID_PATTERN.test(preflightId)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid preflight id.');
    }
    if (
        !Number.isSafeInteger(prepareGeneration)
        || prepareGeneration < 1
        || prepareGeneration > 100
    ) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid beta prepare generation.');
    }
    if (!UUID_PATTERN.test(prepareToken)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid beta prepare token.');
    }
    return `preflight-beta-prepare-${preflightId.toLowerCase()}-g${prepareGeneration}`
        + `-t${prepareToken.toLowerCase()}`;
}

function isAlreadyExists(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const value = error as { code?: unknown; message?: unknown };
    return value.code === 6
        || value.code === 'ALREADY_EXISTS'
        || (typeof value.message === 'string' && value.message.includes('ALREADY_EXISTS'));
}

function isNotFound(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const value = error as { code?: unknown; message?: unknown };
    return value.code === 5
        || value.code === 'NOT_FOUND'
        || (typeof value.message === 'string' && value.message.includes('NOT_FOUND'));
}

const TERMINAL_CREATE_ERROR_CODES = new Set<unknown>([
    3,
    5,
    7,
    9,
    11,
    12,
    16,
    'INVALID_ARGUMENT',
    'NOT_FOUND',
    'PERMISSION_DENIED',
    'FAILED_PRECONDITION',
    'OUT_OF_RANGE',
    'UNIMPLEMENTED',
    'UNAUTHENTICATED',
]);

function isTerminalCreateFailure(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    return TERMINAL_CREATE_ERROR_CODES.has((error as { code?: unknown }).code);
}

function taskRequest(
    payload: Record<string, unknown>,
    taskName: string,
    parent: string,
    config: PreflightTasksConfig
): Record<string, unknown> {
    return {
        parent,
        task: {
            name: taskName,
            dispatchDeadline: { seconds: PREFLIGHT_TASK_DISPATCH_DEADLINE_SECONDS },
            httpRequest: {
                httpMethod: 'POST',
                url: config.targetUrl,
                headers: { 'Content-Type': 'application/json' },
                body: Buffer.from(JSON.stringify({
                    ...payload,
                    workloadRole: config.workloadRole ?? 'preflight',
                })).toString('base64'),
                oidcToken: {
                    serviceAccountEmail: config.serviceAccountEmail,
                    audience: config.oidcAudience,
                },
            },
        },
    };
}

export async function enqueuePreflightTask(
    preflightId: string,
    generation: number,
    options: {
        config?: PreflightTasksConfig;
        client?: CloudTasksClientLike;
        reservationToken?: string;
    } = {}
): Promise<'enqueued' | 'exists'> {
    const config = options.config ?? getPreflightTasksConfig();
    if (!config) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: queue is not configured.');
    }

    const client = options.client ?? await getSharedTasksClient(config);
    if (options.reservationToken !== undefined && !UUID_PATTERN.test(options.reservationToken)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid reservation token.');
    }
    const taskId = preflightTaskId(preflightId, generation);
    const parent = client.queuePath(config.project, config.location, config.queue);
    const name = client.taskPath(config.project, config.location, config.queue, taskId);

    const request = taskRequest({
        preflightId,
        ...(options.reservationToken === undefined
            ? {}
            : {
                generation,
                reservationToken: options.reservationToken.toLowerCase(),
            }),
    }, name, parent, config);
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            await client.createTask(request);
            return 'enqueued';
        } catch (error) {
            if (isAlreadyExists(error)) return 'exists';
            const failureCode = preflightEnqueueFailureCode(error);
            if (failureCode === 'CLOUD_TASKS_BILLING_DISABLED') {
                // Billing restoration can replay the same reservation through maintenance.
                // A second create call in this request cannot restore project billing.
                throw new PreflightTaskEnqueueError(
                    'replayable',
                    failureCode,
                    preflightEnqueueFailureMetadata(error),
                );
            }
            if (attempt === 0 && isTerminalCreateFailure(error)) {
                throw new PreflightTaskEnqueueError(
                    'terminal',
                    failureCode,
                    preflightEnqueueFailureMetadata(error),
                );
            }
            if (attempt === 1) {
                // Do not terminalize retryable or outcome-ambiguous failures.
                throw new PreflightTaskEnqueueError(
                    'replayable',
                    failureCode,
                    preflightEnqueueFailureMetadata(error),
                );
            }
        }
    }
    throw new PreflightTaskEnqueueError('replayable');
}

/**
 * Looks up the exact ordinary preflight task name.  Recovery callers must use this before
 * changing a reserved row after an ambiguous create response; a missing task is not proof that
 * a create did not commit, so callers retain the reservation and retry in maintenance.
 */
export async function lookupPreflightTask(
    preflightId: string,
    generation: number,
    options: {
        config?: PreflightTasksConfig;
        client?: CloudTasksLookupClientLike & Pick<CloudTasksClientLike, 'taskPath'>;
    } = {},
): Promise<'exists' | 'not_found'> {
    const config = options.config ?? getPreflightTasksConfig();
    if (!config) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: queue is not configured.');
    }
    const client = (options.client ?? await getSharedTasksClient(config)) as
        CloudTasksLookupClientLike & Pick<CloudTasksClientLike, 'taskPath'>;
    const name = client.taskPath(
        config.project,
        config.location,
        config.queue,
        preflightTaskId(preflightId, generation),
    );
    try {
        await client.getTask({ name, responseView: 'BASIC' });
        return 'exists';
    } catch (error) {
        if (isNotFound(error)) return 'not_found';
        throw new Error('PREFLIGHT_TASKS_LOOKUP_ERROR: task lookup failed.');
    }
}

export async function enqueuePrecheckoutBliteTask(
    preflightId: string,
    options: {
        config?: PreflightTasksConfig;
        client?: CloudTasksClientLike;
        dispatchGeneration?: number;
        dispatchToken?: string;
    } = {}
): Promise<'enqueued' | 'exists'> {
    const config = options.config ?? getPreflightTasksConfig();
    if (!config) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: queue is not configured.');
    }
    const client = options.client ?? await getSharedTasksClient(config);
    const hasDispatchGeneration = options.dispatchGeneration !== undefined;
    const hasDispatchToken = options.dispatchToken !== undefined;
    if (hasDispatchGeneration !== hasDispatchToken) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: B-lite dispatch fence is incomplete.');
    }
    if (hasDispatchToken && !UUID_PATTERN.test(options.dispatchToken!)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid B-lite dispatch token.');
    }
    const taskId = precheckoutBliteTaskId(preflightId, options.dispatchGeneration);
    const parent = client.queuePath(config.project, config.location, config.queue);
    const name = client.taskPath(config.project, config.location, config.queue, taskId);
    const request = taskRequest({
        kind: 'precheckout_blite',
        preflightId: preflightId.toLowerCase(),
        ...(options.dispatchGeneration !== undefined
            ? { dispatchGeneration: options.dispatchGeneration }
            : {}),
        ...(options.dispatchToken !== undefined
            ? { dispatchToken: options.dispatchToken.toLowerCase() }
            : {}),
    }, name, parent, config);
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            await client.createTask(request);
            return 'enqueued';
        } catch (error) {
            if (isAlreadyExists(error)) return 'exists';
            if (attempt === 0 && isTerminalCreateFailure(error)) {
                throw new PreflightTaskEnqueueError('terminal');
            }
            if (attempt === 1) throw new PreflightTaskEnqueueError('replayable');
        }
    }
    throw new PreflightTaskEnqueueError('replayable');
}

/** Looks up the exact generation-qualified B-lite task for bounded dispatch recovery. */
export async function lookupPrecheckoutBliteTask(
    preflightId: string,
    options: {
        config?: PreflightTasksConfig;
        client?: CloudTasksLookupClientLike & Pick<CloudTasksClientLike, 'taskPath'>;
        dispatchGeneration?: number;
    } = {},
): Promise<'exists' | 'not_found'> {
    const config = options.config ?? getPreflightTasksConfig();
    if (!config) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: queue is not configured.');
    }
    const client = (options.client ?? await getSharedTasksClient(config)) as unknown as
        CloudTasksLookupClientLike & Pick<CloudTasksClientLike, 'taskPath'>;
    const name = client.taskPath(
        config.project,
        config.location,
        config.queue,
        precheckoutBliteTaskId(preflightId, options.dispatchGeneration),
    );
    try {
        await client.getTask({ name, responseView: 'BASIC' });
        return 'exists';
    } catch (error) {
        if (isNotFound(error)) return 'not_found';
        throw new Error('PREFLIGHT_TASKS_LOOKUP_ERROR: B-lite task lookup failed.');
    }
}

/**
 * This task intentionally precedes ordinary dispatch. Its worker performs the
 * exact-six refresh and atomic beta hold before it may reserve normal work.
 */
export async function enqueueBetaPreflightPrepareTask(
    preflightId: string,
    userId: string,
    prepareGeneration: number,
    prepareToken: string,
    options: {
        config?: PreflightTasksConfig;
        client?: CloudTasksClientLike;
    } = {}
): Promise<'enqueued' | 'exists'> {
    if (!UUID_PATTERN.test(userId)) {
        throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: invalid beta owner id.');
    }
    const config = options.config ?? getPreflightTasksConfig();
    if (!config) throw new Error('PREFLIGHT_TASKS_CONFIG_ERROR: queue is not configured.');
    const client = options.client ?? await getSharedTasksClient(config);
    const taskId = betaPreflightPrepareTaskId(
        preflightId, prepareGeneration, prepareToken
    );
    const parent = client.queuePath(config.project, config.location, config.queue);
    const name = client.taskPath(config.project, config.location, config.queue, taskId);
    const request = taskRequest({
        kind: 'beta_prepare',
        preflightId: preflightId.toLowerCase(),
        userId: userId.toLowerCase(),
        prepareGeneration,
        prepareToken: prepareToken.toLowerCase(),
    }, name, parent, config);
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            await client.createTask(request);
            return 'enqueued';
        } catch (error) {
            if (isAlreadyExists(error)) return 'exists';
            if (attempt === 0 && isTerminalCreateFailure(error)) {
                throw new PreflightTaskEnqueueError('terminal');
            }
            if (attempt === 1) {
                throw new PreflightTaskEnqueueError('replayable');
            }
        }
    }
    throw new PreflightTaskEnqueueError('replayable');
}

export async function verifyPreflightTaskAuthorization(
    authorization: string | null,
    options: {
        config?: PreflightTasksConfig | null;
        verifier?: IdTokenVerifierLike;
    } = {}
): Promise<boolean> {
    const config = options.config === undefined ? getPreflightTasksConfig() : options.config;
    if (!config || !authorization?.startsWith('Bearer ')) return false;
    const idToken = authorization.slice('Bearer '.length).trim();
    if (!idToken) return false;

    const verifier = options.verifier ?? (sharedTokenVerifier ??= new OAuth2Client());
    try {
        const ticket = await verifier.verifyIdToken({
            idToken,
            audience: config.oidcAudience,
        });
        const payload = ticket.getPayload();
        return payload?.email_verified === true
            && payload.email?.toLowerCase() === config.serviceAccountEmail.toLowerCase();
    } catch {
        return false;
    }
}
