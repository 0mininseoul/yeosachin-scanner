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

// Operator pilot orders get the customer's per-order analysis pins (2026-12-16: the owner's
// Pro coupon test ran with all six request-insert pins off).
const pinsMigration = readFileSync(
    new URL('../../../supabase/migrations/20261216140000_operator_pilot_customer_analysis_pins.sql', import.meta.url),
    'utf8'
);
const pinsDoBlock = pinsMigration.match(/DO \$operator_pilot_pins\$[\s\S]*\$operator_pilot_pins\$;/)?.[0] ?? '';
const pinsLiveFile = (name: string) => new URL(`pilot-pins/${name}.sql`, liveDir);
const hasPinsLive = existsSync(pinsLiveFile('pin_original_paid_public_display_name_triage'))
    && existsSync(pinsLiveFile('pin_original_paid_relationship_coverage_policy'));

const PIN_REMOVALS = [
    {
        name: 'pin_original_paid_public_display_name_triage',
        md5: '00b6332d235fc6d1cd7c8b5fa6035ae5',
        lines: [
            { tag: 'l14', text: '\n              AND NOT paid.operator_paid_checkout_pilot', count: 5 },
            { tag: 'l10', text: '\n          AND NOT paid.operator_paid_checkout_pilot', count: 1 },
        ],
    },
    {
        name: 'pin_original_paid_relationship_coverage_policy',
        md5: '54f2352747b5f7e96d4a550b3a91232c',
        lines: [
            { tag: 'l13', text: "\n             AND (NOT paid.operator_paid_checkout_pilot OR paid.plan_id = 'pro')", count: 1 },
        ],
    },
] as const;

describe('operator pilot customer analysis pins migration', () => {
    it('is one guarded transaction', () => {
        expect(pinsMigration.startsWith("BEGIN;\nSET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '120s';\n")).toBe(true);
        expect(pinsMigration.trimEnd().endsWith('COMMIT;')).toBe(true);
        expect(pinsDoBlock).not.toBe('');
        expect(pinsMigration).not.toMatch(/\$mig\$|\$dryrun\$|\$q\$|\$function\$/);
    });

    it('raises already-applied before drift, and checks each function before replacing it', () => {
        const applied = pinsDoBlock.indexOf("RAISE EXCEPTION 'OPERATOR_PILOT_PINS_ALREADY_APPLIED'");
        const drifts = [...pinsDoBlock.matchAll(/RAISE EXCEPTION 'OPERATOR_PILOT_PINS_DRIFT'/g)].map((m) => m.index ?? -1);
        const executes = [...pinsDoBlock.matchAll(/EXECUTE v_patched;/g)].map((m) => m.index ?? -1);
        expect(applied).toBeGreaterThan(-1);
        expect(drifts).toHaveLength(3);
        expect(executes).toHaveLength(2);
        expect(applied).toBeLessThan(drifts[0]);
        // triage pin: md5/count check and leftover check, then replace; coverage pin: check, then replace
        expect(drifts[1]).toBeLessThan(executes[0]);
        expect(executes[0]).toBeLessThan(drifts[2]);
        expect(drifts[2]).toBeLessThan(executes[1]);
    });

    it('pins both md5s and every removed line with its expected count', () => {
        for (const fn of PIN_REMOVALS) {
            expect(pinsMigration).toContain(fn.md5);
            for (const line of fn.lines) {
                // each removed line is counted against its own expected number
                expect(pinsMigration).toContain(`$${line.tag}$${line.text}$${line.tag}$) IS DISTINCT FROM ${line.count}`);
            }
        }
        expect(pinsMigration).toMatch(/length\('operator_paid_checkout_pilot'\) IS DISTINCT FROM 6/);
    });

    it.skipIf(!hasPinsLive)('removes every pilot exclusion from the saved live definitions and nothing else', () => {
        for (const fn of PIN_REMOVALS) {
            const live = readFileSync(pinsLiveFile(fn.name), 'utf8');
            expect(md5(live)).toBe(fn.md5);
            let patched = live;
            for (const line of fn.lines) {
                expect(count(live, line.text)).toBe(line.count);
                patched = patched.split(line.text).join('');
            }
            expect(patched).not.toContain('operator_paid_checkout_pilot');
            const removed = fn.lines.reduce((sum, line) => sum + line.text.length * line.count, 0);
            expect(live.length - patched.length).toBe(removed);
        }
    });
});
