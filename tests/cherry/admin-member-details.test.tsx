/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CherrySubscriptionsView } from '../../app/admin/console/cherry-records-console';
import { cherryAgeGroup, summarizeCherryMembers } from '@/lib/services/cherry/member-demographics';
import { CherryLookupsView, lookupShares } from '../../app/admin/console/cherry-lookups-view';
import { cherryMemberSearch, cherryRefundWithMember, cherrySubscriptionFacets, lookupPeople, lookupRelationships, type CherryLookupPersonRow } from '@/lib/services/cherry/admin';
import { pickCherryLoginReads } from '@/lib/services/cherry/admin-login-reads';
import { cherryWaitlistRows } from '@/lib/services/cherry/admin-waitlists';
import { cherryMemberCell, cherryMemberContact } from '@/lib/services/cherry/member-contact';
import { CherryWaitlistCards, cherryWaitlistNotice } from '../../app/admin/console/cherry-waitlists';

it('filters 구독 기록 by status and plan on the server and shows the member\'s name and Kakao nickname', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const row = {
        id: 'one', status: 'active', status_reason: null, target_username: 'target', price_krw: 7900, offer_code: 'earlybird_monthly',
        plan_name: '얼리버드 1개월 구독', payment_provider: 'groble', variant: null, source: null, attribution: null, first_paid_at: '2026-12-10T05:00:00Z',
        current_period_end: '2027-01-10T05:00:00Z', cancel_at_period_end: true, ended_at: null, created_at: '2026-12-10T05:00:00Z',
        email: 'one@example.test', name: '김민지', nickname: 'minji', phone: '+821012345678', payments: [],
    };
    const fetchMock = vi.fn(async () => ({
        ok: true,
        json: async () => ({
            count: 2, hasNext: true, byArm: [], counted: true,
            states: { total: 2, counts: { preparing: 0, active: 1, canceling: 1, paused: 0, past_due: 0, ended: 1 } },
            plans: { total: 2, options: [{ code: 'earlybird_monthly', name: '얼리버드 1개월 구독', count: 2 }, { code: 'grant', name: '무료 이용권', count: 0 }] },
            rows: [row, { ...row, id: 'two', status: 'ended' }],
        }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const last = () => {
        const params = new URL(String((fetchMock.mock.calls as unknown[][]).at(-1)?.[0]), 'http://console.test').searchParams;
        return ['q', 'status', 'plan', 'page'].map(name => params.get(name));
    };
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CherrySubscriptionsView />));
        const table = container.querySelector('table[aria-label="구독 기록"]')!;
        expect([...table.querySelectorAll('th')].map(cell => cell.textContent).slice(0, 4)).toEqual(['시작', '이름', '연락처', '등록 계정']);
        const [live, ended] = table.querySelectorAll('tbody tr');
        expect([live.children[1].textContent, live.children[2].textContent]).toEqual(['김민지닉네임 minji', 'one@example.test010-1234-5678']);
        // A canceled subscription that has already ended is no longer waiting to end.
        expect([live.children[4].textContent, ended.children[4].textContent]).toEqual(['이용 중 해지 예약', '종료']);

        const [status, plan] = container.querySelectorAll('select');
        expect([...status.options].map(option => option.textContent)).toEqual(
            ['전체 (2)', '준비 중 (0)', '이용 중 (1)', '해지 예약 (1)', '멈춤 (0)', '결제 대기 (0)', '종료 (1)']);
        expect([...plan.options].map(option => option.textContent)).toEqual(['전체 (2)', '얼리버드 1개월 구독 (2)', '무료 이용권 (0)']);
        const pick = (select: HTMLSelectElement, value: string) => act(async () => {
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === '다음')?.click());
        expect(last()).toEqual(['', null, null, '2']);
        // Each filter keeps the other and goes back to the first page.
        await pick(status, 'canceling');
        expect(last()).toEqual(['', 'canceling', null, '1']);
        await pick(plan, 'earlybird_monthly');
        expect(last()).toEqual(['', 'canceling', 'earlybird_monthly', '1']);
        expect(container.querySelector('[role="status"]')?.textContent).toBe('조건에 맞는 구독 2건');
    } finally {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
    }
});

