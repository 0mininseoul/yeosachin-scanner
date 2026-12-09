import type { CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';
import type { CherryTargetView } from '@/lib/services/cherry/target-checks';

/** Who the screens talk about, matching the landing the visitor came from. */
export type CherrySubject = '남친' | '짝남' | '전남친';

const VARIANT_SUBJECT = new Map<string, CherrySubject>([['bf', '남친'], ['crush', '짝남'], ['ex', '전남친']]);

type StartPageInput = { variant?: string | null; concept?: string | null; cookieVariant?: string | null };

/**
 * The landing this visit came through: the link's ad arm first, then an organic landing's concept, then the
 * landing cookie. Null when none says, so a bare start link never overwrites what an earlier visit recorded.
 */
export function cherryStartPage(input: StartPageInput): 'bf' | 'crush' | 'ex' | null {
    for (const value of [input.variant, input.concept, input.cookieVariant]) {
        if (value === 'bf' || value === 'crush' || value === 'ex') return value;
    }
    return null;
}

/**
 * What a start visit may record for the member's texts. A page the URL names (`v`, `concept`) replaces an earlier
 * record; one read only from the 30-day ad cookie just fills a blank, so a bare link (a failed card's way back,
 * home's register button) never turns an organic 전남친 visit into the cookie's arm.
 */
export function cherryStartPageRecord(input: StartPageInput): { page: 'bf' | 'crush' | 'ex'; overwrite: boolean } | null {
    const named = cherryStartPage({ variant: input.variant, concept: input.concept });
    if (named) return { page: named, overwrite: true };
    const remembered = cherryStartPage({ cookieVariant: input.cookieVariant });
    return remembered ? { page: remembered, overwrite: false } : null;
}

/** Who the screens talk about: the landing this visit came through; 남친 when none says. */
export function cherryStartSubject(input: StartPageInput): CherrySubject {
    const page = cherryStartPage(input);
    return page ? VARIANT_SUBJECT.get(page) ?? '남친' : '남친';
}

/**
 * The card's first term: one month (owner, 2026-12-09 — every six-month checkout that day was left unpaid while the
 * only payment was monthly). `?plan=6m` (or `6months`) still opens on six; the Groble entry page sends `?plan=monthly`.
 */
export function cherryInitialTerm(plan: string | null | undefined): CherryPlanTerm {
    return plan === '6m' || plan === '6months' ? '6m' : '1m';
}

export type CherryStartStep = 'plan' | 'private';

export function cherryStartStep(step: string | null | undefined): CherryStartStep | null {
    return step === 'plan' || step === 'private' ? step : null;
}

/** Query values a start-page address carries forward: the wording and the card's first term. */
const CARRIED = ['v', 'concept', 'plan'] as const;

/**
 * A start-page address, for one account lookup or (without `checkId`) the ID input. `from` is the current
 * query; only the wording and plan travel with it, so a reload never starts a second lookup from `username`.
 */
export function cherryStartPath(checkId: string | null, step: CherryStartStep | null, from: URLSearchParams | null = null): string {
    const query = new URLSearchParams();
    if (checkId) query.set('check', checkId);
    if (checkId && step) query.set('step', step);
    for (const key of CARRIED) {
        const value = from?.get(key);
        if (value) query.set(key, value);
    }
    const rest = query.toString();
    return rest ? `/cherry/start?${rest}` : '/cherry/start';
}

/**
 * A start-page address that returns to an existing account card: after Kakao login (`step`), a failed payment
 * (`pay`) or a reload (`check`). Its referrer is the login or payment page, not where the visit began.
 */
export function cherryStartIsReturn(query: URLSearchParams): boolean {
    return query.has('check') || query.has('step') || query.has('pay');
}

/** How a typed ID reads on the loading screen before the lookup answers: no `@`, no profile-link prefix. */
export function cherryTypedHandle(input: string): string | null {
    const typed = input.trim();
    const fromLink = /instagram\.com\/([^/?#\s]+)/i.exec(typed)?.[1];
    const handle = (fromLink ?? typed).replace(/^@+/, '').trim();
    return handle || null;
}

/** What the start page says under the ID field when a lookup ends without an account to show. */
export const CHERRY_RESULT_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
    not_found: '찾을 수 없는 아이디예요. 철자를 다시 확인해 주세요.',
    too_small: '맞팔을 확인하기에는 팔로워와 팔로잉이 너무 적어요.',
    verified: '블루체크가 있는 계정은 너무 월클이어서 등록할 수 없어요.',
    blocked: '등록할 수 없는 계정이에요.',
    unavailable: '지금은 계정을 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.',
});

/** The message for a finished lookup's result; any other reads as "could not check". */
export function cherryResultMessage(result: NonNullable<CherryTargetView['result']>): string {
    return CHERRY_RESULT_MESSAGES[result] ?? CHERRY_RESULT_MESSAGES.unavailable;
}

/** Public, private and too-large accounts show their profile card; every other result goes back to the ID field. */
export function cherryLookupShowsAccount(target: Pick<CherryTargetView, 'result' | 'isPrivate'>): boolean {
    return target.result === 'ok' || target.isPrivate || target.result === 'too_large';
}
