import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { buildArchiveEntries, type ArchiveEntry } from '../../../lib/services/analysis/archive-entries';
import type { OwnerAnalysisHistoryItemV1 } from '../../../lib/services/analysis/owner-history';

vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

import AnalysisList from '@/app/mypage/analysis-list';

function completedAnalysisEntry(): ArchiveEntry {
    const item: OwnerAnalysisHistoryItemV1 = {
        id: '123e4567-e89b-42d3-a456-426614174000',
        targetInstagramId: 'target.account',
        status: 'completed',
        createdAt: '2026-08-10T09:00:00.000Z',
        planType: 'standard',
        pipelineVersion: 'v2',
    };
    return { kind: 'analysis', item };
}

function awaitingDeliveryEntry(): Extract<ArchiveEntry, { kind: 'awaiting_delivery' }> {
    return {
        kind: 'awaiting_delivery',
        orderId: '223e4567-e89b-42d3-a456-426614174000',
        targetInstagramId: 'awaiting.account',
        planId: 'basic',
        createdAt: '2026-08-11T09:00:00.000Z',
    };
}

function pendingAnalysisEntry(): ArchiveEntry {
    const item: OwnerAnalysisHistoryItemV1 = {
        id: '323e4567-e89b-42d3-a456-426614174000',
        targetInstagramId: 'pending.account',
        status: 'pending',
        createdAt: '2026-08-12T09:00:00.000Z',
        planType: 'basic',
        pipelineVersion: 'v1',
    };
    return { kind: 'analysis', item };
}

describe('mypage archive list rendering', () => {
    it('renders an awaiting-delivery entry as 결과 대기 중', () => {
        const markup = renderToStaticMarkup(createElement(AnalysisList, {
            initialEntries: [awaitingDeliveryEntry()],
        }));

        expect(markup).toContain('결과 대기 중');
    });

    it('does not render the awaiting-delivery entry inside a button (not clickable)', () => {
        const markup = renderToStaticMarkup(createElement(AnalysisList, {
            initialEntries: [awaitingDeliveryEntry()],
        }));

        expect(markup).not.toContain('<button');
        expect(markup).not.toContain('<a');
    });

    it('links a paid automatic order without a request to its own status page', () => {
        const order = awaitingDeliveryEntry();
        const markup = renderToStaticMarkup(createElement(AnalysisList, {
            initialEntries: buildArchiveEntries([], [{
                orderId: order.orderId,
                targetInstagramId: order.targetInstagramId,
                planId: 'basic',
                createdAt: order.createdAt,
                resultRequestId: null,
                automaticDelivery: true,
            }]),
        }));

        expect(markup).toContain('결과 대기 중');
        expect(markup).toContain(`href="/earlybird?plan=basic&amp;orderId=${order.orderId}"`);
    });

    it('shows a paid order eligible for precision review as in progress and links to its notice', () => {
        const order = awaitingDeliveryEntry();
        const markup = renderToStaticMarkup(createElement(AnalysisList, {
            initialEntries: [{ ...order, analysisFailed: true }],
        }));

        expect(markup).toContain('분석 진행 중');
        expect(markup).toContain(`href="/earlybird?plan=basic&amp;orderId=${order.orderId}"`);
    });

    it('still renders a completed analysis entry as a button', () => {
        const markup = renderToStaticMarkup(createElement(AnalysisList, {
            initialEntries: [completedAnalysisEntry()],
        }));

        expect(markup).toContain('<button');
        expect(markup).toContain('@target.account');
    });

    it('renders a paid-but-unpublished analysis as 대기 중 and non-clickable', () => {
        const markup = renderToStaticMarkup(createElement(AnalysisList, {
            initialEntries: [pendingAnalysisEntry()],
        }));

        expect(markup).toContain('대기 중');
        expect(markup).not.toContain('/result/');
        expect(markup).not.toContain('<button');
    });

    it.each(['pending', 'processing'] as const)(
        'renders a %s owner-history row as a keyboard-accessible progress link',
        status => {
            const item: OwnerAnalysisHistoryItemV1 = {
                id: '423e4567-e89b-42d3-a456-426614174000',
                targetInstagramId: 'running.account',
                status,
                createdAt: '2026-08-12T09:00:00.000Z',
                planType: 'basic',
                pipelineVersion: 'v1',
            };

            const markup = renderToStaticMarkup(createElement(AnalysisList, {
                initialEntries: [{ kind: 'analysis', item }],
            }));

            expect(markup).toContain(`href="/progress/${item.id}"`);
            expect(markup).toContain('@running.account');
            expect(markup).not.toContain('<button');
        }
    );
});
