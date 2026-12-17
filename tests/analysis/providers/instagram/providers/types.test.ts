import { describe, it, expect } from 'vitest';
import {
    APIFY_CREDENTIAL_SLOTS,
    isApifyCredentialSlot,
    type ScraperProvider,
} from '../../../../../lib/services/instagram/providers/types';

describe('ScraperProvider', () => {
    it('부분 구현(getProfile만) 객체가 인터페이스를 만족한다', () => {
        const p: ScraperProvider = {
            name: 'apify',
            async getProfile() {
                return null;
            },
        };
        expect(p.name).toBe('apify');
        expect(p.getFollowers).toBeUndefined();
    });
});

describe('isApifyCredentialSlot', () => {
    it('accepts the canonical fifteen-slot catalog, including the concierge slots', () => {
        expect(APIFY_CREDENTIAL_SLOTS).toEqual([
            'primary',
            'secondary',
            'tertiary',
            'quaternary',
            'quinary',
            'senary',
            'septenary',
            'octonary',
            'nonary',
            'tenth',
            'eleventh',
            'twelfth',
            'thirteenth',
            'fourteenth',
            'fifteenth',
        ]);
        for (const slot of APIFY_CREDENTIAL_SLOTS) {
            expect(isApifyCredentialSlot(slot)).toBe(true);
        }
    });

    it('rejects an unrecognized value', () => {
        expect(isApifyCredentialSlot('sixteenth')).toBe(false);
        expect(isApifyCredentialSlot(123)).toBe(false);
        expect(isApifyCredentialSlot(undefined)).toBe(false);
    });
});
