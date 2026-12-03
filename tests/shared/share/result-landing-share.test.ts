import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as readShare } from '@/app/api/share/[token]/route';
import { GET as readImage } from '@/app/api/share/[token]/image/route';
import { GET as readPreview } from '@/app/api/share/[token]/opengraph-image/route';
import { DELETE as revokeShare, POST as createShare } from '@/app/api/share/enable/route';
import { POST as observeShare } from '@/app/api/share/observe/route';
import RetiredResultSharePage from '@/app/share/[token]/page';
import { readAttribution } from '@/lib/services/analytics-funnel';
import { shareToKakaoNow } from '@/lib/services/kakao-share';
import {
    RESULT_LANDING_SHARE_MESSAGE,
    RESULT_SHARE_CHANNELS,
    resultLandingShareText,
    resultLandingShareUrl,
} from '@/lib/services/result-share';

const { redirect } = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect }));

describe('public landing shares from a private report', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each(RESULT_SHARE_CHANNELS)('only sends the public homepage and stable attribution for %s', channel => {
        const url = new URL(resultLandingShareUrl(channel));
        expect(url.origin).toBe('https://yeosachin.com');
        expect(url.pathname).toBe('/');
        expect([...url.searchParams.keys()]).toEqual([
            'utm_source', 'utm_medium', 'utm_campaign', 'utm_content',
        ]);
        expect(readAttribution(url.search)).toEqual({
            source: 'shared', medium: 'referral', campaign: 'result_share', content: channel,
        });
        expect(resultLandingShareText(channel)).toBe(
            '내 남친이 맞팔 중인 여자들 중 누가 가장 위험할까? 위장여사친판독기에서 확인해보세요.\n' + url,
        );
    });

    it('shares plain Kakao text and a landing button without a title or report preview', () => {
        const sendDefault = vi.fn();
        vi.stubGlobal('window', { Kakao: { isInitialized: () => true, Share: { sendDefault } } });
        const url = resultLandingShareUrl('kakao');
        expect(shareToKakaoNow(RESULT_LANDING_SHARE_MESSAGE, url)).toBe(true);
        expect(sendDefault).toHaveBeenCalledExactlyOnceWith({
            objectType: 'text',
            text: RESULT_LANDING_SHARE_MESSAGE,
            link: { mobileWebUrl: url, webUrl: url },
            buttonTitle: '서비스 보기',
        });
    });

    it('redirects old links to the homepage without reading the token', () => {
        RetiredResultSharePage();
        expect(redirect).toHaveBeenCalledExactlyOnceWith(resultLandingShareUrl('legacy_link'));
    });

    it.each([
        ['share read', readShare],
        ['image', readImage],
        ['preview', readPreview],
        ['token mint', createShare],
        ['token revoke', revokeShare],
        ['share observation', observeShare],
    ] as const)('retires the %s route without returning result data', async (_, handler) => {
        const original = Reflect.apply(handler, undefined, [
            new Request('https://yeosachin.com/api/share/' + 'a'.repeat(64)),
            { params: Promise.resolve({ token: 'a'.repeat(64) }) },
        ]);
        const response: Response = await original;
        expect(response.status).toBe(410);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(response.headers.get('x-robots-tag')).toContain('noindex');
        expect(await response.json()).toEqual({ error: 'RESULT_SHARING_DISABLED' });
    });
});
