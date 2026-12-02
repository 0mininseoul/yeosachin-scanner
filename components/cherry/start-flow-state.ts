import type { CherryPlanTerm } from '@/lib/services/cherry/plan-pricing';

/** Who the screens talk about, matching the landing the visitor came from. */
export type CherrySubject = '남친' | '짝남' | '전남친';

const VARIANT_SUBJECT = new Map<string, CherrySubject>([['bf', '남친'], ['crush', '짝남'], ['ex', '전남친']]);

/** The link's ad arm first, then an organic landing's concept, then the landing cookie; 남친 when none says. */
export function cherryStartSubject(input: {
    variant?: string | null; concept?: string | null; cookieVariant?: string | null;
}): CherrySubject {
    for (const value of [input.variant, input.concept, input.cookieVariant]) {
        const subject = value ? VARIANT_SUBJECT.get(value) : undefined;
        if (subject) return subject;
    }
    return '남친';
}

/** The card's first term: the Groble entry page `?plan=monthly` opens on one month, anything else on six. */
export function cherryInitialTerm(plan: string | null | undefined): CherryPlanTerm {
    return plan === 'monthly' ? '1m' : '6m';
}

export type CherryStartStep = 'plan' | 'private';

export function cherryStartStep(step: string | null | undefined): CherryStartStep | null {
    return step === 'plan' || step === 'private' ? step : null;
}

/** Query values a start-page address carries forward: the wording and the card's first term. */
const CARRIED = ['v', 'concept', 'plan'] as const;

/**
 * A start-page address for one account lookup. `from` is the current query; only the wording and plan
 * travel with it, so a reload never starts a second lookup from `username`.
 */
export function cherryStartPath(checkId: string, step: CherryStartStep | null, from: URLSearchParams | null = null): string {
    const query = new URLSearchParams({ check: checkId });
    if (step) query.set('step', step);
    for (const key of CARRIED) {
        const value = from?.get(key);
        if (value) query.set(key, value);
    }
    return `/cherry/start?${query.toString()}`;
}
