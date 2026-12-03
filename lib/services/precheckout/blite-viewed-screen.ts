import type { BliteViewedScreen } from './blite-status-contract';

export function recordBliteViewedScreen(
    preflightId: string,
    claimToken: string | null,
    screen: BliteViewedScreen,
    showProfileImage: boolean,
    viewId: string,
): void {
    void fetch('/api/analysis/precheckout-blite', {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            ...(claimToken ? { 'x-preflight-claim-token': claimToken } : {}),
        },
        body: JSON.stringify({ preflightId, screen, showProfileImage, viewId }),
        keepalive: true,
    }).catch(() => undefined);
}
