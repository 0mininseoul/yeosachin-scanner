import { koreanFemaleGivenName } from '@/lib/services/analysis/v2-profile-text-gender-rules';
import type { CherryEventSummary } from './store';

/**
 * Women's given names Cherry reads on top of the analyzer's curated list, which leaves out names also given to men
 * and is frozen per paid order. The owner had '민경' read as a woman (2026-12-19); the others are '-경' names of the
 * same kind.
 */
const CHERRY_FEMALE_GIVEN_NAMES: ReadonlySet<string> = new Set(['민경', '은경', '혜경', '수경', '유경']);

/** Statements an account makes about itself. Names, photos, tone, and words like '여자친구' never count. */
export const CHERRY_STATED_GENDER = {
    female: /she\s*\/\s*her|여자(?:입니다|예요|에요|임)|여성(?:입니다|이에요|임)|女/i,
    male: /he\s*\/\s*him|남자(?:입니다|예요|에요|임)|남성(?:입니다|이에요|임)|男/i,
} as const;

/** A gender the bio states on its own, for an account no summary read (private, or the AI skipped or failed). */
function bioGender(biography: string | null | undefined): CherryEventSummary['gender'] {
    const female = CHERRY_STATED_GENDER.female.test(biography ?? '') && !/\bhe\s*\/\s*him|男/i.test(biography ?? '');
    const male = CHERRY_STATED_GENDER.male.test(biography ?? '') && !/she\s*\/\s*her|女/i.test(biography ?? '');
    return female === male ? 'unknown' : female ? 'female' : 'male';
}

/**
 * The gender a report shows for an account: what the account states about itself first (the summary's checked quote,
 * or the bio when no summary read it); without that, a display name that is only a woman's given name ('민경',
 * '김민경') makes her a woman. Read when the report is shown, so every report, old ones included, follows it.
 */
export function cherryEventGender(event: {
    full_name: string | null; summary: Pick<CherryEventSummary, 'gender'> | null; profile?: { biography?: string } | null;
}): CherryEventSummary['gender'] {
    const stated = event.summary ? event.summary.gender : bioGender(event.profile?.biography);
    if (stated !== 'unknown') return stated;
    return koreanFemaleGivenName(event.full_name, { alsoNames: CHERRY_FEMALE_GIVEN_NAMES }) ? 'female' : 'unknown';
}
