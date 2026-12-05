import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    createServerClient: vi.fn(),
    from: vi.fn(),
    rpc: vi.fn(),
    requireActiveAccountSession: vi.fn(),
}));

function queryBuilder(data: unknown) {
    const response = Promise.resolve({ data, error: null });
    const query = {
        select: vi.fn(),
        eq: vi.fn(),
        in: vi.fn(),
        order: vi.fn(),
        limit: vi.fn(),
        maybeSingle: vi.fn().mockReturnValue(response),
        then: response.then.bind(response),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.in.mockReturnValue(query);
    query.order.mockReturnValue(query);
    query.limit.mockReturnValue(query);
    return query;
}

vi.mock('@/lib/supabase/server', () => ({
    createClient: mocks.createServerClient,
}));
vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: { from: mocks.from, rpc: mocks.rpc },
}));
vi.mock('@/lib/services/identity/account-principal-store', () => ({
    requireActiveAccountSession: mocks.requireActiveAccountSession,
}));
vi.mock('next/navigation', () => ({
    redirect: vi.fn(),
    notFound: vi.fn(() => { throw new Error('NEXT_NOT_FOUND'); }),
}));
vi.mock('@/components/case-ui', () => ({
    TopBar: () => createElement('div', null, 'top'),
    CaseCard: ({ children }: { children: ReactNode }) => (
        createElement('div', null, children)
    ),
    Eyebrow: ({ children }: { children: ReactNode }) => (
        createElement('div', null, children)
    ),
}));
vi.mock('@/app/earlybird/earlybird-status', () => ({
    EarlybirdStatus: ({ order }: {
        order: { orderId: string; actualAmountKrw: number | null };
    }) => createElement(
        'div',
        { 'data-testid': 'earlybird-status' },
        `${order.orderId}:${String(order.actualAmountKrw)}`
    ),
}));

import EarlybirdPage from '@/app/earlybird/page';
import { redirect } from 'next/navigation';

const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const ORDER_ID = '123e4567-e89b-42d3-a456-426614174001';
const SECOND_ORDER_ID = '123e4567-e89b-42d3-a456-426614174002';
const PREFLIGHT_ID = '123e4567-e89b-42d3-a456-426614174003';
const waitingOrder = { id: ORDER_ID, user_id: USER_ID, plan_id: 'basic', status: 'paid' };
const runningOrder = { ...waitingOrder, id: SECOND_ORDER_ID, status: 'analysis_in_progress' };

