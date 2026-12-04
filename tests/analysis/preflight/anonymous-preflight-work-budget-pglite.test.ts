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
const owner = '00000000-0000-4000-8000-000000000001';
const dailyQuotaMigration = '20261205030000_cap_free_preflight_to_ten_per_seoul_day.sql';
let db: PGlite;

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE SCHEMA extensions;
        CREATE FUNCTION extensions.gen_random_uuid() RETURNS uuid LANGUAGE sql AS
            $$ SELECT pg_catalog.gen_random_uuid() $$;
        CREATE TABLE analysis_preflight_failures(error_code text NOT NULL);
        CREATE TABLE users(id uuid PRIMARY KEY);
        INSERT INTO users VALUES ('${owner}');
        CREATE TABLE analysis_anonymous_preflight_attempts(
            ip_hash varchar, device_hash varchar, target_input_hash varchar, preflight_id uuid,
            occurred_at timestamptz DEFAULT clock_timestamp()
        );
        CREATE TABLE landing_leads(source_preflight_id uuid, input_context text, anonymous_principal_hash varchar, auth_user_id uuid);
        CREATE TABLE analysis_preflights(
            id uuid PRIMARY KEY, user_id uuid, idempotency_key varchar, target_instagram_id text,
            status text, exclusion_decision text, access_mode text, analysis_entry_channel text DEFAULT 'standard', launch_status_snapshot jsonb,
            plan_catalog_snapshot jsonb, pricing_version varchar, pricing_snapshot jsonb,
            policy_versions_snapshot jsonb, created_at timestamptz, expires_at timestamptz,
            claim_token_hash varchar, claim_expires_at timestamptz, target_input_hash varchar,
            provider_selector text, lease_token uuid, lease_expires_at timestamptz, updated_at timestamptz
        );
        CREATE FUNCTION create_or_replay_analysis_v2_preflight_with_target_hash(
            uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb,text
        ) RETURNS TABLE(preflight_id uuid, created boolean, preflight_status text, expires_at timestamptz)
        LANGUAGE plpgsql AS $stub$
        DECLARE existing uuid;
        BEGIN
            PERFORM 1 FROM public.users WHERE users.id=$1 FOR UPDATE;
            SELECT p.id INTO existing FROM public.analysis_preflights p WHERE p.user_id=$1 AND p.idempotency_key=$5;
            IF FOUND THEN RETURN QUERY SELECT existing,false,'pending'::text,now()+interval '30 minutes'; RETURN; END IF;
            existing := gen_random_uuid();
            INSERT INTO public.analysis_preflights(id,user_id,idempotency_key,target_instagram_id,created_at,access_mode,provider_selector)
                VALUES(existing,$1,$5,$4,clock_timestamp(),$6,'selfhosted_auth');
            RETURN QUERY SELECT existing,true,'pending'::text,now()+interval '30 minutes';
        END
        $stub$;
        CREATE UNIQUE INDEX anon_active_key ON analysis_preflights(idempotency_key)
            WHERE user_id IS NULL AND status IN ('pending','processing','ready','blocked');
    `);
    for (const name of ['launch', 'plan_catalog', 'pricing', 'policy_versions']) {
        await db.exec(`CREATE FUNCTION analysis_v2_valid_${name}_snapshot(jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`);
    }
    await db.exec(sql('20260806075731_anchor_anonymous_preflight_created_at.sql'));
    await db.exec(sql('20261202090000_charge_anonymous_preflight_work_once.sql'));
    const retainedFreePreflight = '00000000-0000-4000-8000-000000000010';
    await db.query(`
        INSERT INTO analysis_preflights(id,user_id,access_mode,provider_selector,created_at)
        VALUES ($1,$2,'production','selfhosted_auth',clock_timestamp()),
               (gen_random_uuid(),$2,'production','selfhosted_auth',clock_timestamp());
    `, [retainedFreePreflight, owner]);
    await db.query(`
        INSERT INTO landing_leads(source_preflight_id,input_context,anonymous_principal_hash,auth_user_id)
        VALUES ($1,'target',$2,$3)
    `, [retainedFreePreflight, principal, owner]);
    await db.exec(sql(dailyQuotaMigration));
    expect((await db.query('SELECT preflight_id FROM analysis_preflight_signed_daily_attempts')).rows)
        .toEqual([{ preflight_id: retainedFreePreflight }]);
});
beforeEach(async () => {
    await db.exec('TRUNCATE analysis_preflights,analysis_anonymous_preflight_attempts,landing_leads');
    await db.exec('TRUNCATE analysis_preflight_signed_daily_attempts');
});
afterAll(async () => { await db?.close(); });

async function admit(key: string, options: {
    hash?: string; fromDevice?: string; newClaim?: string; daily?: number; callerPrincipal?: string; metered?: boolean; previousWeb?: boolean;
} = {}) {
    const result = await db.query<{ preflight_id: string; created: boolean }>(`
        SELECT * FROM ${options.metered ? 'create_daily_budgeted_anonymous_analysis_v2_preflight'
            : options.previousWeb ? 'create_budgeted_anonymous_analysis_v2_preflight'
            : 'create_unmetered_anonymous_preflight_20261205'}(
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
        await db.query("INSERT INTO landing_leads(source_preflight_id,input_context,anonymous_principal_hash) VALUES ($1,'target',$2)", [first.preflight_id, principal]);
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

async function signed(key: string, fromDevice = device) {
    return (await db.query<{ created: boolean }>(`
        SELECT * FROM create_daily_budgeted_analysis_v2_preflight(
            $1,'owner@example.test','google','test.target',$2,'production','{}','{}','p1','{}','{}',$3,$4
        )
    `, [owner, key, target, fromDevice])).rows[0];
}

describe('shared Seoul-day free preflight quota', () => {
    async function history(n: number, base = "clock_timestamp()") {
        await db.query(`INSERT INTO analysis_anonymous_preflight_attempts(ip_hash,device_hash,target_input_hash,occurred_at)
            SELECT $1,$2,$3,${base} FROM generate_series(1,$4)`, [ip,device,target,n]);
    }

    it('allows the tenth request after login, keeps replays free, and blocks an eleventh before or after logout', async () => {
        await history(8);
        await admit('anonymous-key-00001', { metered: true });
        expect(await signed('signed-key-00000001')).toMatchObject({ created: true });
        expect(await signed('signed-key-00000001')).toMatchObject({ created: false });
        expect(await admit('anonymous-key-00001', { metered: true })).toMatchObject({ created: false });
        await expect(signed('signed-key-00000002')).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
        await expect(signed('signed-key-00000003', otherDevice)).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
        await expect(admit('anonymous-key-00002', { metered: true })).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
        await expect(admit('anonymous-key-00003', { metered: true, daily: 1 })).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
        await expect(admit('anonymous-key-old-web', { previousWeb: true })).rejects.toThrow('ANONYMOUS_PREFLIGHT_BUDGET_DAILY_CAP');
        expect((await db.query('SELECT count(*)::int AS n FROM analysis_preflights')).rows).toEqual([{ n: 2 }]);
    });

    it('keeps both linked browsers under the same account usage in either submission order', async () => {
        await history(8);
        expect(await signed('signed-key-browser-a')).toMatchObject({ created: true });
        expect(await signed('signed-key-browser-b', otherDevice)).toMatchObject({ created: true });
        await expect(admit('anonymous-linked-a', { metered: true })).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
        await expect(admit('anonymous-linked-b', { fromDevice: otherDevice, metered: true })).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
    });

    it('resets at midnight in Seoul even when the database session uses UTC', async () => {
        await db.exec("SET TIME ZONE 'UTC'");
        const seoulMidnight = "(date_trunc('day', clock_timestamp() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')";
        await history(10, seoulMidnight + " - interval '1 second'");
        expect(await signed('signed-key-00000001')).toMatchObject({ created: true });
        await history(9);
        await expect(signed('signed-key-00000002')).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
    });

    it('counts old web admissions by owner during the cutover and leaves non-create paid writes outside the meter', async () => {
        await db.query(`
            INSERT INTO analysis_preflights(id,user_id,idempotency_key,access_mode,created_at)
            SELECT gen_random_uuid(),$1,'paid-rebind-' || seq,'production',clock_timestamp()
            FROM generate_series(1,10) seq
        `, [owner]);
        const legacySigned = (key: string) => db.query<{created: boolean}>(`
            SELECT * FROM create_or_replay_analysis_v2_preflight_with_target_hash(
                $1,'owner@example.test','google','test.target',$2,'production','{}','{}','p1','{}','{}',$3
            )
        `, [owner, key, target]);
        for (let i = 0; i < 9; i++) {
            expect((await legacySigned('legacy-signed-' + String(i).padStart(8,'0'))).rows[0]).toMatchObject({ created: true });
        }

        expect(await signed('signed-key-00000001')).toMatchObject({ created: true });
        expect((await legacySigned('legacy-signed-00000000')).rows[0]).toMatchObject({ created: false });
        await expect(legacySigned('legacy-signed-new-key')).rejects.toThrow('ANALYSIS_V2_PREFLIGHT_RATE_LIMITED');
        await expect(signed('signed-key-00000002')).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
    });

    it('carries the browser hash through the previous signed RPC during schema cache refresh', async () => {
        await history(9);
        await db.query("SELECT set_config('request.headers',$1,false)", [JSON.stringify({ 'x-preflight-quota-device': device })]);
        try {
            await db.query(`
                SELECT * FROM create_or_replay_analysis_v2_preflight_with_target_hash(
                    $1,'owner@example.test','google','test.target','old-signed-request','production','{}','{}','p1','{}','{}',$2
                )
            `, [owner, target]);
            await expect(admit('anonymous-after-old-rpc', { metered: true })).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
        } finally {
            await db.exec("RESET request.headers");
        }
    });

    it('keeps the signed-in account limit when the owner uses a second browser', async () => {
        for (let i = 0; i < 10; i++) expect(await signed('signed-key-' + String(i).padStart(8,'0'))).toMatchObject({ created: true });
        await expect(signed('signed-key-another-browser', otherDevice)).rejects.toThrow('PREFLIGHT_FREE_DAILY_CAP');
    });
});
