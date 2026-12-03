import type { BliteViewedScreen } from './blite-status-contract';

export function recordBliteViewedScreen(
    preflightId: string,
    claimToken: string | null,
    screen: BliteViewedScreen,
    showProfileImage: boolean,
    view: { id: string; startedAtMs: number },
): void {
    void fetch('/api/analysis/precheckout-blite', {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            ...(claimToken ? { 'x-preflight-claim-token': claimToken } : {}),
        },
        body: JSON.stringify({ preflightId, screen, showProfileImage, viewId: view.id, startedAtMs: view.startedAtMs }),
        keepalive: true,
    }).catch(() => undefined);
}