it('counts 구독 기록 per status and plan, each under the other filter', () => {
    const row = (status: string, offer_code: string, cancel_at_period_end = false, payment_provider = 'groble') =>
        ({ status, offer_code, cancel_at_period_end, payment_provider });
    const rows = [
        row('active', 'monthly'), row('active', 'monthly', true), row('ended', 'monthly', true), row('active', 'half'),
        row('active', 'old', true, 'grant'), row('preparing', 'half'),
    ];
    const offers = [
        { code: 'old', name: '정가', active: false }, { code: 'half', name: '정가 6개월', active: true }, { code: 'monthly', name: '정가 1개월', active: true },
    ];
    const all = cherrySubscriptionFacets(rows, offers, { status: '', plan: '' });
    // 해지 예약 is part of 이용 중, not a status of its own, so the parts add up to more than the total. The free pass,
    // which is created never to renew, is not one.
    expect(all.states).toEqual({ total: 6, counts: { preparing: 1, active: 4, canceling: 1, paused: 0, past_due: 0, ended: 1 } });
    // A free pass is stored on the list-price offer but is not that plan; a closed offer nobody holds is left out.
    // Options go by name, whatever order the offers come in.
    expect(all.plans).toEqual({ total: 6, options: [
        { code: 'grant', name: '무료 이용권', count: 1 }, { code: 'monthly', name: '정가 1개월', count: 3 }, { code: 'half', name: '정가 6개월', count: 2 },
    ] });
    const narrowed = cherrySubscriptionFacets(rows, offers, { status: 'canceling', plan: 'half' });
    expect(narrowed.states).toEqual({ total: 2, counts: { preparing: 1, active: 1, canceling: 0, paused: 0, past_due: 0, ended: 0 } });
    expect(narrowed.plans).toEqual({ total: 1, options: [
        { code: 'grant', name: '무료 이용권', count: 0 }, { code: 'monthly', name: '정가 1개월', count: 1 }, { code: 'half', name: '정가 6개월', count: 0 },
    ] });
});

it('matches a member search on email, name and Kakao nickname, quoting the pattern for PostgREST', () => {
    expect(cherryMemberSearch('')).toBeNull();
    expect(cherryMemberSearch('010-1234-5678')).toEqual({ column: 'phone_number_normalized', pattern: '%821012345678%' });
    expect(cherryMemberSearch('민지')).toEqual({ or: 'email.ilike."%민지%",name.ilike."%민지%",nickname.ilike."%민지%"' });
    // `,` and `.` stay inside the quotes; LIKE's own escapes and a quote get one more backslash for PostgREST to strip.
    expect(cherryMemberSearch('a.b,c_"d')).toEqual({
        or: ['email', 'name', 'nickname'].map(column => `${column}.ilike."%a.b,c\\\\_\\"d%"`).join(','),
    });
});

it('reads a member who left as 탈퇴, with the contacts kept for the operator or none at all', () => {
    const erased = { email: `retired+${'1'.repeat(32)}@deleted.invalid`, name: null, nickname: '체리콩', phone_number_normalized: null, lifecycle: 'retired' };
    const kept = { name: '김체리', email: 'me@example.com', phone_number_normalized: '+821011112222' };
    expect(cherryMemberContact({ ...erased, cherry_withdrawn_contacts: kept }))
        .toEqual({ name: '김체리', nickname: '체리콩', email: 'me@example.com', phone: '+821011112222', withdrawn: true });
    expect(cherryMemberContact({ ...erased, cherry_withdrawn_contacts: null }))
        .toEqual({ name: null, nickname: '체리콩', email: null, phone: null, withdrawn: true });
    expect(cherryMemberCell({ ...erased, cherry_withdrawn_contacts: null })).toMatchObject({ email: '탈퇴한 회원', withdrawn: true });
    expect(cherryMemberCell(null)).toBeNull();
    expect(cherryMemberContact({ ...kept, nickname: null, lifecycle: 'active', cherry_withdrawn_contacts: null })).toMatchObject({ name: '김체리', withdrawn: false });
});

