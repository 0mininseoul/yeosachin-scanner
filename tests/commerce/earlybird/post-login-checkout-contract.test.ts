import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../../../app/analyze/page.tsx', import.meta.url), 'utf8');

describe('analyze OAuth checkout continuation contract', () => {
    it('requests a server intent from the payment action, rather than submitting an order on page load', () => {
        expect(source).toContain("fetch('/api/earlybird/checkout/intent'");
        expect(source).toContain("loginRedirectParams.set('checkoutAttempt', checkoutAttemptId)");
        expect(source).not.toContain('shouldAutoSubmitEarlybirdAction');
    });

    it('keeps the issued intent bound to the selected preflight and plan', () => {
        expect(source).toContain('checkoutAttempt.preflightId === readyPreflight?.preflightId');
        expect(source).toContain('checkoutAttempt.planId === effectiveSelectedPlan');
    });
});
