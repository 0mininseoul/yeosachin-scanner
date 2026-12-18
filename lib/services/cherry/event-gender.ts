import { koreanFemaleGivenName } from '@/lib/services/analysis/v2-profile-text-gender-rules';
import type { CherryEventSummary } from './store';

/**
 * Women's given names Cherry reads on top of the analyzer's curated list, which leaves out names also given to men
 * and is frozen per paid order. The owner had '민경' read as a woman (2026-12-19); the others are '-경' names of the
 * same kind.
 */
const CHERRY_FEMALE_GIVEN_NAMES: ReadonlySet<string> = new Set(['민경', '은경', '혜경', '수경', '유경']);

/**
 * The gender a report shows for an account: what the account states about itself first; without that, a display name
 * that is only a woman's given name ('민경', '김민경') makes her a woman. Read when the report is shown, so every
 * report, old ones included, follows it.
 */
export function cherryEventGender(event: {
    full_name: string | null; summary: Pick<CherryEventSummary, 'gender'> | null;
}): CherryEventSummary['gender'] {
    const stated = event.summary?.gender ?? 'unknown';
    if (stated !== 'unknown') return stated;
    return koreanFemaleGivenName(event.full_name, { alsoNames: CHERRY_FEMALE_GIVEN_NAMES }) ? 'female' : 'unknown';
}