it('groups Cherry users by this year minus their birth year into the owner\'s age bands', () => {
    const years = [2012, 2010, 2009, 2007, 2006, 2003, 2002, 2000, 1999, 1997, 1996, 1987, 1986, 1926];
    expect(years.map(year => cherryAgeGroup(String(year), 2026))).toEqual([
        'teens_mid', 'teens_mid', 'teens_late', 'teens_late', 'twenties_early', 'twenties_early', 'twenties_mid', 'twenties_mid',
        'twenties_late', 'twenties_late', 'thirties', 'thirties', 'forties_plus', 'forties_plus',
    ]);
    // No birth year, a malformed one, or an age no Kakao account can have.
    expect([null, '', '19x7', '2020', '1925'].map(year => cherryAgeGroup(year, 2026))).toEqual(Array(5).fill('unknown'));
    expect(summarizeCherryMembers([
        { gender: 'female', birthyear: '2004' }, { gender: 'MALE', birthyear: '1990' }, { gender: null, birthyear: null }, { gender: 'other', birthyear: '2004' },
    ], 2026)).toEqual({
        total: 4, year: 2026, averageAge: 80 / 3, gender: { female: 1, male: 1, unknown: 2 },
        age: { teens_mid: 0, teens_late: 0, twenties_early: 2, twenties_mid: 0, twenties_late: 0, thirties: 1, forties_plus: 0, unknown: 1 },
    });
    // An impossible age stays out of the average as it stays out of the groups.
    expect(summarizeCherryMembers([{ gender: null, birthyear: '2020' }, { gender: null, birthyear: null }], 2026).averageAge).toBeNull();
});

it('shows each looked-up account\'s followers and following together against its limit, stressing one over it', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const at = '2026-12-09T05:00:00Z';
    const lookup = {
        fullName: null, postsCount: 10, attempts: 1, createdAt: at, completedAt: at, member: null, byOperator: false,
        visitor: 'abc123', aiHeadline: null, subscription: null,
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
            count: 3, hasNext: false,
            counts: { ok: 1, private: 0, not_found: 1, too_large: 1, too_small: 0, verified: 0, blocked: 0, unavailable: 0, pending: 0 },
            people: { counts: { ok: 1, private: 2, too_large: 0, mixed: 1, other: 0 }, total: 4, excluded: 2, byIp: 3 },
            rows: [
                { ...lookup, id: 'a', username: 'big', result: 'too_large', followersCount: 1503, followingCount: 300, relationships: { total: 1803, limit: 1500 } },
                { ...lookup, id: 'b', username: 'fits', result: 'ok', followersCount: 1500, followingCount: 300, relationships: { total: 1800, limit: 2000 } },
                { ...lookup, id: 'c', username: 'gone', result: 'not_found', followersCount: null, followingCount: null, postsCount: null, relationships: null },
            ],
        }),
    }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CherryLookupsView />));
        const [over, fits, gone] = container.querySelectorAll('tbody tr');
        expect(over.textContent).toContain('인원 초과');
        expect(over.querySelector('.ac-lookup-over')?.textContent).toBe('합계 1,803명 / 한도 1,500명');
        expect(fits.textContent).toContain('합계 1,800명 / 한도 2,000명');
        expect(fits.querySelector('.ac-lookup-over')).toBeNull();
        expect(gone.textContent).not.toContain('합계');

        // The shares switch between lookups and people at the top right.
        const shares = container.querySelector('.ac-lookup-shares');
        expect(shares?.textContent).toContain('아이디별 결과');
        expect(shares?.textContent).toContain('1건');
        const toPeople = [...(shares?.querySelectorAll('.ac-seg button') ?? [])].find(item => item.textContent === '유저');
        await act(async () => (toPeople as HTMLButtonElement | undefined)?.click());
        const people = container.querySelector('.ac-lookup-shares');
        expect(people?.textContent).toContain('사람별 결과');
        expect([...(people?.querySelectorAll('.ac-lookup-share') ?? [])].map(item => item.textContent)).toEqual([
            '등록 가능 있었음25.0%1명', '비공개 때문50.0%2명', '인원 초과 때문0.0%0명', '비공개·인원 초과 둘 다25.0%1명', '기타0.0%0명',
        ]);
        expect(people?.textContent).toContain('전체 4명 기준');
        expect(people?.textContent).toContain('그중 3명');
        expect(people?.textContent).toContain('그것만 조회한 2명');
    } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    }
});

