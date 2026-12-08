import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const migrations = [
    '20261123120000_create_cherry_service.sql', '20261123200000_add_namchin_reservation_variant.sql',
    '20261125120000_add_namchin_reservation_source.sql', '20261127200000_allow_namchin_reservation_ex_variant.sql',
    '20261129120000_allow_namchin_reservation_ig_source.sql', '20261129140000_add_cherry_subscription_attribution.sql',
    '20261201200000_cherry_open_preanalysis.sql', '20261208223000_cherry_too_large_alert_requests.sql',
].map(name => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
const relationshipLimit = readFileSync(new URL('../../supabase/migrations/20261209042000_cherry_relationship_limit_2000.sql', import.meta.url), 'utf8');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
let db: PGlite;

async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
    return (await db.query<T>(sql, params)).rows[0];
}
const request = (user: string, check: string) =>
    one<{ value: { outcome: string; created?: boolean } }>('select public.cherry_request_private_support($1, $2) as value', [user, check])
        .then(row => row.value);
const count = async (user?: string) => (await one<{ n: number }>(
    `select count(*)::int as n from public.cherry_private_requests ${user ? 'where user_id = $1' : ''}`, user ? [user] : [])).n;

async function check(input: { result?: string; owner?: string | null; expired?: boolean; username?: string } = {}): Promise<string> {
    const row = await one<{ id: string }>(`
        insert into public.cherry_target_checks (user_id, username, status, result_code, instagram_id, followers_count, following_count, expires_at)
        values ($1, $2, 'done', $3, '9001', 286, 301, now() + ($4::text)::interval) returning id`,
    [input.owner ?? null, input.username ?? 'private_target', input.result ?? 'private', input.expired ? '-1 minute' : '2 hours']);
    return row.id;
}

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        create role anon nologin; create role authenticated nologin; create role service_role nologin;
        create table public.users (
            id uuid primary key, email text, provider text, lifecycle text not null default 'active',
            phone_number_normalized text, phone_number_verification_source text
        );
        create table public.analysis_requests (id uuid primary key default gen_random_uuid(), user_id uuid);
        create table public.analysis_preflights (id uuid primary key default gen_random_uuid(), user_id uuid);
        create table public.earlybird_orders (id uuid primary key default gen_random_uuid(), user_id uuid);
        create table public.namchin_launch_reservations (
            email text primary key, phone text not null unique, consented_at timestamptz not null default now()
        );
    `);
    for (const sql of [...migrations, relationshipLimit]) await db.exec(sql);
}, 60_000);
afterAll(async () => db.close());

beforeEach(async () => {
    await db.exec(`
        truncate public.cherry_private_requests, public.cherry_target_checks, public.users cascade;
        insert into public.users (id, email, provider) values
            ('${USER}', 'me@example.com', 'kakao'), ('${OTHER}', 'other@example.com', 'kakao');
    `);
});

describe('cherry private-account support requests', () => {
    it('keeps one request per member and account, however often it is sent', async () => {
        const id = await check();
        expect(await request(USER, id)).toEqual({ outcome: 'requested', created: true });
        expect(await request(USER, id)).toEqual({ outcome: 'requested', created: false });
        expect(await request(USER, await check())).toEqual({ outcome: 'requested', created: false });
        expect(await count(USER)).toBe(1);
        expect(await request(OTHER, id)).toEqual({ outcome: 'requested', created: true });
        expect(await count()).toBe(2);
        const row = await one<{ username: string; instagram_id: string; target_check_id: string }>(
            'select username, instagram_id, target_check_id from public.cherry_private_requests where user_id = $1', [USER]);
        expect(row).toEqual({ username: 'private_target', instagram_id: '9001', target_check_id: id });
    });

    it('takes a too-large lookup too and records which limit the account hit', async () => {
        expect(await request(USER, await check())).toEqual({ outcome: 'requested', created: true });
        expect(await request(USER, await check({ result: 'too_large', username: 'big_target' }))).toEqual({ outcome: 'requested', created: true });
        const rows = await db.query<{ username: string; reason: string }>(
            'select username, reason from public.cherry_private_requests where user_id = $1 order by username', [USER]);
        expect(rows.rows).toEqual([{ username: 'big_target', reason: 'too_large' }, { username: 'private_target', reason: 'private' }]);
        await expect(db.query(`update public.cherry_private_requests set reason = 'ok' where user_id = $1`, [USER])).rejects.toThrow();
    });

    it('accepts only a live private lookup the member may see', async () => {
        expect(await request(USER, await check({ result: 'ok' }))).toEqual({ outcome: 'not_found' });
        expect(await request(USER, await check({ expired: true }))).toEqual({ outcome: 'not_found' });
        expect(await request(USER, await check({ owner: OTHER }))).toEqual({ outcome: 'not_found' });
        expect(await request(USER, '33333333-3333-4333-8333-333333333333')).toEqual({ outcome: 'not_found' });
        expect(await request(USER, await check({ owner: USER }))).toEqual({ outcome: 'requested', created: true });
        expect(await count()).toBe(1);
    });

    it('forgets only the leaving member', async () => {
        const id = await check();
        await request(USER, id);
        await request(OTHER, id);
        await db.query('select public.cherry_forget_private_requests($1)', [USER]);
        expect(await count(USER)).toBe(0);
        expect(await count(OTHER)).toBe(1);
    });

    it('stores an analysis only as an object, and the browser roles cannot reach the new objects', async () => {
        const id = await check({ result: 'ok' });
        await db.query(`update public.cherry_target_checks set analysis = '{"headline":"h","points":[]}' where id = $1`, [id]);
        await expect(db.query(`update public.cherry_target_checks set analysis = '[1]' where id = $1`, [id])).rejects.toThrow();
        const grants = await db.query<{ grantee: string }>(`
            select grantee from information_schema.role_table_grants where table_name = 'cherry_private_requests'
            union select grantee from information_schema.routine_privileges
            where routine_name in ('cherry_request_private_support', 'cherry_forget_private_requests')`);
        expect(new Set(grants.rows.map(row => row.grantee))).not.toContain('anon');
        expect(new Set(grants.rows.map(row => row.grantee))).not.toContain('authenticated');
        expect(new Set(grants.rows.map(row => row.grantee))).toContain('service_role');
    });
});

describe('cherry relationship limit', () => {
    const limits = async () => Object.fromEntries((await db.query<{ username: string; relationship_limit: number | null }>(
        'select username, relationship_limit from public.cherry_target_checks')).rows.map(row => [row.username, row.relationship_limit]));
    const setting = async () => (await one<{ value: number }>('select max_relationships as value from public.cherry_settings')).value;

    it('marks lookups judged so far with 1,500, raises the setting to 2,000, and changes nothing when run again', async () => {
        await check({ result: 'too_large', username: 'judged_big' });
        await check({ result: 'ok', username: 'judged_ok' });
        await db.query(`insert into public.cherry_target_checks (username) values ('still_waiting')`);
        await db.query(`insert into public.cherry_target_checks (username, status, result_code) values ('never_found', 'done', 'not_found')`);
        await db.exec(`update public.cherry_target_checks set relationship_limit = null; update public.cherry_settings set max_relationships = 1500;`);

        await db.exec(relationshipLimit);
        expect(await limits()).toEqual({ judged_big: 1500, judged_ok: 1500, still_waiting: null, never_found: null });
        expect(await setting()).toBe(2000);

        // A lookup judged after the change keeps the limit the worker wrote; a second run leaves everything as it is.
        await db.query(`insert into public.cherry_target_checks (username, status, result_code, followers_count, following_count, relationship_limit)
            values ('judged_later', 'done', 'ok', 1500, 499, 2000)`);
        await db.exec(relationshipLimit);
        expect(await limits()).toEqual({ judged_big: 1500, judged_ok: 1500, still_waiting: null, never_found: null, judged_later: 2000 });
        expect(await setting()).toBe(2000);
        const constraints = await one<{ n: number }>(`select count(*)::int as n from pg_catalog.pg_constraint
            where conrelid = 'public.cherry_target_checks'::regclass and conname = 'cherry_target_checks_relationship_limit_check'`);
        expect(constraints.n).toBe(1);
    });

    it('keeps the limit within the setting\'s range and the table closed to browser roles', async () => {
        const id = await check({ result: 'ok' });
        for (const bad of [99, 5001]) {
            await expect(db.query('update public.cherry_target_checks set relationship_limit = $2 where id = $1', [id, bad])).rejects.toThrow();
        }
        await db.query('update public.cherry_target_checks set relationship_limit = 2000 where id = $1', [id]);
        const table = await one<{ rls: boolean }>(`select relrowsecurity as rls from pg_catalog.pg_class where oid = 'public.cherry_target_checks'::regclass`);
        expect(table.rls).toBe(true);
        const grants = await db.query<{ grantee: string }>(
            `select distinct grantee from information_schema.role_table_grants where table_name = 'cherry_target_checks'`);
        expect(new Set(grants.rows.map(row => row.grantee))).not.toContain('anon');
        expect(new Set(grants.rows.map(row => row.grantee))).not.toContain('authenticated');
    });
});