describe('earlybird status page', () => {
    let awaitingQuery: ReturnType<typeof queryBuilder>;
    let latestQuery: ReturnType<typeof queryBuilder>;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.createServerClient.mockResolvedValue({
            auth: {
                getUser: vi.fn().mockResolvedValue({
                    data: { user: { id: USER_ID } },
                    error: null,
                }),
            },
        });
        awaitingQuery = queryBuilder([]);
        latestQuery = queryBuilder({
            id: ORDER_ID,
            user_id: USER_ID,
            preflight_id: PREFLIGHT_ID,
            target_instagram_id: 'target.account',
            plan_id: 'basic',
            actual_amount_krw: 0,
            status: 'paid',
            paid_at: '2026-07-17T12:00:00.000Z',
            due_at: '2026-07-18T12:00:00.000Z',
            plan_sequence: 3,
            result_request_id: null,
            created_at: '2026-07-17T11:59:00.000Z',
            pricing_version: 'earlybird-2026-08-v5',
            expected_amount_krw: 9_900,
            expected_groble_product_id: 'basic-product-01',
            buyer_match_policy: 'verified_kakao_phone',
            expected_buyer_phone_number_normalized: null,
            expected_buyer_phone_verification_source: null,
            disclosure_version: 'earlybird-auto-start-v2',
            disclosure_text: '결제 확인 후 판독이 자동으로 시작됩니다.',
            disclosure_accepted_at: '2026-07-17T11:59:00.000Z',
            groble_seller_reference: null,
            seller_reference_confirmed_at: null,
            actual_groble_product_id: null,
            payment_id: null,
            checkout_blocked_at: null,
            checkout_blocked_reason: null,
        });
        mocks.rpc.mockResolvedValue({ data: null, error: null });
        mocks.requireActiveAccountSession.mockResolvedValue({
            userId: USER_ID,
            accountClass: 'production',
            trafficClass: 'external',
            lifecycle: 'active',
            classificationVersion: 'runtime_default_v1',
        });
        mocks.from.mockImplementation((table: string) => {
            if (table === 'earlybird_orders') return {
                select: (columns: string) => (columns === 'id, user_id, plan_id, status'
                    ? awaitingQuery : latestQuery).select(columns),
            };
            throw new Error(`unexpected table: ${table}`);
        });
    });

    it('renders a paid zero-KRW coupon order instead of the no-history branch', async () => {
        const page = await EarlybirdPage({
            searchParams: Promise.resolve({}),
        });
        const markup = renderToStaticMarkup(page);

        expect(markup).toContain(`data-testid="earlybird-status"`);
        expect(markup).toContain(`${ORDER_ID}:0`);
        expect(markup).not.toContain('확인할 내역이 없습니다');
    });

    it('does not let a removable resume query override the server capability', async () => {
        const page = await EarlybirdPage({
            searchParams: Promise.resolve({ resume: '0' }),
        });
        const markup = renderToStaticMarkup(page);

        expect(markup).toContain(`${ORDER_ID}:0`);
    });

    it('sends an unscoped order return with two active purchases of the requested plan to the archive', async () => {
        awaitingQuery = queryBuilder([waitingOrder, runningOrder]);
        const redirectError = new Error('NEXT_REDIRECT');
        vi.mocked(redirect).mockImplementation(() => { throw redirectError; });

        await expect(EarlybirdPage({ searchParams: Promise.resolve({ plan: 'basic' }) })).rejects.toBe(redirectError);
        expect(redirect).toHaveBeenCalledWith('/mypage');
        expect(awaitingQuery.eq).toHaveBeenCalledWith('user_id', USER_ID);
        expect(awaitingQuery.eq).toHaveBeenCalledWith('plan_id', 'basic');
        expect(awaitingQuery.in).toHaveBeenCalledWith('status', ['paid', 'analysis_in_progress']);
        expect(awaitingQuery.limit).toHaveBeenCalledWith(2);
        expect(latestQuery.select).not.toHaveBeenCalled();
    });

    it('keeps the existing latest-order behavior for one matching active purchase', async () => {
        awaitingQuery = queryBuilder([waitingOrder, { ...runningOrder, plan_id: 'plus' }]);

        const page = await EarlybirdPage({ searchParams: Promise.resolve({ plan: 'basic' }) });
        expect(renderToStaticMarkup(page)).toContain(`${ORDER_ID}:0`);
        expect(redirect).not.toHaveBeenCalled();
    });

    it('keeps the no-history view when the owner has no purchase', async () => {
        latestQuery = queryBuilder(null);

        const page = await EarlybirdPage({ searchParams: Promise.resolve({ plan: 'basic' }) });
        expect(renderToStaticMarkup(page)).toContain('확인할 내역이 없습니다');
        expect(redirect).not.toHaveBeenCalled();
    });

    it('loads the selected owner order directly even when multiple purchases are active', async () => {
        awaitingQuery = queryBuilder([waitingOrder, runningOrder]);

        const page = await EarlybirdPage({ searchParams: Promise.resolve({ plan: 'basic', orderId: ORDER_ID }) });
        expect(renderToStaticMarkup(page)).toContain(`${ORDER_ID}:0`);
        expect(latestQuery.eq).toHaveBeenCalledWith('plan_id', 'basic');
        expect(latestQuery.eq).toHaveBeenCalledWith('id', ORDER_ID);
        expect(awaitingQuery.select).not.toHaveBeenCalled();
    });

    it('preserves only a valid plan and explicit order when sending the user to sign in', async () => {
        const redirectError = new Error('NEXT_REDIRECT');
        vi.mocked(redirect).mockImplementation(() => { throw redirectError; });
        mocks.createServerClient.mockResolvedValue({
            auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }) },
        });

        await expect(EarlybirdPage({ searchParams: Promise.resolve({
            plan: 'basic', orderId: ORDER_ID.toUpperCase(), next: 'https://example.com/',
        }) })).rejects.toBe(redirectError);
        const [redirectUrl] = vi.mocked(redirect).mock.calls[0];
        expect(new URL(redirectUrl, 'https://example.test').searchParams.get('redirectTo'))
            .toBe(`/earlybird?plan=basic&orderId=${ORDER_ID}`);

        await expect(EarlybirdPage({ searchParams: Promise.resolve({
            plan: 'basic', orderId: [ORDER_ID, SECOND_ORDER_ID],
        }) })).rejects.toBe(redirectError);
        const [ambiguousUrl] = vi.mocked(redirect).mock.calls[1];
        expect(new URL(ambiguousUrl, 'https://example.test').searchParams.get('redirectTo')).toBe('/earlybird?plan=basic');
        expect(mocks.from).not.toHaveBeenCalled();
    });

    it('redirects a paid return directly to the owner progress route once a request exists', async () => {
        mocks.rpc.mockResolvedValue({
            data: 'analysis_in_progress',
            error: null,
        });
        const redirectError = new Error('NEXT_REDIRECT');
        const navigation = await import('next/navigation');
        vi.mocked(navigation.redirect).mockImplementation(() => {
            throw redirectError;
        });
        latestQuery = queryBuilder({
            id: ORDER_ID,
            user_id: USER_ID,
            preflight_id: PREFLIGHT_ID,
            target_instagram_id: 'target.account',
            plan_id: 'basic',
            actual_amount_krw: 0,
            status: 'paid',
            paid_at: '2026-07-17T12:00:00.000Z',
            due_at: '2026-07-18T12:00:00.000Z',
            plan_sequence: 3,
            result_request_id: '123e4567-e89b-42d3-a456-426614174000',
            created_at: '2026-07-17T11:59:00.000Z',
            pricing_version: 'earlybird-2026-08-v5',
            expected_amount_krw: 9_900,
            expected_groble_product_id: 'basic-product-01',
            buyer_match_policy: 'verified_kakao_phone',
            expected_buyer_phone_number_normalized: null,
            expected_buyer_phone_verification_source: null,
            disclosure_version: 'earlybird-auto-start-v2',
            disclosure_text: '결제 확인 후 판독이 자동으로 시작됩니다.',
            disclosure_accepted_at: '2026-07-17T11:59:00.000Z',
            groble_seller_reference: null,
            seller_reference_confirmed_at: null,
            actual_groble_product_id: null,
            payment_id: null,
            checkout_blocked_at: null,
            checkout_blocked_reason: null,
        });
        await expect(EarlybirdPage({ searchParams: Promise.resolve({}) }))
            .rejects.toBe(redirectError);
        expect(navigation.redirect).toHaveBeenCalledWith(
            '/progress/123e4567-e89b-42d3-a456-426614174000',
        );
    });

    it('does not expose order status to a retired account', async () => {
        const redirectError = new Error('NEXT_REDIRECT');
        mocks.requireActiveAccountSession.mockRejectedValue(
            new Error('ACCOUNT_ADMISSION_DENIED')
        );
        const redirect = await import('next/navigation');
        vi.mocked(redirect.redirect).mockImplementation(() => {
            throw redirectError;
        });

        await expect(EarlybirdPage({
            searchParams: Promise.resolve({}),
        })).rejects.toBe(redirectError);

        expect(redirect.redirect).toHaveBeenCalledWith(
            '/login?error=account_unavailable'
        );
        expect(mocks.requireActiveAccountSession).toHaveBeenCalledWith(
            expect.objectContaining({ id: USER_ID }),
        );
        expect(mocks.from).not.toHaveBeenCalled();
    });
});