it('opens a finished lookup\'s screen from the stored row in a phone copy that only reads the console API', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const at = '2026-12-01T05:00:00Z';
    const lookup = {
        fullName: '마루', followersCount: 412, followingCount: 388, postsCount: 57, relationships: null, attempts: 1, createdAt: at, completedAt: at,
        member: null, byOperator: false, visitor: 'abc123', aiHeadline: null, subscription: null, entry: '메타 광고', entryTags: 'v=crush',
    };
    const list = {
        count: 2, hasNext: false,
        counts: { ok: 1, private: 0, not_found: 0, too_large: 0, too_small: 0, verified: 0, blocked: 0, unavailable: 0, pending: 1 },
        rows: [
            { ...lookup, id: '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b', username: 'maru.onair_', result: 'ok' },
            { ...lookup, id: '1c9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b', username: 'still', result: 'pending' },
        ],
    };
    const preview = {
        target: {
            id: '0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b', status: 'done', result: 'ok', username: 'maru.onair_', fullName: '마루',
            followersCount: 412, followingCount: 388, postsCount: 57, imagePath: null, isPrivate: false, analysis: null,
        },
        signedIn: false, arm: 'crush', mediaRemoved: true,
    };
    const fetchMock = vi.fn(async (url: string) => ({
        ok: true, json: async () => url.includes('view=lookups') ? list : preview,
    }));
    vi.stubGlobal('fetch', fetchMock);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CherryLookupsView />));
        const [done, pending] = container.querySelectorAll('tbody tr');
        expect(pending.textContent).not.toContain('결과 화면');
        const open = [...done.querySelectorAll('button')].find(item => item.textContent === '결과 화면');
        await act(async () => open?.click());

        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            expect.stringContaining('view=lookups'), '/api/admin/cherry?view=lookup&id=0b9f2c1e-4c6a-4f43-9a52-6f1e1c2d3a4b',
        ]);
        const dialog = container.querySelector('dialog');
        expect(dialog?.querySelector('h2')?.textContent).toBe('@maru.onair_ 결과 화면');
        const phone = dialog?.querySelector('.ac-phone-screen.ch-app');
        expect(phone?.querySelector('h1')?.textContent).toBe('짝남 계정을 찾았어요!');
        expect(dialog?.textContent).toContain('7일이 지나 사진·AI 분석은 삭제됨');

        const subject = [...(dialog?.querySelectorAll('.ac-seg button') ?? [])].find(item => item.textContent === '전남친');
        await act(async () => (subject as HTMLButtonElement).click());
        expect(phone?.querySelector('h1')?.textContent).toBe('전남친 계정을 찾았어요!');

        // The copy's own buttons and links act on nothing.
        for (const target of phone?.querySelectorAll('button, a') ?? []) {
            const event = new MouseEvent('click', { bubbles: true, cancelable: true });
            await act(async () => target.dispatchEvent(event));
            if (target.tagName === 'A') expect(event.defaultPrevented).toBe(true);
        }
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(phone?.querySelector('h1')?.textContent).toBe('전남친 계정을 찾았어요!');

        const close = [...(dialog?.querySelectorAll('button') ?? [])].find(item => item.textContent === '닫기');
        await act(async () => close?.click());
        expect(container.querySelector('dialog')).toBeNull();
    } finally {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
    }
});

