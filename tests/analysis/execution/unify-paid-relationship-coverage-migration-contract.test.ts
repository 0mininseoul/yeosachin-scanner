import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

// Task 12: every new paid request pins the coverage policy 'allow_missing_10_or_5pct_v1'.
// The migration patches one trigger function by exact text; the UPDATE branch (a named Basic
// recovery and the unpublished-order backfill for old NULL-policy requests) keeps the old policy.

const migration = readFileSync(
    new URL(
        '../../../supabase/migrations/20261215093000_unify_paid_relationship_coverage_policy.sql',
        import.meta.url
    ),
    'utf8'
);
const doStatement = migration.match(/DO \$unify_coverage\$[\s\S]*\$unify_coverage\$;/)?.[0] ?? '';

const SIGNATURE = 'public.pin_original_paid_relationship_coverage_policy()';
const PINNED_MD5 = '7bf6c45b185cd91f65e7a0580e7c18db';
const OLD_ASSIGNMENT = "NEW.relationship_coverage_policy := 'allow_missing_10_v1';";
const NEW_ASSIGNMENT = "NEW.relationship_coverage_policy := 'allow_missing_10_or_5pct_v1';";
const OLD_POLICY = "'allow_missing_10_v1'";

const md5Of = (text: string): string => createHash('md5').update(text).digest('hex');
const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

describe('unify paid relationship coverage migration text', () => {
    it('is one transaction with lock and statement timeouts and a single DO block', () => {
        expect(migration.startsWith("BEGIN;\nSET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '120s';\n"))
            .toBe(true);
        expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
        expect(countOccurrences(migration, 'DO $unify_coverage$')).toBe(1);
        expect(doStatement).not.toBe('');
    });

    it('keeps out of the rehearsal wrapper dollar-quote tags', () => {
        expect(migration).not.toMatch(/\$mig\$|\$dryrun\$|\$q\$/);
        expect(migration).not.toContain('$function$');
    });

    it('touches only the one trigger function and carries no whole-function literal', () => {
        expect(countOccurrences(migration, 'pin_original_paid_relationship_coverage_policy')).toBeGreaterThan(0);
        const signatures = migration.match(/public\.[a-z0-9_]+\([^)]*\)/g) ?? [];
        expect([...new Set(signatures)]).toEqual([SIGNATURE]);
        const code = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
        expect(code).not.toMatch(/CREATE OR REPLACE FUNCTION/);
        expect(migration).toContain(PINNED_MD5);
    });

    it('has the already-unified guard first, then the drift pin, then exact match counts', () => {
        const unified = doStatement.indexOf("RAISE EXCEPTION 'PAID_COVERAGE_POLICY_ALREADY_UNIFIED'");
        const pin = doStatement.indexOf('md5(v_definition)');
        const execute = doStatement.indexOf('EXECUTE ');
        expect(unified).toBeGreaterThan(-1);
        expect(unified).toBeLessThan(pin);
        expect(pin).toBeLessThan(execute);
        expect(countOccurrences(doStatement, "'PAID_COVERAGE_POLICY_DRIFT'")).toBeGreaterThanOrEqual(3);
        expect(doStatement).toMatch(/v_matches\s+IS DISTINCT FROM\s+1\b/);
        expect(doStatement).toMatch(/v_policy_matches\s+IS DISTINCT FROM\s+3\b/);
        expect(countOccurrences(doStatement, 'EXECUTE ')).toBe(1);
    });

    it('replaces exactly the insert-path assignment', () => {
        expect(countOccurrences(doStatement, OLD_ASSIGNMENT)).toBe(1);
        expect(countOccurrences(doStatement, NEW_ASSIGNMENT)).toBe(1);
        expect(doStatement).toContain('replace(');
    });
});

const liveFile = fileURLToPath(
    new URL(
        '../../../.superpowers/sdd/2026-12-15-pro-plan/live/functions/pin_original_paid_relationship_coverage_policy.task12.sql',
        import.meta.url
    )
);
const hasLive = existsSync(liveFile);

// pg_get_functiondef text ends with a newline; the saved file may or may not keep it.
function liveDefinition(): string {
    const text = readFileSync(liveFile, 'utf8');
    for (const candidate of [text, text.slice(0, -1)]) {
        if (md5Of(candidate) === PINNED_MD5) return candidate;
    }
    throw new Error('live file does not hash to its pin');
}

const patchedDefinition = (live: string): string => live.replace(OLD_ASSIGNMENT, NEW_ASSIGNMENT);

