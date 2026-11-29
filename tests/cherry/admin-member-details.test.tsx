/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CherryMembersView } from '../../app/admin/console/cherry-records-console';

it('expands only the selected Cherry member and shows subscription details when available', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const visit = '2026-11-28T16:53:00Z';
    const member = { name: '테스트 회원', phone: null, signedUpViaCherry: true, arm: null, createdAt: visit, joinedAt: visit, lastSeenAt: visit };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
            count: 2, hasNext: false,
            rows: [
                { ...member, userId: 'first', email: 'first@example.test', subscription: { status: 'active', target_username: 'example', price_krw: 9900 } },
                { ...member, userId: 'second', email: 'second@example.test', subscription: null },
            ],
        }),
    }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CherryMembersView />));
        const [first, second] = container.querySelectorAll<HTMLButtonElement>('tbody button');
        act(() => first.click());
        expect(first.getAttribute('aria-expanded')).toBe('true');
        expect(container.querySelector('#cherry-member-first')?.textContent).toContain('9,900원');
        expect(container.querySelector('#cherry-member-first')?.textContent).toContain('계정 가입 시각');

        act(() => second.click());
        expect(container.querySelector('#cherry-member-first')).toBeNull();
        expect(container.querySelector('#cherry-member-second')?.textContent).toContain('구독 상태없음');

        act(() => second.click());
        expect(second.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector('#cherry-member-second')).toBeNull();
    } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    }
});
