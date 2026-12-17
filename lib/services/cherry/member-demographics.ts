/**
 * Gender and age groups of Cherry users, shared by the console API and the 유저 screen. No database access here, so
 * the browser can import it.
 */

/** Age groups the owner chose (2026-12-17): 초반 0–3, 중반 4–6, 후반 7–9; Kakao accounts start at 14. */
export const CHERRY_AGE_GROUPS = [
    { key: 'teens_mid', label: '10대 중반', range: '16세 이하', max: 16 },
    { key: 'teens_late', label: '10대 후반', range: '17–19세', max: 19 },
    { key: 'twenties_early', label: '20대 초반', range: '20–23세', max: 23 },
    { key: 'twenties_mid', label: '20대 중반', range: '24–26세', max: 26 },
    { key: 'twenties_late', label: '20대 후반', range: '27–29세', max: 29 },
    { key: 'thirties', label: '30대', range: '30–39세', max: 39 },
    { key: 'forties_plus', label: '40대 이상', range: '40세 이상', max: Number.POSITIVE_INFINITY },
] as const;

export type CherryAgeGroup = typeof CHERRY_AGE_GROUPS[number]['key'];
export type CherryGender = 'female' | 'male';

export interface CherryMemberStats {
    total: number;
    /** KST year the ages are counted in: Kakao gives only the birth year, so age = year − birth year. */
    year: number;
    /** Mean age of the users whose birth year gives a possible age; null when nobody's does. */
    averageAge: number | null;
    gender: Record<CherryGender | 'unknown', number>;
    age: Record<CherryAgeGroup | 'unknown', number>;
}

export function kstYear(now: Date): number {
    return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', year: 'numeric' }).format(now));
}

/** Null without a four-digit birth year or with an age no Kakao account can have. */
export function cherryAge(birthyear: string | null, year: number): number | null {
    if (!birthyear || !/^\d{4}$/.test(birthyear.trim())) return null;
    const age = year - Number(birthyear.trim());
    return age < 10 || age > 100 ? null : age;
}

export function cherryAgeGroup(birthyear: string | null, year: number): CherryAgeGroup | 'unknown' {
    const age = cherryAge(birthyear, year);
    return age === null ? 'unknown' : CHERRY_AGE_GROUPS.find(group => age <= group.max)!.key;
}

export function summarizeCherryMembers(people: readonly { gender: string | null; birthyear: string | null }[], year: number): CherryMemberStats {
    const gender: CherryMemberStats['gender'] = { female: 0, male: 0, unknown: 0 };
    const age = Object.fromEntries([...CHERRY_AGE_GROUPS.map(group => group.key), 'unknown'].map(key => [key, 0])) as CherryMemberStats['age'];
    let ageSum = 0;
    let aged = 0;
    for (const person of people) {
        const value = person.gender?.trim().toLowerCase();
        gender[value === 'female' || value === 'male' ? value : 'unknown'] += 1;
        age[cherryAgeGroup(person.birthyear, year)] += 1;
        const years = cherryAge(person.birthyear, year);
        if (years !== null) { ageSum += years; aged += 1; }
    }
    return { total: people.length, year, averageAge: aged > 0 ? ageSum / aged : null, gender, age };
}
