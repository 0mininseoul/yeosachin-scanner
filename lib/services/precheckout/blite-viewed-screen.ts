import type { BliteViewedScreen } from './blite-status-contract';

export function recordBliteViewedScreen(
    preflightId: string,
    claimToken: string | null,
    screen: BliteViewedScreen,
): void {
    void fetch('/api/analysis/precheckout-blite', {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            ...(claimToken ? { 'x-preflight-claim-token': claimToken } : {}),
        },
        body: JSON.stringify({ preflightId, screen }),
        keepalive: true,
    }).catch(() => undefined);
}
