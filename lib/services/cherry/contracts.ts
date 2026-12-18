import { z } from 'zod';

/**
 * Bump when any consent sentence or the document it links changes; the version the member saw is stored with the
 * subscription. v4: the links point at Cherry's own terms and privacy policy (2026-12-09) instead of the analyzer's.
 * v5: the terms announce how mutuals are confirmed and that dates and accounts can be off (published 2026-12-16,
 * in force 2026-12-23).
 */
export const CHERRY_TERMS_VERSION = 'cherry-2026-12-v5';
/**
 * Versions checkout still takes: a card opened before a deploy keeps the sentences it showed. v1 had the payment-terms
 * line; v2 said only "리포트 사진은 30일" before the mutual report's profile pictures were kept until withdrawal.
 */
const ACCEPTED_TERMS_VERSIONS = ['cherry-2026-12-v1', 'cherry-2026-12-v2', 'cherry-2026-12-v3', 'cherry-2026-12-v4', CHERRY_TERMS_VERSION] as const;
export type CherryAcceptedTermsVersion = typeof ACCEPTED_TERMS_VERSIONS[number];
/** The list price every discount on the card is measured against (regular_*; the earlybird prices have no end since 2026-12-11). */
export const CHERRY_LIST_PRICE_KRW = 10000;

/** Shown under the restriction checkbox as it is (design 7-1). */
export const CHERRY_RESTRICTION_TEXT = '만약 등록 대상자가 이 서비스로 자신의 계정을 모니터링하는 것을 거부한 사실을 알고 있다면 등록할 수 없어요. '
    + '이용 중 거부 사실을 알게 되면 모니터링을 중단해야 해요.';

/**
 * The three required checkout consents. Automatic billing and refund terms live in the terms and the refund
 * page; receiving the alerts is part of the service itself, so it has no checkbox of its own.
 */
export const CHERRY_CONSENTS = [
    { id: 'terms', label: '이용약관 동의', detail: [] },
    {
        id: 'privacy',
        label: '개인정보 수집·이용 동의',
        detail: [
            '수집 항목: 카카오 계정의 휴대폰 번호·이메일, 등록한 인스타그램 아이디, 결제 기록.',
            '등록한 계정의 공개 프로필과 공개된 팔로워·팔로잉 목록, 새 맞팔 계정의 공개 프로필·게시물을 알림과 리포트에 사용해요.',
            '새 맞팔 리포트 사진은 30일, 목록과 리포트는 이용 종료 30일 뒤에 삭제해요. 맞팔 계정 리포트의 프로필 사진은 탈퇴할 때 삭제해요. 결제 기록은 관련 법령에 따라 보관해요.',
        ],
    },
    { id: 'restriction', label: '이용 전 확인 사항', detail: [CHERRY_RESTRICTION_TEXT] },
] as const satisfies readonly { id: string; label: string; detail: readonly string[] }[];

export type CherryConsentId = typeof CHERRY_CONSENTS[number]['id'];

/**
 * Separate consent for connecting the member's own Instagram account to check a private account they follow.
 * Asked only for a private target, after Kakao login; the checkout consents above stay as they are for public targets.
 * Not shown yet: the connection flow ships later (launch plan, private accounts). Bump the version when a sentence changes.
 */
export const CHERRY_PRIVATE_CONNECTION_CONSENT_VERSION = 'cherry-private-2026-11-v2';

