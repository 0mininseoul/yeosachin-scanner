/**
 * Shapes of the console 공통 '유저' APIs, shared by the routes and the screen. No server imports: the browser parses
 * responses with these schemas.
 */
import { z } from 'zod';
import { CHERRY_AGE_GROUPS, type CherryAgeGroup } from '@/lib/services/cherry/member-demographics';

export const COMMON_USER_SCOPES = ['all', 'yeosachin', 'cherry'] as const;
export type CommonUserScope = typeof COMMON_USER_SCOPES[number];
export type CommonUserService = Exclude<CommonUserScope, 'all'>;
export const COMMON_USER_SERVICES = ['yeosachin', 'cherry'] as const satisfies readonly CommonUserService[];

export const COMMON_GENDERS = ['female', 'male', 'unknown'] as const;
export type CommonGender = typeof COMMON_GENDERS[number];
export const COMMON_AGE_KEYS = [...CHERRY_AGE_GROUPS.map(group => group.key), 'unknown'] as const;
export type CommonAgeKey = CherryAgeGroup | 'unknown';

const count = z.coerce.number().int().nonnegative();
const krw = z.coerce.number().int();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().min(1).max(64);
const text = (max: number) => z.string().max(max);

/* ---------- 통계 ---------- */

const triple = z.object({ all: count, yeosachin: count, cherry: count });

export const commonUserTotalsSchema = z.object({
    all: z.object({ signups: count, payers: count }),
    yeosachin: z.object({ signups: count, payers: count, reversedPayers: count }),
    cherry: z.object({
        signups: count, payers: count, activePayers: count, cancelScheduledPayers: count, refundedPayers: count,
    }),
    overlap: z.object({ signups: count, payers: count }),
});

export const commonUserDailySchema = z.object({
    day,
    signups: triple,
    payers: triple,
    revenue: z.object({ yeosachin: krw, cherry: krw }),
});

/** What load_admin_common_user_stats returns. */
export const commonUserStatsRpcSchema = z.object({
    totals: commonUserTotalsSchema,
    daily: z.array(commonUserDailySchema).max(120),
    distribution: z.array(z.object({
        service: z.enum(COMMON_USER_SERVICES),
        gender: z.enum(COMMON_GENDERS),
        birthyear: z.string().regex(/^\d{4}$/).nullable(),
        signups: count,
        payers: count,
    })).max(5000),
});

const ageGenderSchema = z.record(z.enum(COMMON_AGE_KEYS), z.record(z.enum(COMMON_GENDERS), count));
export type CommonAgeGender = Record<CommonAgeKey, Record<CommonGender, number>>;

/** GET /api/admin/common-users/stats */
export const commonUserStatsSchema = z.object({
    /** KST year ages are counted in (age = year − birth year, the Cherry console's rule). */
    year: z.number().int(),
    totals: commonUserTotalsSchema,
    daily: z.array(commonUserDailySchema).max(120),
    services: z.object({
        yeosachin: z.object({ signups: ageGenderSchema, payers: ageGenderSchema }),
        cherry: z.object({ signups: ageGenderSchema, payers: ageGenderSchema }),
    }),
});
export type CommonUserStats = z.infer<typeof commonUserStatsSchema>;

/* ---------- DB ---------- */

const nullableText = (max: number) => text(max).nullable();

const yeosachinPartSchema = z.object({
    joined_at: time.nullable(),
    signup_source: nullableText(80),
    last_seen_at: time.nullable(),
    lead_input_count: count,
    paid_order_count: count,
    refunded_order_count: count,
    partially_refunded_order_count: count,
    cancelled_order_count: count,
    refund_pending_order_count: count,
    paid_amount_krw: krw,
    last_paid_at: time.nullable(),
});

export const commonCherrySubscriptionSummarySchema = z.object({
    id: z.string().uuid(),
    status: text(40),
    status_reason: nullableText(200),
    target_username: text(60),
    price_krw: krw,
    payment_provider: text(20),
    cancel_at_period_end: z.boolean(),
    current_period_end: time.nullable(),
    ended_at: time.nullable(),
    first_paid_at: time.nullable(),
    payment_count: count,
    refunded_krw: krw,
    refund_open_krw: krw,
});

const cherryPartSchema = z.object({
    joined_at: time,
    last_seen_at: time.nullable(),
    signed_up_via_cherry: z.boolean(),
    variant: nullableText(20),
    source: nullableText(20),
    page_variant: nullableText(20),
    lookup_count: count,
    reserved: z.boolean(),
    subscription_count: count,
    subscription: commonCherrySubscriptionSummarySchema.nullable(),
});

export const commonUserRowSchema = z.object({
    id: z.string().uuid(),
    name: nullableText(200),
    nickname: nullableText(200),
    provider: nullableText(40),
    email: nullableText(320),
    phone_number: nullableText(40),
    phone_number_normalized: nullableText(40),
    gender: nullableText(20),
    birthyear: nullableText(10),
    retained_demographics: z.boolean(),
    profile_image: nullableText(2048),
    created_at: time.nullable(),
    lifecycle: nullableText(40),
    account_class: nullableText(40),
    traffic_class: nullableText(40),
    withdrawal_state: z.enum(['in_progress', 'database_purged', 'completed']).nullable(),
    withdrawn_at: time.nullable(),
    /** Contacts a Cherry member who left keeps until the operator's Groble cancel or refund is done. */
    withdrawn_contacts: z.object({
        name: z.string().nullable(), email: z.string().nullable(), phone_number_normalized: z.string().nullable(),
    }).nullable(),
    /** What the member answered when leaving Cherry; null when blank, or when they left before it was asked. */
    withdrawal_reason: nullableText(500),
    memo_count: count,
    yeosachin: yeosachinPartSchema.nullable(),
    cherry: cherryPartSchema.nullable(),
});
export type CommonUserRow = z.infer<typeof commonUserRowSchema>;

/** GET|POST /api/admin/common-users */
export const commonUsersPageSchema = z.object({
    rows: z.array(commonUserRowSchema).max(50),
    nextCursor: z.string().nullable(),
});

/* ---------- 상세: 체리 구독 ---------- */

export const commonCherryDetailSchema = z.object({
    subscriptions: z.array(z.object({
        id: z.string().uuid(),
        status: text(40),
        status_reason: nullableText(200),
        target_username: text(60),
        price_krw: krw,
        payment_provider: text(20),
        cancel_at_period_end: z.boolean(),
        current_period_end: time.nullable(),
        ended_at: time.nullable(),
        first_paid_at: time.nullable(),
        created_at: time,
        payments: z.array(z.object({
            cycle: count,
            provider: text(20),
            status: text(40),
            amount_krw: krw,
            refunded_krw: krw,
            paid_at: time.nullable(),
            granted: z.boolean(),
        })).max(200),
        refunds: z.array(z.object({
            amount_krw: krw,
            reason: text(40),
            status: text(40),
            requested_at: time,
            done_at: time.nullable(),
        })).max(200),
    })).max(50),
});
export type CommonCherryDetail = z.infer<typeof commonCherryDetailSchema>;

/* ---------- 관리자 메모 ---------- */

export const ADMIN_MEMO_MAX_LENGTH = 1000;

export const adminMemoSchema = z.object({
    id: z.string().uuid(),
    body: text(ADMIN_MEMO_MAX_LENGTH),
    createdAt: time,
    author: nullableText(200),
    mine: z.boolean(),
});
export type AdminMemo = z.infer<typeof adminMemoSchema>;
export const adminMemosSchema = z.object({ memos: z.array(adminMemoSchema).max(200) });