it('totals a lookup against the limit it recorded, or the current one when it recorded none', () => {
    const counts = { followers_count: 1503, following_count: 300 };
    expect(lookupRelationships({ ...counts, relationship_limit: 1500 }, 2000)).toEqual({ total: 1803, limit: 1500 });
    expect(lookupRelationships({ ...counts, relationship_limit: null }, 2000)).toEqual({ total: 1803, limit: 2000 });
    expect(lookupRelationships({ followers_count: null, following_count: null, relationship_limit: null }, 2000)).toBeNull();
});

it('marks a too-large request registrable when its total fits today\'s limit, and keeps the limit it hit', () => {
    const request = { created_at: '2026-12-09T05:00:00Z', notified_at: null, users: { email: 'member@example.test', name: null, phone_number_normalized: '+821012345678' } };
    const checks = [
        { id: 'c-fits', followers_count: 1503, following_count: 300, relationship_limit: 1500 },
        { id: 'c-over', followers_count: 2100, following_count: 200, relationship_limit: 2000 },
        { id: 'c-small', followers_count: 286, following_count: 301, relationship_limit: 1500 },
    ];
    const [fits, over, gone] = cherryWaitlistRows('too_large', [
        { ...request, id: 'a', username: 'fits', target_check_id: 'c-fits' },
        { ...request, id: 'b', username: 'over', target_check_id: 'c-over' },
        { ...request, id: 'c', username: 'gone', target_check_id: 'c-deleted' },
    ], checks, 2000);
    expect(fits).toMatchObject({ total: 1803, limit: 1500, fitsNow: true, member: { phone: '01012345678' } });
    expect(over).toMatchObject({ total: 2300, limit: 2000, fitsNow: false });
    expect(gone).toMatchObject({ followers: null, total: null, limit: null, fitsNow: false });
    // A private account is waiting on private support, not on the limit.
    const [privateRow] = cherryWaitlistRows('private', [{ ...request, id: 'd', username: 'locked', target_check_id: 'c-small' }], checks, 2000);
    expect(privateRow).toMatchObject({ total: 587, fitsNow: false });
});

it('shows both waitlists under the service tools with the registrable badge and each notice state', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const row = {
        createdAt: '2026-12-09T05:00:00Z', notifiedAt: null, member: { email: 'member@example.test', name: '회원', phone: '01012345678' },
        followers: 286, following: 301, total: 587, limit: 1500, fitsNow: false,
    };
    const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
            maxRelationships: 2000, limit: 200,
            private: { count: 2, waiting: 1, rows: [
                { ...row, id: 'p1', username: 'locked' },
                // 01:30 KST on 12/09.
                { ...row, id: 'p2', username: 'told', notifiedAt: '2026-12-08T16:30:00Z' },
            ] },
            tooLarge: { count: 2, waiting: 2, rows: [
                { ...row, id: 't1', username: 'fits', followers: 1503, following: 300, total: 1803, fitsNow: true },
                { ...row, id: 't2', username: 'over', followers: 2100, following: 200, total: 2300, limit: 2000 },
            ] },
        }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<CherryWaitlistCards reloadKey={1} />));
        expect(fetchMock).toHaveBeenCalledWith('/api/admin/cherry?view=waitlists', expect.objectContaining({ cache: 'no-store' }));
        const [privateCard, tooLargeCard] = container.querySelectorAll('section');
        expect(privateCard.querySelector('h2')?.textContent).toBe('비공개 계정 지원 알림 신청2');
        const [locked, told] = privateCard.querySelectorAll('tbody tr');
        expect(locked.textContent).toContain('대기');
        expect(locked.querySelector('a[href="https://www.instagram.com/locked/"]')?.textContent).toBe('@locked');
        expect(locked.querySelector('a[href="sms:01012345678"]')?.textContent).toBe('010-1234-5678');
        expect(told.textContent).toContain('알림 보냄 12/09');
        expect(privateCard.textContent).not.toContain('지금 등록 가능');

        expect(tooLargeCard.querySelector('h2')?.textContent).toBe('팔로워·팔로잉 한도 상향 알림 신청2');
        expect(tooLargeCard.querySelector('thead')?.textContent).toContain('지금 한도 2,000명');
        expect(tooLargeCard.querySelector('.ac-card-h p')?.textContent).toContain('그중 지금 등록 가능 1명');
        const [fits, over] = tooLargeCard.querySelectorAll('tbody tr');
        expect(fits.textContent).toContain('1,803');
        expect(fits.textContent).toContain('1,500명');
        expect(fits.textContent).toContain('지금 등록 가능');
        expect(over.textContent).toContain('아직 초과');
        expect(over.textContent).not.toContain('지금 등록 가능');
    } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    }
});

