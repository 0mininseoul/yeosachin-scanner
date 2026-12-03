import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
    return readFileSync(new URL(`../../../${relativePath}`, import.meta.url), 'utf8');
}

/* The shared payload stopped being the owner payload, but nothing failed when
 * the view kept reading it as one: the page casts the response with `as`, so the
 * compiler had no opinion and the suite stayed green while every row would have
 * rendered `@undefined` with colliding React keys.
 *
 * These assertions are on the source because the mapper lives in a client
 * component with no test environment to mount it in.
 */
describe('the shared schema refuses to carry identities', () => {
    const schema = source('lib/services/share/v2-result-share.ts');

    it('builds its rows from an explicit whitelist', () => {
        const female = schema.match(/const sharedFemaleResultRowSchema = [\s\S]*?\}\)\.strict\(\);/)?.[0];
        const priv = schema.match(/const sharedPrivateResultRowSchema = [\s\S]*?\}\)\.strict\(\);/)?.[0];
        expect(female, 'female row schema should be findable').toBeTruthy();
        expect(priv, 'private row schema should be findable').toBeTruthy();

        for (const row of [female!, priv!]) {
            expect(row).toContain('handleMasked');
            expect(row).toContain('accountKey');
            expect(row).not.toMatch(/\binstagramId\b/);
            expect(row).not.toMatch(/\binstagramUrl\b/);
            // strict() is what stops a future owner-side field riding along.
            expect(row).toMatch(/\.strict\(\);$/);
        }
        expect(female).not.toMatch(/\bbio\b/);
    });

    it('no longer derives itself from the owner page schema', () => {
        // The old shape was analysisResultPageV1Schema plus isShared, so every
        // field added upstream reached anonymous readers for free.
        expect(schema).not.toMatch(/analysisResultPageV1Schema\.safeExtend/);
    });
});
