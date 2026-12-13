import { CHERRY_PUBLIC_HOST } from '@/lib/constants/cherry-public-url';
import { isCherryPath } from './cherry/paths';

export type OverviewProduct = 'analyzer' | 'cherry';

export const PRODUCT_PAGE_EVENTS = {
    analyzer: 'analyzer_page_viewed',
    cherry: 'cherry_page_viewed',
} as const;

// The standalone Cherry landing sends cherry_viewed itself on both domains.
// On Next pages, classify locally so URLs, report tokens and queries never leave the browser.
export function productForPage(host: string, path: string, loginDestination: string | null): OverviewProduct | null {
    if (host === CHERRY_PUBLIC_HOST) return 'cherry';
    if (host !== 'yeosachin.com' && host !== 'www.yeosachin.com') return null;
    if (isCherryPath(path)) return 'cherry';
    if (path === '/login' && loginDestination) {
        if (isCherryPath(loginDestination)) return 'cherry';
        if (loginDestination.startsWith('/admin')) return null;
    }
    // Both products link to the same legal pages, including from a new tab.
    // Their unqualified URLs cannot identify the originating product.
    if (['/', '/analyze', '/earlybird', '/mypage', '/login', '/betatest', '/guide/wijang-yeosachin'].includes(path)) return 'analyzer';
    return /^\/(?:progress|result|share)\/[^/]+\/?$/.test(path) ? 'analyzer' : null;
}

export const EVENTS = {
    LANDING_VIEWED: 'landing_viewed',
    TARGET_SUBMITTED: 'target_submitted',
    AUTH_STARTED: 'auth_started',
    AUTH_COMPLETED: 'auth_completed',
    LOGIN_PROMPTED: 'login_prompted',
    PREFLIGHT_STARTED: 'preflight_started',
    PREFLIGHT_SUCCEEDED: 'preflight_succeeded',
    PREFLIGHT_BLOCKED: 'preflight_blocked',
    PREFLIGHT_FAILED: 'preflight_failed',
    EXCLUSION_DECIDED: 'exclusion_decided',
    // The 판독기 gift coupon (components/earlybird-gift.tsx): the box at the first plan screen, and its button.
    GIFT_SHOWN: 'earlybird_gift_shown',
    GIFT_CLAIMED: 'earlybird_gift_claimed',
    PLAN_VIEWED: 'plan_viewed',
    PLAN_SELECTED: 'plan_selected',
    CHECKOUT_STARTED: 'checkout_started',
    CHECKOUT_REDIRECTED: 'checkout_redirected',
    PAYMENT_CONFIRMED_VIEWED: 'payment_confirmed_viewed',
    EARLYBIRD_STATUS_VIEWED: 'earlybird_status_viewed',
    ANALYSIS_STARTED: 'analysis_started',
    ANALYSIS_DURATION_ESTIMATE_SHOWN: 'analysis_duration_estimate_shown',
    ANALYSIS_COMPLETED: 'analysis_completed',
    ANALYSIS_FAILED: 'analysis_failed',
    RESULT_VIEWED: 'result_viewed',
    RESULT_SHARED: 'result_shared',
    RESULT_FEEDBACK_SUBMITTED: 'result_feedback_submitted',
} as const;

export const CHERRY_EVENTS = Object.freeze({
    VIEWED: 'cherry_viewed',
    // Any call to action, the ID submit included (kept as it was so earlier charts still read the same).
    CTA_CLICKED: 'cherry_cta_clicked',
    RESERVATION_SUBMITTED: 'cherry_reservation_submitted',
    RESERVATION_COMPLETED: 'cherry_reservation_completed',
    // Sales funnel (2026-12-09): the landing's ID submit, then the start page on yeosachin.com.
    CHECK_SUBMITTED: 'cherry_check_submitted',
    LOOKUP_STARTED: 'cherry_lookup_started',
    LOOKUP_COMPLETED: 'cherry_lookup_completed',
    NOTIFY_CLICKED: 'cherry_notify_clicked',
    // The gift box (2026-12-13): shown at the first notify tap of a browser, claimed with its button.
    GIFT_SHOWN: 'cherry_gift_shown',
    GIFT_CLAIMED: 'cherry_gift_claimed',
    // "남친이 맞나요?" before the result of an account the AI found more likely not a man's (2026-12-13).
    GENDER_CONFIRM_SHOWN: 'cherry_gender_confirm_shown',
    GENDER_CONFIRM_ANSWERED: 'cherry_gender_confirm_answered',
    PLAN_VIEWED: 'cherry_plan_viewed',
    CHECKOUT_STARTED: 'cherry_checkout_started',
    CHECKOUT_REDIRECTED: 'cherry_checkout_redirected',
    // The plan card (2026-12-10): where visitors stop between seeing the card and starting a checkout.
    PLAN_TERM_SELECTED: 'cherry_plan_term_selected',
    PLAN_CONSENT_CHANGED: 'cherry_plan_consent_changed',
    PLAN_CONSENT_OPENED: 'cherry_plan_consent_opened',
    PLAN_PAY_SEEN: 'cherry_plan_pay_seen',
    PLAN_RESERVATION_OPENED: 'cherry_plan_reservation_opened',
    /** Every tap on 체리 시작하기, signed out or before the consents too; checkout_started follows only a real start. */
    PAY_CLICKED: 'cherry_pay_clicked',
    LOGIN_SHEET_OPENED: 'cherry_login_sheet_opened',
    /** Back from Kakao login with a start that was waiting for it. */
    PAY_RESUMED: 'cherry_pay_resumed',
    /** The member sees the screen a payment returns to with the subscription started. */
    SUBSCRIPTION_COMPLETED_VIEWED: 'cherry_subscription_completed_viewed',
    /** A tap on '카카오톡 채널 추가' after paying (2026-12-10): on the payment-return screen or the home onboarding. */
    CHANNEL_ADD_CLICKED: 'cherry_channel_add_clicked',
} as const);