it('labels a sent waitlist notice with its KST day', () => {
    expect(cherryWaitlistNotice(null)).toBe('대기');
    expect(cherryWaitlistNotice('2026-12-08T16:30:00Z')).toBe('알림 보냄 12/09');
});

it('counts ID lookups per person: member, then browser, then IP for lookups from before browsers were recorded', () => {
    const row = (overrides: Partial<CherryLookupPersonRow>): CherryLookupPersonRow => ({
        user_id: null, browser_id: null, ip_hash: null, status: 'done', result_code: 'ok', ...overrides,
    });
    const result = lookupPeople([
        // A member, their earlier visitor lookup in the same browser, and one from before browsers were recorded on their IP.
        row({ user_id: 'm1', browser_id: 'b1', ip_hash: 'ip1', result_code: 'private' }),
        row({ browser_id: 'b1', ip_hash: 'ip9', result_code: 'ok' }),
        row({ ip_hash: 'ip1', result_code: 'too_large' }),
        row({ user_id: 'm1', ip_hash: 'ip1', result_code: 'not_found' }),
        // One browser, two IPs: one person whose lookups were all private.
        row({ browser_id: 'b2', ip_hash: 'ip2', result_code: 'private' }),
        row({ browser_id: 'b2', ip_hash: 'ip3', result_code: 'private' }),
        // Two old visitor lookups from one IP: one person, private and too large.
        row({ ip_hash: 'ip4', result_code: 'private' }), row({ ip_hash: 'ip4', result_code: 'too_large' }),
        // Two browsers on one IP stay two people.
        row({ browser_id: 'b5', ip_hash: 'ip5', result_code: 'too_large' }), row({ browser_id: 'b6', ip_hash: 'ip5', result_code: 'too_large' }),
        // A missing account says nothing; a person with only those is left out, and a failed one is 기타.
        row({ browser_id: 'b7', result_code: 'not_found' }), row({ browser_id: 'b7', result_code: 'verified' }),
        row({ browser_id: 'b8', status: 'failed', result_code: null }), row({ browser_id: 'b8', result_code: 'not_found' }),
        // A console lookup is no visitor.
        row({ user_id: 'm9', ip_hash: 'operator:admin', result_code: 'private' }),
    ]);
    expect(result).toEqual({ counts: { ok: 1, private: 1, too_large: 2, mixed: 1, other: 1 }, total: 6, excluded: 1, byIp: 2 });
});

it('splits ID lookups into the five named outcomes and 기타 for the rest', () => {
    const { total, groups } = lookupShares({ ok: 6, private: 5, not_found: 3, too_large: 2, too_small: 1, verified: 1, blocked: 1, unavailable: 0, pending: 1 });
    expect(total).toBe(20);
    expect(groups.map(group => [group.label, group.count, group.share])).toEqual([
        ['등록 가능', 6, 0.3], ['비공개 계정', 5, 0.25], ['인원 초과', 2, 0.1], ['없는 계정', 3, 0.15], ['인증 계정', 1, 0.05], ['기타', 3, 0.15],
    ]);
    expect(lookupShares({ ok: 0, private: 0, not_found: 0, too_large: 0, too_small: 0, verified: 0, blocked: 0, unavailable: 0, pending: 0 }).groups.every(group => group.share === 0)).toBe(true);
});

