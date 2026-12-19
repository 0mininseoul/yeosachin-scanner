import type { CommonUserRow, CommonUserScope, CommonUserService } from '@/lib/contracts/admin-common-users';
import type { ChipTone } from './console-data';

export const SERVICE_LABEL: Record<CommonUserService, string> = { yeosachin: '위장여사친판독기', cherry: '체리' };
export const SERVICE_TAG: Record<CommonUserService, string> = { yeosachin: '판독기', cherry: '체리' };
export const SCOPE_OPTIONS: readonly { value: CommonUserScope; label: string }[] = [
    { value: 'all', label: '전체' }, { value: 'yeosachin', label: '위장여사친판독기' }, { value: 'cherry', label: '체리' },
];

const NUMBER = new Intl.NumberFormat('ko-KR');
const DATE_TIME = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', year: '2-digit', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const DATE = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: '2-digit', month: 'numeric', day: 'numeric' });

export const count = (value: number) => NUMBER.format(value);
export const won = (value: number) => `${NUMBER.format(value)}원`;
export const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : '—');

function valid(value: string | null | undefined): Date | null {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}
export const dateTime = (value: string | null | undefined) => { const date = valid(value); return date ? DATE_TIME.format(date) : '—'; };
export const dateOnly = (value: string | null | undefined) => { const date = valid(value); return date ? DATE.format(date) : '—'; };

export function genderLabel(value: string | null): string {
    const gender = value?.trim().toLowerCase();
    return gender === 'female' || gender === '여성' ? '여성' : gender === 'male' || gender === '남성' ? '남성' : '미상';
}

/** +821012345678 → 010-1234-5678; anything else as stored. */
export function phoneLabel(row: CommonUserRow): string | null {
    const normalized = row.phone_number_normalized?.match(/^\+8210(\d{4})(\d{4})$/);
    if (normalized) return `010-${normalized[1]}-${normalized[2]}`;
    return row.phone_number || null;
}

/** The phone shown for a person: none once a withdrawal erased it, unless Cherry still keeps it for open work. */
export function visiblePhone(row: CommonUserRow): string | null {
    if (!withdrawalPurged(row)) return phoneLabel(row);
    const kept = row.withdrawn_contacts?.phone_number_normalized;
    return kept ? phoneLabel({ ...row, phone_number_normalized: kept, phone_number: kept }) : null;
}

export function withdrawalStatus(row: CommonUserRow): { tone: ChipTone; label: string } | null {
    if (row.withdrawal_state === 'completed') return { tone: 'block', label: '탈퇴' };
    if (row.withdrawal_state) return { tone: 'warn', label: '탈퇴 처리 중' };
    return null;
}

export function withdrawalPurged(row: CommonUserRow): boolean {
    return row.withdrawal_state === 'completed' || row.withdrawal_state === 'database_purged';
}

export function personLabel(row: CommonUserRow): string {
    if (withdrawalPurged(row) && row.withdrawn_contacts?.name) return row.withdrawn_contacts.name;
    if (row.withdrawal_state === 'completed') return '탈퇴한 유저';
    if (row.withdrawal_state === 'database_purged') return '탈퇴 처리 중인 유저';
    return row.name || row.nickname || '이름 없음';
}

export function visibleEmail(row: CommonUserRow): string | null {
    return withdrawalPurged(row) ? row.withdrawn_contacts?.email || null : row.email || null;
}

/** The services a row shows in the chosen view: both of a person's in 전체, otherwise only the view's own. */
export function servicesOf(row: CommonUserRow, scope: CommonUserScope): CommonUserService[] {
    return (['yeosachin', 'cherry'] as const).filter(service => row[service] && (scope === 'all' || scope === service));
}

const ARM_LABEL: Record<string, string> = { bf: '남친', crush: '짝남', ex: '전남친' };
const SOURCE_LABEL: Record<string, string> = { threads: '스레드', everytime: '에브리타임', x: 'X', ig: '인스타그램' };

/** Ad arm (v=) or channel (utm=) the member first came through; otherwise the landing they last used. */
export function cherryArmLabel(cherry: NonNullable<CommonUserRow['cherry']>): string | null {
    if (cherry.variant) return `v=${cherry.variant} · ${ARM_LABEL[cherry.variant] ?? cherry.variant}`;
    if (cherry.source) return `utm=${cherry.source} · ${SOURCE_LABEL[cherry.source] ?? cherry.source}`;
    if (cherry.page_variant) return `${ARM_LABEL[cherry.page_variant] ?? cherry.page_variant} 페이지`;
    return null;
}

export type SubscriptionLike = {
    status: string; cancel_at_period_end: boolean; payment_provider: string;
    current_period_end: string | null; ended_at: string | null;
};

/** 이용 중 / 해지 예정 / 결제 대기 / 멈춤 / 준비 중 / 종료, with the date that matters for it. */
export function subscriptionStatus(subscription: SubscriptionLike): { tone: ChipTone; label: string; when: string } {
    if (subscription.status === 'ended') {
        return { tone: 'none', label: '종료', when: `${dateOnly(subscription.ended_at ?? subscription.current_period_end)} 종료` };
    }
    if (subscription.status === 'past_due') return { tone: 'warn', label: '결제 대기', when: '정기 결제 실패, 재시도 중' };
    // A free pass is made with cancel_at_period_end on, since it never renews: that is no cancellation.
    if (subscription.cancel_at_period_end && subscription.payment_provider !== 'grant') {
        return { tone: 'warn', label: '해지 예정', when: `${dateOnly(subscription.current_period_end)}에 끝남` };
    }
    if (subscription.status === 'paused') return { tone: 'warn', label: '멈춤', when: '수집·알림 멈춤' };
    if (subscription.status === 'preparing') return { tone: 'info', label: '준비 중', when: '첫 목록 준비 중' };
    return {
        tone: 'ok', label: '이용 중',
        when: subscription.payment_provider === 'grant'
            ? `${dateOnly(subscription.current_period_end)}까지`
            : `다음 결제 ${dateOnly(subscription.current_period_end)}`,
    };
}

export const PROVIDER_LABEL: Record<string, string> = { toss: '토스', groble: '그로블', grant: '무료 이용권' };
export const REFUND_REASON_LABEL: Record<string, string> = {
    target_private: '대상 비공개', target_not_found: '대상 없음', target_too_large: '대상 너무 큼',
    target_blocked: '대상 차단', baseline_failed: '첫 목록 실패', operator: '운영자 환불',
};
export const REFUND_STATUS: Record<string, { tone: ChipTone; label: string }> = {
    pending: { tone: 'warn', label: '환불 대기' }, processing: { tone: 'warn', label: '환불 처리 중' },
    manual_required: { tone: 'warn', label: '수동 환불 필요' }, done: { tone: 'none', label: '환불 완료' }, failed: { tone: 'block', label: '환불 실패' },
};
export const PAYMENT_STATUS: Record<string, string> = {
    ready: '결제 대기', processing: '처리 중', paid: '결제 완료', failed: '실패', canceled: '취소',
    review: '확인 필요', partially_refunded: '부분 환불', refunded: '환불',
};
