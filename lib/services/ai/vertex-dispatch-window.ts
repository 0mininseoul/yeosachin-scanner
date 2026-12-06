import { AsyncLocalStorage } from 'node:async_hooks';

const currentAttempt = new AsyncLocalStorage<VertexDispatchWindow>();
const currentAuthorization = new AsyncLocalStorage<() => Promise<boolean>>();

export function withVertexDispatchAuthorization<T>(
    authorize: () => Promise<boolean>,
    operation: () => Promise<T>,
): Promise<T> {
    return currentAuthorization.run(authorize, operation);
}

export class VertexDispatchAuthorizationError extends Error {
    constructor(readonly reason: 'closed' | 'unavailable' | 'db_contention') {
        super(reason === 'closed'
            ? 'ANALYSIS_V2_DAG_STATE_FENCE_MISMATCH'
            : reason === 'db_contention' ? 'ANALYSIS_V2_AI_CAPACITY_PENDING' : 'ANALYSIS_V2_AI_ATTEMPT_NOT_READY');
        this.name = 'VertexDispatchAuthorizationError';
    }
}

const MAX_FALLBACK_SENDS = 2;

/**
 * Lets the caller send this attempt to another provider after an HTTP failure. Outside an
 * audited attempt there is no window to reopen.
 */
export function reopenVertexDispatchForFallback(): boolean {
    return currentAttempt.getStore()?.reopenForFallback() ?? true;
}

const currentFallbackSend = new AsyncLocalStorage<{ reachedNetwork: boolean }>();

/** Runs one provider fallback and marks `send` once its request is handed to the network. */
export function trackVertexFallbackSend<T>(
    send: { reachedNetwork: boolean },
    operation: () => Promise<T>,
): Promise<T> {
    return currentFallbackSend.run(send, operation);
}

/** Carries one audited attempt across asynchronous SDK authentication to fetch. */
export class VertexDispatchWindow {
    private readonly wallDeadline: number;
    private readonly monotonicDeadline: number;
    private readonly authorize = currentAuthorization.getStore();
    private sent = false;
    private enteredFetch = false;
    private fallbackSends = 0;
    private fallbackOpen = false;
    rejectedBeforeSend = false;
    authorizationError: VertexDispatchAuthorizationError | null = null;

    constructor(milliseconds: number, private readonly prepare?: () => Promise<void>) {
        this.wallDeadline = Date.now() + milliseconds;
        this.monotonicDeadline = performance.now() + milliseconds;
    }

    run<T>(operation: () => Promise<T>): Promise<T> {
        return currentAttempt.run(this, operation);
    }

    get needsAuthorization(): boolean {
        return this.authorize !== undefined;
    }

    get hasEnteredFetch(): boolean {
        return this.enteredFetch;
    }

    get hasSent(): boolean {
        return this.sent;
    }

    private expired(): boolean {
        return Date.now() >= this.wallDeadline || performance.now() >= this.monotonicDeadline;
    }

    /**
     * Opens one more send on this authorized attempt after the provider that received it
     * answered with an HTTP failure. The attempt stays sent, keeps its deadline and allows at
     * most two such sends, so its single audit row still covers every provider it reached.
     */
    reopenForFallback(): boolean {
        if (!this.sent || this.authorizationError || this.expired()) return false;
        // A provider that failed before reaching the network leaves its send unused.
        if (this.fallbackOpen) return true;
        if (this.fallbackSends >= MAX_FALLBACK_SENDS) return false;
        this.fallbackSends += 1;
        this.fallbackOpen = true;
        return true;
    }

    /** Spends an opened fallback send; returns false when none is open. */
    takeFallbackSend(signal?: AbortSignal | null): boolean {
        if (!this.fallbackOpen) return false;
        this.fallbackOpen = false;
        if (signal?.aborted || this.expired()) throw new Error('VERTEX_FALLBACK_WINDOW_CLOSED');
        return true;
    }

    assertCanStart(): void {
        if (this.sent) throw new Error('VERTEX_ATTEMPT_ALREADY_SENT');
        if (this.authorizationError) throw this.authorizationError;
        if (Date.now() >= this.wallDeadline || performance.now() >= this.monotonicDeadline) {
            this.rejectedBeforeSend = true;
            throw new Error('VERTEX_DISPATCH_WINDOW_EXPIRED');
        }
    }

    private assertWireSignal(signal?: AbortSignal | null): void {
        if (signal?.aborted) {
            this.rejectedBeforeSend = true;
            throw new Error('VERTEX_DISPATCH_ABORTED');
        }
    }

    async prepareFetch(signal?: AbortSignal | null): Promise<void> {
        this.assertCanStart();
        this.assertWireSignal(signal);
        if (this.enteredFetch) throw new Error('VERTEX_ATTEMPT_ALREADY_SENT');
        this.enteredFetch = true;
        if (this.authorize) {
            let allowed: boolean;
            try {
                allowed = await this.authorize();
            } catch (error) {
                this.rejectAuthorization(error instanceof VertexDispatchAuthorizationError ? error.reason : 'unavailable');
            }
            this.assertCanStart();
            if (!allowed) this.rejectAuthorization('closed');
            this.assertWireSignal(signal);
            await this.prepare?.();
        }
    }

    markSent(signal?: AbortSignal | null): void {
        this.assertCanStart();
        this.assertWireSignal(signal);
        this.sent = true;
    }

    private rejectAuthorization(reason: VertexDispatchAuthorizationError['reason']): never {
        this.assertCanStart();
        this.rejectedBeforeSend = true;
        this.authorizationError = new VertexDispatchAuthorizationError(reason);
        throw this.authorizationError;
    }
}

// The pinned Node SDK invokes this at its HTTP boundary, after auth and before
// each network attempt. Other fetch users in the worker retain their own transport.
export const vertexDispatchFetch: typeof fetch = async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const attempt = currentAttempt.getStore();
    if (attempt && !attempt.takeFallbackSend(signal)) {
        await attempt.prepareFetch(signal);
        attempt.markSent(signal);
    }
    const fallback = currentFallbackSend.getStore();
    if (fallback) fallback.reachedNetwork = true;
    return globalThis.fetch(input, init);
};
