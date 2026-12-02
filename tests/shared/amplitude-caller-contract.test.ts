import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
    return readFileSync(new URL(`../../${relativePath}`, import.meta.url), 'utf8');
}

function optionalSource(relativePath: string): string {
    try {
        return source(relativePath);
    } catch {
        return '';
    }
}

describe('Amplitude caller privacy contract', () => {
    it('uses canonical event constants and snake_case properties only', () => {
        const callers = [
            source('components/landing-page.tsx'),
            source('app/result/[requestId]/page.tsx'),
            source('app/share/[token]/page.tsx'),
            source('components/auth-buttons.tsx'),
        ].join('\n');
        const trackingCalls = callers.match(/trackEvent\([\s\S]*?\);/g)?.join('\n') ?? '';

        expect(callers).not.toMatch(/CLICK_CTA_START|VIEW_RESULT|CLICK_SHARE_KAKAO/);
        expect(trackingCalls).not.toMatch(/femaleCount|instagramId\s*:/);
        expect(callers).toContain('EVENTS.TARGET_SUBMITTED');
        expect(callers).toContain('EVENTS.RESULT_VIEWED');
        expect(callers).toContain('EVENTS.RESULT_SHARED');
        expect(callers).toContain('result_count');
        expect(callers).toContain('share_channel');
    });

    it('never places the raw target in an analyze URL', () => {
        const landing = source('components/landing-page.tsx');
        const analyze = source('app/analyze/page.tsx');

        expect(landing).not.toMatch(/\/analyze\?[^'"`]*target=/);
        expect(analyze).not.toMatch(/[?&]target=/);
        expect(analyze).not.toMatch(/params\.get\(['"]target['"]\)/);
        expect(analyze).toContain("router.replace(`/analyze?${next.toString()}`);");
    });

    it('tracks result sharing only after Kakao or the fallback confirms its handoff', () => {
        const page = source('app/result/[requestId]/page.tsx');
        expect(page).toMatch(/if \(shareToKakaoNow\([\s\S]*?trackEvent\(EVENTS\.RESULT_SHARED/);
        expect(page).toMatch(/const channel = await shareResult\([\s\S]*?if \(!channel\)[\s\S]*?return;[\s\S]*?trackEvent\(EVENTS\.RESULT_SHARED/);
    });

    it('records a tagged landing visit without token or report data', () => {
        const landing = source('components/landing-page.tsx');
        const retired = source('app/share/[token]/page.tsx');
        expect(landing).toContain("attribution.campaign === RESULT_SHARE_CAMPAIGN");
        expect(landing).toContain("if (isResultShare) markSharedAttribution(storage)");
        expect(landing).toContain("trackEvent(EVENTS.LANDING_VIEWED, isResultShare ? attribution");
        expect(retired).not.toContain("trackEvent");
    });

    it('tracks confirmed DM and clipboard actions from the result menu', () => {
        const result = source('app/result/[requestId]/page.tsx');
        const usage = result.match(/<ResultActions[\s\S]*?\/>/)?.[0] ?? '';

        expect(usage).toMatch(
            /onShare=\{\(channel\) => \{[\s\S]*?trackEvent\(EVENTS\.RESULT_SHARED,[\s\S]*?request_id:\s*requestId,[\s\S]*?share_channel:\s*channel/,
        );
    });

    it('deduplicates repeated private result view lifecycle events', () => {
        const page = source('app/result/[requestId]/page.tsx');
        expect(page).toMatch(
            /if \((?:responseAnalyticsEligible && )?!resultViewTrackedRef\.current\)[\s\S]*?resultViewTrackedRef\.current = true;[\s\S]*?trackEvent\(EVENTS\.RESULT_VIEWED/,
        );
    });

    it('binds target handoff to matching owner and preflight, with terminal cleanup', () => {
        const analyze = source('app/analyze/page.tsx');
        const progress = source('app/progress/[requestId]/page.tsx');
        const result = source('app/result/[requestId]/page.tsx');

        expect(analyze).toContain('readPendingAnalysisTargetForPreflight');
        expect(analyze).toContain('readPendingAnalysisTargetForAutostart');
        expect(analyze).toContain('bindPendingAnalysisTarget');
        expect(analyze).toMatch(/ownerId:\s*user\.id/);
        expect(analyze).toMatch(/preflightId:\s*accepted\.preflightId/);
        expect(analyze).not.toContain('readPendingAnalysisTarget(sessionStorage)');
        for (const page of [analyze, progress, result]) {
            expect(page).toContain('clearPendingAnalysisTargetForTerminalState');
        }
    });

    it('uses pending-target cleanup for every real logout caller', () => {
        for (const page of [
            source('app/analyze/page.tsx'),
            source('app/progress/[requestId]/page.tsx'),
            source('app/result/[requestId]/page.tsx'),
        ]) {
            expect(page).toContain('signOutAndClearPendingAnalysisTarget');
            expect(page).not.toContain("fetch('/api/auth/signout'");
        }

        const myPage = source('app/mypage/page.tsx');
        const logoutButton = optionalSource('components/logout-button.tsx');
        const pendingTarget = source('lib/services/pending-analysis-target.ts');

        expect(myPage.startsWith("'use client';")).toBe(false);
        expect(myPage).toContain("import { LogoutButton } from '@/components/logout-button';");
        expect(myPage).toContain('<LogoutButton />');
        expect(myPage).not.toContain('action="/api/auth/signout"');
        expect(logoutButton.startsWith("'use client';")).toBe(true);
        expect(logoutButton).toContain('signOutAndClearPendingAnalysisTarget');
        expect(logoutButton).toContain('availablePendingTargetStorage()');
        expect(logoutButton).toMatch(/if \(signedOut\) router\.push\('\/'\);/);
        expect(logoutButton).toContain(
            'className="text-[13px] font-medium text-fg-dim transition-colors hover:text-fg"',
        );
        expect(logoutButton).toContain('로그아웃');
        expect(pendingTarget).not.toContain("fetch('/api/auth/signout'");
        expect(pendingTarget).toContain("import('@/lib/supabase/client')");
        expect(pendingTarget).toMatch(
            /markAnalyticsIdentityPending\(\);[\s\S]*?await initAmplitude\(null\);[\s\S]*?markAnalyticsIdentityReady\(\);/,
        );
        expect(pendingTarget).not.toContain('.reset(');
    });

    it('clears terminal login state without sending the error to analytics', () => {
        const login = source('app/login/page.tsx');

        expect(login).toContain('clearLoginTerminalState(Boolean(error)');
        expect(login).not.toContain('trackEvent');
    });
});