/**
 * The precheckout surface has its own immutable vocabulary so adding funnel detail does not
 * change the shape of the established dashboard events above.
 */
export const PRECHECKOUT_EVENTS = Object.freeze({
    BLITE_AVAILABLE: 'precheckout_blite_available',
    BLITE_RESULT_VIEWED: 'precheckout_blite_result_viewed',
    BLITE_PROFILE_RESULT_VIEWED: 'precheckout_blite_profile_result_viewed',
    BLITE_FALLBACK_SELECTED: 'precheckout_blite_fallback_selected',
    BLITE_FALLBACK_CTA_CLICKED: 'precheckout_blite_fallback_cta_clicked',
    BLITE_GENDER_CONFIRMATION_COMPLETED: 'precheckout_blite_gender_confirmation_completed',
    BLITE_PREVIEW_CTA_CLICKED: 'precheckout_blite_preview_cta_clicked',
    DEMO_STARTED: 'precheckout_demo_started',
    DEMO_COMPLETED: 'precheckout_demo_completed',
    DEMO_FAILED: 'precheckout_demo_failed',
    PLAN_GATE_REACHED: 'precheckout_plan_gate_reached',
} as const);

/** Additive revenue events, kept out of EVENTS to preserve its dashboard shape. */
export const REVENUE_SHARE_EVENTS = Object.freeze({
    INITIATED: 'result_share_initiated',
    COPY_SUCCEEDED: 'result_share_copy_succeeded',
    HANDOFF_COMPLETED: 'result_share_handoff_completed',
    CONFIRMED: 'result_shared_confirmed',
    OPENED: 'shared_result_opened',
    CANCELLED: 'result_share_cancelled',
    FAILED: 'result_share_failed',
} as const);

/** Archive service-notice events, kept out of EVENTS to preserve its dashboard shape. */
export const ARCHIVE_NOTICE_EVENTS = Object.freeze({
    DELAY_SHOWN: 'archive_delay_notice_shown',
    DELAY_DISMISSED: 'archive_delay_notice_dismissed',
} as const);

// Historical URL enrichment was disabled. Use browser events that identify a product,
// excluding shared authentication events and server-side analysis lifecycle events.
export const PRODUCT_VISITOR_EVENTS = {
    analyzer: [PRODUCT_PAGE_EVENTS.analyzer, EVENTS.LANDING_VIEWED, EVENTS.TARGET_SUBMITTED, EVENTS.LOGIN_PROMPTED,
        EVENTS.PREFLIGHT_STARTED, EVENTS.PREFLIGHT_SUCCEEDED, EVENTS.PREFLIGHT_BLOCKED, EVENTS.PREFLIGHT_FAILED,
        EVENTS.EXCLUSION_DECIDED, EVENTS.PLAN_VIEWED, EVENTS.PLAN_SELECTED, EVENTS.CHECKOUT_STARTED, EVENTS.CHECKOUT_REDIRECTED,
        EVENTS.PAYMENT_CONFIRMED_VIEWED, EVENTS.EARLYBIRD_STATUS_VIEWED, EVENTS.RESULT_VIEWED, EVENTS.RESULT_SHARED,
        EVENTS.RESULT_FEEDBACK_SUBMITTED, EVENTS.ANALYSIS_DURATION_ESTIMATE_SHOWN, ...Object.values(REVENUE_SHARE_EVENTS),
        ...Object.values(PRECHECKOUT_EVENTS), ...Object.values(ARCHIVE_NOTICE_EVENTS)],
    cherry: [PRODUCT_PAGE_EVENTS.cherry, ...Object.values(CHERRY_EVENTS)],
} as const;
