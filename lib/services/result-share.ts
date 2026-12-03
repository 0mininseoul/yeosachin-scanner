import { CANONICAL_APP_ORIGIN } from '@/lib/constants/app-url';
import type { AnalyticsShareChannel } from './analytics';

export const RESULT_LANDING_SHARE_MESSAGE =
    '내 남친이 맞팔 중인 여자들 중 누가 가장 위험할까? 위장여사친판독기에서 확인해보세요.';

export const RESULT_SHARE_CAMPAIGN = 'result_share';
export const RESULT_SHARE_CHANNELS = [
    'kakao', 'web_share', 'clipboard', 'instagram_dm', 'legacy_link',
] as const;

type ResultLandingShareChannel = typeof RESULT_SHARE_CHANNELS[number];

export function resultLandingShareUrl(channel: ResultLandingShareChannel): string {
    const url = new URL('/', CANONICAL_APP_ORIGIN);
    url.search = new URLSearchParams({
        utm_source: 'shared',
        utm_medium: 'referral',
        utm_campaign: RESULT_SHARE_CAMPAIGN,
        utm_content: channel,
    }).toString();
    return url.toString();
}

export function resultLandingShareText(channel: ResultLandingShareChannel): string {
    return `${RESULT_LANDING_SHARE_MESSAGE}
${resultLandingShareUrl(channel)}`;
}

interface ShareData {
    text?: string;
    title?: string;
    url: string;
}

interface ShareCapabilities {
    share?: (data: ShareData) => Promise<void>;
    writeText?: (text: string) => Promise<void>;
}

export async function shareResult(
    capabilities: ShareCapabilities,
    data: ShareData,
): Promise<AnalyticsShareChannel | null> {
    if (capabilities.share) {
        try {
            await capabilities.share(data);
            return 'web_share';
        } catch {
            // A confirmed clipboard fallback may still complete the share.
        }
    }

    if (capabilities.writeText) {
        try {
            await capabilities.writeText(data.url);
            return 'clipboard';
        } catch {
            return null;
        }
    }

    return null;
}
