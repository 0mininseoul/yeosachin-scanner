import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION, EARLYBIRD_DISCLOSURE_VERSION } from '@/lib/domain/earlybird/catalog';

const mocks = vi.hoisted(() => ({
    from: vi.fn(),
    loadFinalFailures: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({
    supabaseAdmin: { from: mocks.from },
}));

vi.mock('@/lib/services/earlybird/order-status', () => ({
    loadEarlybirdFinalAnalysisFailures: mocks.loadFinalFailures,
}));

import {
    AwaitingEarlybirdDeliveryLookupError,
    listAwaitingEarlybirdDeliveries,
} from '../../../lib/services/earlybird/awaiting-delivery';

const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER_USER_ID = '223e4567-e89b-42d3-a456-426614174000';
const ORDER_ID = '123e4567-e89b-42d3-a456-426614174001';
const RESULT_ID = '123e4567-e89b-42d3-a456-426614174002';

function orderRow(overrides: Record<string, unknown> = {}) {
    return {
        id: ORDER_ID,
        user_id: USER_ID,
        target_instagram_id: 'target.account',
        plan_id: 'basic',
        result_request_id: null,
        disclosure_version: EARLYBIRD_DISCLOSURE_VERSION,
        paid_at: '2026-08-10T12:00:00.000Z',
        created_at: '2026-08-10T11:00:00.000Z',
        ...overrides,
    };
}

function queryBuilder(data: unknown, error: unknown = null) {
    const query = {
        select: vi.fn(),
        eq: vi.fn(),
        in: vi.fn().mockResolvedValue({ data, error }),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    return query;
}

describe('listAwaitingEarlybirdDeliveries', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.loadFinalFailures.mockResolvedValue(new Map());
    });

    it('maps a valid paid row into the DTO', async () => {
        const query = queryBuilder([orderRow()]);
        mocks.from.mockReturnValue(query);

        const result = await listAwaitingEarlybirdDeliveries(USER_ID);

        expect(result).toEqual([{
            orderId: ORDER_ID,
            targetInstagramId: 'target.account',
            planId: 'basic',
            createdAt: '2026-08-10T12:00:00.000Z',
            resultRequestId: null,
        }]);
    });

    it('lets a confirmed automatic order return to its status before an analysis request exists', async () => {
        mocks.from.mockReturnValue(queryBuilder([orderRow({
            disclosure_version: EARLYBIRD_AUTOMATIC_DISCLOSURE_VERSION,
        })]));

        expect(await listAwaitingEarlybirdDeliveries(USER_ID)).toEqual([
            expect.objectContaining({ orderId: ORDER_ID, resultRequestId: null, automaticDelivery: true }),
        ]);
        expect(mocks.loadFinalFailures).not.toHaveBeenCalled();
    });

    it('falls back to created_at when paid_at is null', async () => {
        const query = queryBuilder([orderRow({
            paid_at: null,
            result_request_id: RESULT_ID,
        })]);
        mocks.from.mockReturnValue(query);

        const result = await listAwaitingEarlybirdDeliveries(USER_ID);

        expect(result).toEqual([{
            orderId: ORDER_ID,
            targetInstagramId: 'target.account',
            planId: 'basic',
            createdAt: '2026-08-10T11:00:00.000Z',
            resultRequestId: RESULT_ID,
        }]);
    });

    it('excludes a row whose user_id does not match the requested userId', async () => {
        const query = queryBuilder([orderRow({ user_id: OTHER_USER_ID })]);
        mocks.from.mockReturnValue(query);

        const result = await listAwaitingEarlybirdDeliveries(USER_ID);

        expect(result).toEqual([]);
    });

    it('marks the owner order for return to its final analysis failure', async () => {
        mocks.from.mockReturnValue(queryBuilder([orderRow({ result_request_id: RESULT_ID })]));
        mocks.loadFinalFailures.mockResolvedValue(new Map([[ORDER_ID, 'refund_required']]));

        expect(await listAwaitingEarlybirdDeliveries(USER_ID)).toEqual([
            expect.objectContaining({ orderId: ORDER_ID, analysisFailed: true }),
        ]);
        expect(mocks.loadFinalFailures).toHaveBeenCalledWith([ORDER_ID], USER_ID);
    });

    it('only requests paid + analysis_in_progress statuses via the query filter', async () => {
        const query = queryBuilder([]);
        mocks.from.mockReturnValue(query);

        await listAwaitingEarlybirdDeliveries(USER_ID);

        expect(mocks.from).toHaveBeenCalledWith('earlybird_orders');
        expect(query.eq).toHaveBeenCalledWith('user_id', USER_ID);
        expect(query.in).toHaveBeenCalledWith('status', ['paid', 'analysis_in_progress']);
    });

    it('throws a typed lookup error when the query reports an error', async () => {
        const query = queryBuilder(null, { message: 'boom' });
        mocks.from.mockReturnValue(query);

        await expect(listAwaitingEarlybirdDeliveries(USER_ID))
            .rejects.toBeInstanceOf(AwaitingEarlybirdDeliveryLookupError);
    });
});