describe.skipIf(!hasLive)('unify paid relationship coverage against the live definition', () => {
    it('the live text hashes to the pin and holds the measured counts', () => {
        const live = liveDefinition();
        expect(md5Of(live)).toBe(PINNED_MD5);
        expect(countOccurrences(live, OLD_ASSIGNMENT)).toBe(1);
        expect(countOccurrences(live, OLD_POLICY)).toBe(3);
        expect(countOccurrences(live, 'allow_missing_10_or_5pct_v1')).toBe(0);
        expect(live).not.toMatch(/\$unify_coverage\$|\$mig\$|\$dryrun\$|\$q\$/);
    });

    it('the patch replaces one assignment and leaves two old-policy comparisons', () => {
        const live = liveDefinition();
        const patched = patchedDefinition(live);
        expect(patched).not.toBe(live);
        expect(countOccurrences(patched, NEW_ASSIGNMENT)).toBe(1);
        expect(countOccurrences(patched, 'allow_missing_10_or_5pct_v1')).toBe(1);
        expect(countOccurrences(patched, OLD_ASSIGNMENT)).toBe(0);
        expect(countOccurrences(patched, OLD_POLICY)).toBe(2);
        expect(patched.split('\n')[0]).toBe(live.split('\n')[0]);
        expect(patched.split('\n').length).toBe(live.split('\n').length);
    });

    it('the inverse replacement restores the pinned md5', () => {
        const restored = patchedDefinition(liveDefinition()).replace(NEW_ASSIGNMENT, OLD_ASSIGNMENT);
        expect(md5Of(restored)).toBe(PINNED_MD5);
    });
});

describe.skipIf(!hasLive)('unify paid relationship coverage migration executed in PGlite', () => {
    async function liveDatabase(): Promise<PGlite> {
        const db = new PGlite();
        await db.exec(liveDefinition());
        return db;
    }

    async function definitionOf(db: PGlite): Promise<string> {
        const result = await db.query<{ definition: string }>(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [SIGNATURE]
        );
        return result.rows[0].definition;
    }

    it('rewrites the function to the contract text, once', async () => {
        const db = await liveDatabase();
        expect(md5Of(await definitionOf(db))).toBe(PINNED_MD5);
        await db.exec(migration);
        expect(await definitionOf(db)).toBe(patchedDefinition(liveDefinition()));
        await expect(db.exec(migration)).rejects.toThrow('PAID_COVERAGE_POLICY_ALREADY_UNIFIED');
        await db.close();
    });

    it('raises PAID_COVERAGE_POLICY_DRIFT when the function changed after the pin', async () => {
        const db = await liveDatabase();
        await db.exec(liveDefinition().replace('$function$\n', '$function$\n-- drift\n'));
        expect(md5Of(await definitionOf(db))).not.toBe(PINNED_MD5);
        await expect(db.exec(migration)).rejects.toThrow('PAID_COVERAGE_POLICY_DRIFT');
        await db.exec('ROLLBACK');
        await db.close();
    });

    it('raises PAID_COVERAGE_POLICY_DRIFT when the function is missing', async () => {
        const db = await liveDatabase();
        await db.exec('DROP FUNCTION public.pin_original_paid_relationship_coverage_policy()');
        await expect(db.exec(migration)).rejects.toThrow('PAID_COVERAGE_POLICY_DRIFT');
        await db.exec('ROLLBACK');
        await db.close();
    });

    it('rejects a definition with a duplicated assignment', async () => {
        // The changed text no longer hashes to the pin, so the pin fires before the match counts.
        const db = await liveDatabase();
        await db.exec(
            liveDefinition().replace(OLD_ASSIGNMENT, `${OLD_ASSIGNMENT}\n            ${OLD_ASSIGNMENT}`)
        );
        await expect(db.exec(migration)).rejects.toThrow('PAID_COVERAGE_POLICY_DRIFT');
        await db.exec('ROLLBACK');
        await db.close();
    });

    it('runs unchanged inside the $mig$ / $dryrun$ rehearsal wrapper and rolls back', async () => {
        const db = await liveDatabase();
        const wrapped =
            'DO $dryrun$ BEGIN EXECUTE $mig$' +
            doStatement +
            "$mig$; RAISE EXCEPTION 'COVERAGE_UNIFY_REHEARSAL_OK'; END $dryrun$;";
        await expect(db.exec(wrapped)).rejects.toThrow('COVERAGE_UNIFY_REHEARSAL_OK');
        expect(md5Of(await definitionOf(db))).toBe(PINNED_MD5);
        await db.close();
    });

    it('the patched trigger keeps the old policy in the UPDATE branch and pins the new one on insert', async () => {
        const db = await liveDatabase();
        await db.exec(migration);
        const definition = await definitionOf(db);
        const updateBranch = definition.slice(0, definition.indexOf('NEW.relationship_coverage_policy := NULL;'));
        const insertBranch = definition.slice(definition.indexOf('NEW.relationship_coverage_policy := NULL;'));
        expect(countOccurrences(updateBranch, OLD_POLICY)).toBe(2);
        expect(updateBranch).not.toContain('allow_missing_10_or_5pct_v1');
        expect(countOccurrences(insertBranch, NEW_ASSIGNMENT)).toBe(1);
        expect(insertBranch).not.toContain(OLD_POLICY);
        await db.close();
    });
});