export const CHERRY_PRIVATE_CONNECTION_CONSENTS = [
    {
        id: 'instagram_privacy',
        label: '인스타그램 계정 연결을 위한 개인정보 수집·이용에 동의해요',
        detail: [
            '목적: 내가 팔로우 중인 비공개 계정의 새 맞팔을 확인하려고 내 인스타그램 계정으로 로그인해요.',
            '수집 항목: 내 인스타그램 아이디·비밀번호, 로그인 세션, 등록한 비공개 계정의 팔로워·팔로잉 목록, 내 계정으로 조회한 기록. 2단계 인증 비밀키는 받지 않고, 로그인 확인용 인증번호는 저장하지 않아요.',
            '이용 범위: 등록한 비공개 계정 1개의 프로필과 팔로워·팔로잉 목록만 읽어요. 내 계정으로 팔로우·좋아요·메시지·스토리 열람을 하지 않고, 비공개 계정의 게시물은 수집하지 않아요.',
            '보관: 입력한 비밀번호와 로그인 세션은 암호화 보관소(Vault)로 바로 들어가요. 비밀번호는 인스타그램에 로그인할 때만, 로그인 세션은 매일 목록을 확인할 때만 풀려요. 운영자 화면과 기록에는 나오지 않고, 풀 때마다 그 기록이 남아요.',
            '보유 기간: 연결을 해제하거나 이용 기간이 끝나거나 탈퇴하면 바로 삭제하고 인스타그램에서 로그아웃해요. 확인한 목록은 이용 종료 30일 뒤에 삭제해요.',
            '동의하지 않을 수 있어요. 동의하지 않으면 비공개 계정은 등록할 수 없고, 공개 계정은 그대로 이용할 수 있어요.',
        ],
    },
    {
        id: 'instagram_risk',
        label: '내 인스타그램 계정에 생길 수 있는 일을 확인했어요',
        detail: [
            '인스타그램 정책에 따라 로그인 확인을 요구받거나 새 기기 로그인 알림을 받을 수 있고, 내 계정 이용이 일시적으로 제한될 수 있어요.',
            '내 인스타그램 계정만 연결할 수 있어요. 다른 사람의 계정은 연결하면 안 돼요.',
            '연결이 끊기면 다음 결제를 바로 멈춰요. 7일 안에 다시 연결하지 않으면 확인을 멈추고, 끊긴 때부터 남은 기간 요금을 환불해요.',
            '인스타그램이 이런 방식의 확인을 막으면 확인이 멈출 수 있어요. 이때도 남은 기간 요금을 환불해요.',
        ],
    },
] as const;

export type CherryPrivateConnectionConsentId = typeof CHERRY_PRIVATE_CONNECTION_CONSENTS[number]['id'];

export const privateConnectionConsentSchema = z.object({
    version: z.literal(CHERRY_PRIVATE_CONNECTION_CONSENT_VERSION),
    consents: z.object({ instagram_privacy: z.literal(true), instagram_risk: z.literal(true) }).strict(),
}).strict();

export const nicepayTermsSchema = z.object({
    baseKrw: z.number().int().positive(), firstKrw: z.number().int().positive(), included: z.number().int().nonnegative(),
    unitKrw: z.number().int().nonnegative(), capKrw: z.number().int().positive(),
}).strict();
export type NicepayTerms = z.infer<typeof nicepayTermsSchema>;

export const checkoutRequestSchema = z.object({
    targetCheckId: z.string().uuid(),
    kakaoPay: nicepayTermsSchema.optional(),
    /**
     * The plan picked on the card; the server checks the member may buy it. The start page from before the
     * card sends none and means the one-month plan it showed (until the page is connected to the card).
     */
    offerCode: z.enum(['reservation', 'reservation_6m', 'earlybird_monthly', 'earlybird_6m', 'regular_monthly', 'regular_6m']).optional(),
    /** The price the member saw; a different one is never charged. */
    expectedAmountKrw: z.number().int().positive(),
    termsVersion: z.enum(ACCEPTED_TERMS_VERSIONS),
    consents: z.object({ terms: z.literal(true), privacy: z.literal(true), restriction: z.literal(true) }).strict(),
}).strict();

export const reservationClaimRequestSchema = z.object({ phone: z.string().trim().min(9).max(20) }).strict();
export const renewRequestSchema = z.object({ expectedAmountKrw: z.number().int().positive() }).strict();
export const targetRequestSchema = z.object({ username: z.string().min(1).max(120) }).strict();
// A member no longer ends a late first list for a refund (owner, 2026-12-10): the operator handles it by hand.
export const memberActionSchema = z.object({ action: z.enum(['cancel', 'resume']) }).strict();

export type CherryCheckoutOutcome = 'ready' | 'sales_closed' | 'account_unavailable' | 'phone_required' | 'already_subscribed'
    | 'target_check_required' | 'target_blocked' | 'capacity_wait' | 'payment_unavailable' | 'payment_in_progress' | 'not_renewable'
    | 'price_changed' | 'reservation_in_use' | 'offer_unavailable';
