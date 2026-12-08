/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CherryReportRows, useCherryTargetReports } from '../../app/admin/console/cherry-target-report-panel';

function OpenReports() {
    const state = useCherryTargetReports();
    return <ul><CherryReportRows state={state} /></ul>;
}

it('does nothing irreversible when the operator cancels the note prompt', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const report = {
        id: '55555555-5555-4555-8555-555555555555', username: 'target_user', instagramId: '9001', contact: '010-1234-5678',
        relation: 'self', body: '', status: 'suspended', heldCount: 2, receivedAt: '2026-12-02T00:00:00Z', suspendedAt: '2026-12-02T00:00:00Z',
        confirmedAt: null, confirmedBy: null, releasedAt: null, releasedBy: null, note: null,
    };
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ reports: [report] }) });
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('confirm', vi.fn(() => true));
    vi.stubGlobal('prompt', vi.fn(() => null));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<OpenReports />));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        const confirm = [...container.querySelectorAll('button')].find(button => button.textContent === '본인 확인 · 영구 차단')!;
        await act(async () => confirm.click());
        expect(fetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);
    } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    }
});