it('lists a live subscription under 로그인 수집 필요 only while its failures end on a cut list, first lists first', () => {
    const subscription = (id: string, status: string, streak: number) => ({
        id, status, target_username: `t_${id}`, target_instagram_id: `9${id.length}`, member_name: `회원 ${id}`, failure_streak: streak,
        followers_count: 263, following_count: 248, first_paid_at: '2026-12-17T08:36:00Z',
    });
    const failed = (id: string, subscriptionId: string, kind: string, code: string, at: string) =>
        ({ id, subscription_id: subscriptionId, kind, error_code: code, created_at: at, finished_at: at });
    const reads = pickCherryLoginReads([
        subscription('daily', 'active', 2), subscription('first', 'preparing', 1), subscription('ok', 'active', 0),
        subscription('other', 'active', 1), subscription('paused', 'paused', 1), subscription('older', 'active', 1),
        subscription('schema', 'active', 1),
    ], [
        // Newest first, as read: the daily one failed twice, the newer failure decides.
        failed('c-daily-2', 'daily', 'daily', 'list_incomplete', '2026-12-19T22:40:00Z'),
        failed('c-first', 'first', 'baseline', 'list_incomplete', '2026-12-19T09:00:00Z'),
        failed('c-schema', 'schema', 'daily', 'list_schema', '2026-12-19T08:30:00Z'),
        failed('c-other', 'other', 'daily', 'provider_exhausted', '2026-12-19T08:00:00Z'),
        failed('c-paused', 'paused', 'daily', 'list_incomplete', '2026-12-19T07:00:00Z'),
        failed('c-older', 'older', 'daily', 'list_incomplete', '2026-12-18T22:30:00Z'),
        failed('c-daily-1', 'daily', 'daily', 'provider_exhausted', '2026-12-18T22:40:00Z'),
        failed('c-ok', 'ok', 'daily', 'list_incomplete', '2026-12-17T22:40:00Z'),
    ], [
        { owner_key: 'check:c-first', operation: 'followers_s1', items_returned: 215 },
        { owner_key: 'check:c-first', operation: 'followers_official_s1', items_returned: 1 },
        { owner_key: 'check:c-first', operation: 'following_coregent_s1', items_returned: 202 },
        // Saved counts are not today's public counts, so a read past one is shown as it came.
        { owner_key: 'check:c-daily-2', operation: 'followers_coregent_s1', items_returned: 270 },
        { owner_key: 'check:c-daily-2', operation: 'profile_s1', items_returned: 1 },
    ]);
    expect(reads.map(read => [read.subscriptionId, read.kind, read.checkId])).toEqual([
        ['first', 'baseline', 'c-first'], ['older', 'daily', 'c-older'], ['daily', 'daily', 'c-daily-2'],
    ]);
    expect(reads[0]).toMatchObject({ target: 't_first', memberName: '회원 first', status: 'preparing', failureStreak: 1,
        lists: [{ direction: 'followers', saved: 263, bestRead: 215 }, { direction: 'following', saved: 248, bestRead: 202 }] });
    expect(reads[2].lists).toEqual([
        { direction: 'followers', saved: 263, bestRead: 270 }, { direction: 'following', saved: 248, bestRead: null },
    ]);
});

it('adds the paying member\'s name, birth year and gender to a refund row through its subscription', () => {
    const refund = { id: 'r1', amount_krw: 7900, cherry_subscriptions: { target_username: 'target', users: { name: ' 정회원 ', nickname: 'nick', gender: 'female', birthyear: '2001' } } };
    expect(cherryRefundWithMember(refund)).toMatchObject({ id: 'r1', member_name: '정회원', member_birthyear: '2001', member_gender: 'female' });
    expect(cherryRefundWithMember({ id: 'r2', cherry_subscriptions: { users: { name: '', nickname: '닉네임', gender: null, birthyear: '' } } }))
        .toMatchObject({ member_name: '닉네임', member_birthyear: null, member_gender: null });
    expect(cherryRefundWithMember({ id: 'r3', cherry_subscriptions: null })).toMatchObject({ member_name: null, member_birthyear: null, member_gender: null });
});
