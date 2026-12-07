import { describe, expect, it } from 'vitest';

import { profileAttemptFailureDetails } from '../../../../../lib/services/instagram/providers/profile-attempt';

describe('profile attempt failure details', () => {
    it('does not treat an unrelated circuit message as a transport failure', () => {
        expect(profileAttemptFailureDetails(
            new Error('Provider circuit metadata was malformed.')
        )).toEqual({
            failureCategory: 'unknown',
            httpStatus: null,
        });
    });
});
