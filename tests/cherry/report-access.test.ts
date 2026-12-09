import { beforeEach, describe, expect, it, vi } from 'vitest';

const OPERATOR = '123e4567-e89b-42d3-a456-426614174001';
const MEMBER = '123e4567-e89b-42d3-a456-426614174002';
const OWNER = '123e4567-e89b-42d3-a456-426614174003';
const SUBSCRIPTION = '123e4567-e89b-42d3-a456-426614174010';
const REPORT = '123e4567-e89b-42d3-a456-426614174011';
const EVENT = '123e4567-e89b-42d3-a456-426614174012';

const rows: Record<string, Record<string, unknown>> = {
    [`cherry_subscriptions:${SUBSCRIPTION}`]: { user_id: OWNER },
    [`cherry_reports:${REPORT}`]: { cherry_subscriptions: { user_id: OWNER } },
    [`cherry_mutual_events:${EVENT}`]: { cherry_subscriptions: { user_id: OWNER } },
};
const from = vi.fn((table: string) => ({
    select: () => ({ eq: (_column: string, id: string) => ({ maybeSingle: async () => ({ data: rows[`${table}:${id}`] ?? null, error: null }) }) }),
}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { from: (table: string) => from(table) } }));

describe('Cherry report reader', () => {
    beforeEach(() => {
        from.mockClear();
        vi.stubEnv('ANALYSIS_AUDIT_OPERATOR_USER_IDS', OPERATOR);
    });

    it('keeps a member to their own reports without looking anything up', async () => {
        const { cherryReportReader } = await import('@/lib/services/cherry/report-access');
        expect(await cherryReportReader(MEMBER, { subscriptionOrReport: SUBSCRIPTION })).toBe(MEMBER);
        expect(await cherryReportReader(MEMBER, { event: EVENT })).toBe(MEMBER);
        expect(from).not.toHaveBeenCalled();
    });

    it('lets a console operator read any member\'s mutual report, daily report and pictures as that member', async () => {
        const { cherryReportReader } = await import('@/lib/services/cherry/report-access');
        expect(await cherryReportReader(OPERATOR, { subscriptionOrReport: SUBSCRIPTION })).toBe(OWNER);
        expect(await cherryReportReader(OPERATOR, { subscriptionOrReport: REPORT })).toBe(OWNER);
        expect(await cherryReportReader(OPERATOR, { event: EVENT })).toBe(OWNER);
        // An unknown id stays with the operator, who then gets the usual "not yours" answer.
        expect(await cherryReportReader(OPERATOR, { subscriptionOrReport: '123e4567-e89b-42d3-a456-426614174099' })).toBe(OPERATOR);
    });

    it('treats nobody as an operator when the allowlist is missing', async () => {
        vi.stubEnv('ANALYSIS_AUDIT_OPERATOR_USER_IDS', '');
        const { cherryReportReader } = await import('@/lib/services/cherry/report-access');
        expect(await cherryReportReader(OPERATOR, { subscriptionOrReport: SUBSCRIPTION })).toBe(OPERATOR);
        expect(from).not.toHaveBeenCalled();
    });
});
