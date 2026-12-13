// A browser fetch that dropped mid-flight (Safari "Load failed", Chrome "Failed to fetch",
// Firefox "NetworkError ...") reaches the root error boundary when an App Router navigation
// stream breaks, for example on rapid back/forward. Next.js falls back to a full page load
// when the request itself fails; this does the same for a stream that failed later.

const NETWORK_FAILURE_MESSAGES = new Set([
    'Load failed',
    'Failed to fetch',
    'NetworkError when attempting to fetch resource.',
]);

const RELOAD_WINDOW_MS = 30_000;
const RELOAD_KEY_PREFIX = 'global-error-network-reload:';

/** A client-side fetch failure with no server digest: the network, not our code. */
export function isTransientNetworkError(error: unknown): boolean {
    return error instanceof Error
        && error.name === 'TypeError'
        && !('digest' in error && (error as { digest?: unknown }).digest)
        && NETWORK_FAILURE_MESSAGES.has(error.message);
}

/**
 * Allows one automatic reload of a path every 30 seconds, so a network that stays down
 * shows the retry screen instead of reloading forever. No usable storage means no guard,
 * so no automatic reload.
 */
export function claimNetworkReload(
    storage: Pick<Storage, 'getItem' | 'setItem'> | undefined,
    path: string,
    now: number,
): boolean {
    if (!storage) return false;
    const key = `${RELOAD_KEY_PREFIX}${path}`;
    try {
        const last = Number(storage.getItem(key));
        if (Number.isFinite(last) && last > 0 && now - last < RELOAD_WINDOW_MS) return false;
        storage.setItem(key, String(now));
        return true;
    } catch {
        return false;
    }
}

export function reloadCurrentPage(): void {
    window.location.reload();
}
