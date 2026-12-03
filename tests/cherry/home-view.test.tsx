import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CherryHomeView } from '@/components/cherry/home-view';
import type { CherrySubscription } from '@/lib/services/cherry/store';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));

const NOW = Date.parse('2026-12-20T03:00:00Z');
const base = {
    id: 's1', user_id: 'u', status: 'active', status_reason: null, target_instagram_id: '9', target_username: 'maru.onair_',
    target_full_name: null, target_profile_pic_url: null, recipient_phone: '+821012345678', recipient_email: null,
    offer_code: 'earlybird_monthly', price_krw: 7900, price_lock_until: null, payment_provider: 'groble', variant: null, source: null,
    attribution: null, first_paid_at: '2026-12-01T00:00:00Z', current_period_start: '2026-12-01T00:00:00Z',
    current_period_end: '2026-12-24T15:00:00Z', cancel_at_period_end: false, followers_count: 2, following_count: 2,
    followers_listed_at: null, following_listed_at: null, followers_gap: 0, following_gap: 0, baseline_at: '2026-12-01T01:00:00Z',
    last_checked_at: '2026-12-20T00:00:00Z', next_check_at: '2026-12-20T22:00:00Z', unavailable_code: null, items_period_start: null,
    items_used: 0, failure_streak: 0, ended_at: null, created_at: '2026-12-01T00:00:00Z', groble_cycle_months: 1,
} as unknown as CherrySubscription;
const overview = { mutuals: 3, reports: [{ id: 'r', date: '2026-12-10', newCount: 1, accounts: ['a'] }], supplements: [], cardLabel: null };
const render = (subscription: CherrySubscription) => renderToStaticMarkup(<CherryHomeView subscription={subscription} overview={overview}
    refund={null} pay={null} nowMs={NOW} renewalPriceKrw={7900} suspended={false} progress={null} />);

describe('cherry home for a Groble recurring plan', () => {
    it('shows the next charge and where to cancel instead of renewing or cancelling here', () => {
        const html = render(base);
        expect(html).not.toContain('연장하기');
        expect(html).not.toContain('해지하기');
        expect(html).toContain('<dt>다음 결제</dt>');
        expect(html).toContain('정기결제는 결제하신 그로블에서 해지할 수 있어요. contact@ascentum.co.kr로 요청하시면 대신 해지해 드려요.');
    });

    it('says there is no next charge once cancellation was requested', () => {
        const html = render({ ...base, cancel_at_period_end: true } as CherrySubscription);
        expect(html).toContain('<dt>이용 종료</dt>');
        expect(html).toContain('<dt>다음 결제</dt><dd>없음</dd>');
        expect(html).not.toContain('해지 취소하기');
        expect(html).not.toContain('그로블에서 해지할 수 있어요');
    });

    it('explains a final payment failure without the one-month pass wording', () => {
        const html = render({ ...base, status: 'past_due', status_reason: 'payment_failed' } as CherrySubscription);
        expect(html).toContain('정기 결제가 승인되지 않아 확인을 멈췄어요. 결제 수단을 확인해 주세요.');
        expect(html).not.toContain('4일 안에');
        expect(html).not.toContain('연장하기');
    });

    it('keeps the renewal button for a one-month pass', () => {
        expect(render({ ...base, groble_cycle_months: null } as unknown as CherrySubscription)).toContain('연장하기');
    });
});
