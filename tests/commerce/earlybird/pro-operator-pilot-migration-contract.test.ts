import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The single-use operator pilot (owner test checkout) covers Pro as well as Plus.
// 2026-12-16: the owner's 0 KRW Pro coupon test raised PAID_RESULT_EMAIL_CAPTURE_UNAVAILABLE
// because the finalizer consumed the pilot only for plan_id='plus'.

const migration = readFileSync(
    new URL('../../../supabase/migrations/20261216120000_pro_operator_paid_checkout_pilot.sql', import.meta.url),
    'utf8'
);
const doBlock = migration.match(/DO \$pro_operator_pilot\$[\s\S]*\$pro_operator_pilot\$;/)?.[0] ?? '';
const liveDir = new URL('../../../.superpowers/sdd/pro-operator-pilot/live/', import.meta.url);
const liveFile = (name: string) => new URL(`${name}.sql`, liveDir);
const hasLive = existsSync(liveFile('finalize_paid_analysis_with_result_email_v1'))
    && existsSync(liveFile('pin_original_paid_relationship_coverage_policy'));

const PATCHES = [
    {
        name: 'finalize_paid_analysis_with_result_email_v1',
        md5: '6f019eaecc33fe170304ab389304f805',
        oldText: "WHERE o.id=payment.order_id AND o.plan_id='plus' AND o.disclosure_version='earlybird-auto-email-v4'",
        newText: "WHERE o.id=payment.order_id AND o.plan_id IN ('plus','pro') AND o.disclosure_version='earlybird-auto-email-v4'",
    },
    {
        name: 'pin_original_paid_relationship_coverage_policy',
        md5: '0201847595bc35972d7befeeebf26ac3',
        oldText: '             AND NOT paid.operator_paid_checkout_pilot\n             AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw',
        newText: "             AND (NOT paid.operator_paid_checkout_pilot OR paid.plan_id = 'pro')\n             AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw",
    },
] as const;

const count = (text: string, needle: string) => text.split(needle).length - 1;
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

describe('Pro operator pilot migration', () => {
    it('is one guarded transaction outside the rehearsal tags', () => {
        expect(migration.startsWith("BEGIN;\nSET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '120s';\n")).toBe(true);
        expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
        expect(doBlock).not.toBe('');
        expect(migration).not.toMatch(/\$mig\$|\$dryrun\$|\$q\$|\$function\$/);
    });

    it('raises already-applied first, then drift, before changing anything', () => {
        const applied = doBlock.indexOf("RAISE EXCEPTION 'PRO_OPERATOR_PILOT_ALREADY_APPLIED'");
        const firstDrift = doBlock.indexOf("RAISE EXCEPTION 'PRO_OPERATOR_PILOT_DRIFT'");
        const execute = doBlock.indexOf('EXECUTE v_patched');
        const alter = doBlock.indexOf('ALTER TABLE public.earlybird_orders');
        expect(applied).toBeGreaterThan(-1);
        expect(applied).toBeLessThan(firstDrift);
        expect(firstDrift).toBeLessThan(execute);
        expect(execute).toBeLessThan(alter);
    });

    it('pins both functions and replaces exactly one text in each', () => {
        for (const patch of PATCHES) {
            expect(migration).toContain(patch.md5);
            expect(migration).toContain(patch.oldText);
            expect(migration).toContain(patch.newText);
        }
        expect(doBlock).toMatch(/IS DISTINCT FROM 1 THEN/);
    });

    it('compares both live CHECK definitions exactly and widens them only for Pro', () => {
        expect(migration).toContain("$c1$CHECK (((NOT operator_paid_checkout_pilot) OR ((plan_id = 'plus'::text) AND ((disclosure_version)::text = 'earlybird-auto-email-v4'::text))))$c1$");
        expect(migration).toContain('$c2$CHECK (((NOT operator_paid_checkout_pilot) OR ((NOT (expected_amount_krw IS DISTINCT FROM 10900)) AND (actual_amount_krw IS NOT NULL) AND (actual_amount_krw = ANY (ARRAY[0, 10900])))))$c2$');
        expect(migration).toContain("OR (plan_id IN ('plus', 'pro') AND disclosure_version = 'earlybird-auto-email-v4')");
        expect(migration).toContain("(plan_id = 'plus' AND expected_amount_krw = 10900 AND actual_amount_krw IN (0, 10900))");
        expect(migration).toContain("OR (plan_id = 'pro' AND expected_amount_krw = 14900 AND actual_amount_krw IN (0, 14900))");
    });

    it.skipIf(!hasLive)('applies to the saved live definitions with exactly one match each', () => {
        for (const patch of PATCHES) {
            const live = readFileSync(liveFile(patch.name), 'utf8');
            expect(md5(live)).toBe(patch.md5);
            expect(count(live, patch.oldText)).toBe(1);
            const patched = live.replace(patch.oldText, patch.newText);
            expect(count(patched, patch.newText)).toBe(1);
            expect(patched.replace(patch.newText, patch.oldText)).toBe(live);
        }
    });
});
