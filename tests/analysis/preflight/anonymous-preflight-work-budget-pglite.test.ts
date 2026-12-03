import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const sql = (name: string) => readFileSync(new URL('../../../supabase/migrations/' + name, import.meta.url), 'utf8');
const ip = 'a'.repeat(64);
const device = 'b'.repeat(64);
const otherDevice = 'c'.repeat(64);
const target = 'd'.repeat(64);
const claim = 'e'.repeat(64);
const principal = 'f'.repeat(64);
let db: PGlite;

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE SCHEMA extensions;
        CREATE FUNCTION extensions.gen_random_uuid() RETURNS uuid LANGUAGE sql AS
            $$ SELECT pg_catalog.gen_random_uuid() $$;
        CREATE TABLE analysis_preflight_failures(error_code text NOT NULL);
        CREATE TABLE analysis_anonymous_preflight_attempts(
            ip_hash varchar, device_hash varchar, target_input_hash varchar, preflight_id uuid,
            occurred_at timestamptz DEFAULT clock_timestamp()
        );
        CREATE TABLE landing_leads(source_preflight_id uuid, input_context text, anonymous_principal_hash varchar);
        CREATE TABLE analysis_preflights(
            id uuid PRIMARY KEY, user_id uuid, idempotency_key varchar, target_instagram_id text,
            status text, exclusion_decision text, access_mode text, launch_status_snapshot jsonb,
            plan_catalog_snapshot jsonb, pricing_version varchar, pricing_snapshot jsonb,
            policy_versions_snapshot jsonb, created_at timestamptz, expires_at timestamptz,
            claim_token_hash varchar, claim_expires_at timestamptz, target_input_hash varchar,
            provider_selector text, lease_token uuid, lease_expires_at timestamptz, updated_at timestamptz
        );
        CREATE UNIQUE INDEX anon_active_key ON analysis_preflights(idempotency_key)
            WHERE user_id IS NULL AND status IN ('pending','processing','ready','blocked');
    `);
    for (const name of ['launch', 'plan_catalog', 'pricing', 'policy_versions']) {
        await db.exec(`CREATE FUNCTION analysis_v2_valid_${name}_snapshot(jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`);
    }
    await db.exec(sql('20260806075731_anchor_anonymous_preflight_created_at.sql'));
    await db.exec(sql('20261202090000_charge_anonymous_preflight_work_once.sql'));
});
beforeEach(async () => {
    await db.exec('TRUNCATE analysis_preflights,analysis_anonymous_preflight_attempts,landing_leads');
});
afterAll(async () => { await db?.close(); });

async function admit(key: string, options: {
    hash?: string; fromDevice?: string; newClaim?: string; daily?: number; callerPrincipal?: string;
} = {}) {
    const result = await db.query<{ preflight_id: string; created: boolean }>(`
        SELECT * FROM create_budgeted_anonymous_analysis_v2_preflight(
            'test.target',$1,$2,$3,now()+interval '5 minutes','{}','{}','p1','{}','{}',$4,$5,$6,$7
        )
    `, [options.hash ?? target, key, options.newClaim ?? claim, ip, options.fromDevice ?? device,
        options.daily ?? 300, options.callerPrincipal ?? principal]);
    return result.rows[0];
}

async function legacy(hash: string, fromDevice = device, daily = 300) {
    const res = await db.query<{ allowed: boolean; reason: string; daily_count: number }>(
        'SELECT * FROM reserve_anonymous_preflight_budget($1,$2,$3,$4)', [ip, fromDevice, hash, daily],
    );
    return res.rows[0];
}

describe('anonymous fresh-work quota', () => {
    it('handles the pre-rollout five-attempt history immediately and bills new keys independently', async () => {
        // Older deployments wrote successful attempts with no preflight_id.
        await db.query(`INSERT INTO analysis_anonymous_preflight_attempts(ip_hash,device_hash,target_input_hash)
            SELECT $1,$2,$3 FROM generate_series(1,5)`, [ip,device,target]);
        const first = await admit('new-request-00000001');
        const next = await admit('new-request-00000002');
        expect(first.created && next.created).toBe(true);
        expect(first.preflight_id).not.toBe(next.preflight_id);
        expect((await legacy(target)).daily_count).toBe(8);
    });

    it('replays an identical key even at daily cap, and rolls back denied fresh rows or stolen claim rotations', async () => {
        const key = 'new-request-00000001';
        const first = await admit(key, { daily: 1 });
        expect(await admit(key, { daily: 1 })).toMatchObject({ preflight_id: first.preflight_id, created: false });
        await expect(admit(key, { fromDevice: otherDevice, newClaim: '1'.repeat(64) }))
            .rejects.toThrow('ANONYMOUS_PREFLIGHT_IDEMPOTENCY_CONFLICT');
        await expect(admit(key, { hash: '1'.repeat(64) })).rejects.toThrow('ANONYMOUS_PREFLIGHT_IDEMPOTENCY_CONFLICT');
        await expect(admit('new-request-00000002', { daily: 1 })).rejects.toThrow('ANONYMOUS_PREFLIGHT_BUDGET_DAILY_CAP');
        expect((await db.query('SELECT claim_token_hash FROM analysis_preflights')).rows).toEqual([{ claim_token_hash: claim }]);
        expect((await db.query('SELECT count(*)::int AS n FROM analysis_anonymous_preflight_attempts')).rows).toEqual([{ n: 1 }]);
    });

    it('keeps the mixed-release lookup scoped to the submitting browser even on a shared IP', async () => {
        const key = 'new-request-00000001';
        const first = await admit(key);
        await db.exec('UPDATE analysis_anonymous_preflight_attempts SET preflight_id = NULL');
        await db.query("INSERT INTO landing_leads VALUES ($1,'target',$2)", [first.preflight_id, principal]);
        await expect(admit(key, { fromDevice: otherDevice, callerPrincipal: 'a'.repeat(64) }))
            .rejects.toThrow('ANONYMOUS_PREFLIGHT_IDEMPOTENCY_CONFLICT');
        expect((await admit(key)).preflight_id).toBe(first.preflight_id);
        const separate = await admit('new-request-00000002', { fromDevice: otherDevice, callerPrincipal: 'a'.repeat(64) });
        expect(separate.preflight_id).not.toBe(first.preflight_id);
    });

    it('keeps five distinct submissions across an IP or device and does not reuse another device’s target history', async () => {
        for (const digit of ['1','2','3','4','5']) expect((await legacy(digit.repeat(64))).allowed).toBe(true);
        expect(await legacy('6'.repeat(64))).toMatchObject({ allowed: false, reason: 'rate_limited' });
        await expect(admit('new-request-00000001', { hash: '6'.repeat(64) })).rejects.toThrow('ANONYMOUS_PREFLIGHT_BUDGET_ACTOR_TARGETS');
        await expect(admit('new-request-00000002', { hash: '1'.repeat(64), fromDevice: otherDevice }))
            .rejects.toThrow('ANONYMOUS_PREFLIGHT_BUDGET_ACTOR_TARGETS');
        expect((await legacy('1'.repeat(64))).allowed).toBe(true);
        await db.exec("UPDATE analysis_anonymous_preflight_attempts SET occurred_at = now()-interval '11 minutes'");
        expect((await legacy('6'.repeat(64))).allowed).toBe(true);
    });

    it('caps fresh same-device/target admissions at 20 and preserves the old client reason vocabulary', async () => {
        const first = await admit('new-request-00000001');
        for (let n = 1; n < 20; n++) expect((await legacy(target)).allowed).toBe(true);
        await expect(admit('new-request-00000002')).rejects.toThrow('ANONYMOUS_PREFLIGHT_BUDGET_REPEAT_CAP');
        expect(await legacy(target)).toMatchObject({ allowed: false, reason: 'rate_limited', daily_count: 20 });
        expect((await admit('new-request-00000001')).preflight_id).toBe(first.preflight_id);
        expect((await legacy(target, device, 20)).reason).toBe('daily_cap');
    });

    it('allows only service-role callers to invoke the new trusted transaction', async () => {
        const signature = 'create_budgeted_anonymous_analysis_v2_preflight(text,varchar,varchar,varchar,timestamptz,jsonb,jsonb,varchar,jsonb,jsonb,varchar,varchar,integer,varchar)';
        for (const role of ['anon', 'authenticated', 'service_role']) {
            expect((await db.query('SELECT has_function_privilege($1,$2,\'EXECUTE\') AS can_exec', [role, signature])).rows)
                .toEqual([{ can_exec: role === 'service_role' }]);
            expect((await db.query("SELECT has_function_privilege($1, 'reserve_anonymous_preflight_work_budget(varchar,varchar,varchar,integer,uuid)', 'EXECUTE') AS can_exec", [role])).rows)
                .toEqual([{ can_exec: false }]);
        }
    });
});
