import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const migration = readFileSync(
    new URL(
        '../../../supabase/migrations/20261207060000_complete_fresh_admission_from_recent_preflight.sql',
        import.meta.url
    ),
    'utf8'
);

const PREFLIGHT = '00000000-0000-4000-8000-000000000001';
const CLAIM = '00000000-0000-4000-8000-000000000002';
let db: PGlite;

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE public.analysis_preflights (
            id UUID PRIMARY KEY,
            admission_generation INTEGER,
            admission_status TEXT,
            admission_claim_token UUID,
            status TEXT,
            access_mode TEXT,
            analysis_entry_channel TEXT,
            ready_at TIMESTAMPTZ,
            target_is_private BOOLEAN,
            target_instagram_id TEXT,
            target_followers_count INTEGER,
            target_following_count INTEGER
        );
        CREATE TABLE public.analysis_preflight_provider_runs (
            preflight_id UUID NOT NULL,
            operation_key TEXT NOT NULL
        );
        CREATE TABLE public.completed_calls (args JSONB NOT NULL);
        -- Stand-in for the live fence: record what the wrapper forwards.
        CREATE FUNCTION public.complete_analysis_v2_preflight_admission(
            p_preflight_id UUID, p_admission_generation INTEGER, p_claim_token UUID,
            p_target_instagram_id TEXT, p_target_followers_count INTEGER,
            p_target_following_count INTEGER, p_target_is_private BOOLEAN
        ) RETURNS TABLE(admission_status TEXT, admission_error_code TEXT)
        LANGUAGE plpgsql AS $$
        BEGIN
            INSERT INTO public.completed_calls VALUES (pg_catalog.jsonb_build_array(
                p_preflight_id, p_admission_generation, p_claim_token, p_target_instagram_id,
                p_target_followers_count, p_target_following_count, p_target_is_private));
            RETURN QUERY SELECT 'ready'::TEXT, NULL::TEXT;
        END;
        $$;
    `);
    await db.exec(migration);
});

afterAll(async () => {
    await db.close();
});

beforeEach(async () => {
    await db.exec(`
        TRUNCATE public.analysis_preflights, public.analysis_preflight_provider_runs, public.completed_calls;
        INSERT INTO public.analysis_preflights VALUES (
            '${PREFLIGHT}', 2, 'processing', '${CLAIM}', 'ready', 'production', 'standard',
            now() - interval '60 seconds', FALSE, 'target.account', 620, 710
        );
    `);
});

async function reuse(maxAge = 600, claim = CLAIM) {
    const result = await db.query<{ admission_status: string }>(
        `SELECT * FROM public.complete_analysis_v2_preflight_admission_from_recent_preflight_v1($1, 2, $2, $3)`,
        [PREFLIGHT, claim, maxAge]
    );
    const calls = await db.query<{ args: unknown[] }>('SELECT args FROM public.completed_calls');
    return { rows: result.rows, calls: calls.rows.map(row => row.args) };
}

describe('complete fresh admission from a recent preflight', () => {
    it('forwards the stored counts of a recent public production preflight to the live fence', async () => {
        const { rows, calls } = await reuse();
        expect(rows).toEqual([{ admission_status: 'ready', admission_error_code: null }]);
        expect(calls).toEqual([[PREFLIGHT, 2, CLAIM, 'target.account', 620, 710, false]]);
    });

    it.each([
        ['finished before the window', `ready_at = now() - interval '601 seconds'`],
        ['has no finish time', 'ready_at = NULL'],
        ['finished in the future', `ready_at = now() + interval '1 minute'`],
        ['has a private target', 'target_is_private = TRUE'],
        ['has an unknown privacy flag', 'target_is_private = NULL'],
        ['is a test entitlement', `access_mode = 'test_entitlement'`],
        ['came through the beta channel', `analysis_entry_channel = 'betatest'`],
        ['is not ready', `status = 'consumed'`],
        ['is not being admitted', `admission_status = 'pending'`],
        ['has no stored counts', 'target_following_count = NULL'],
    ])('declines a preflight that %s', async (_label, mutation) => {
        await db.exec(`UPDATE public.analysis_preflights SET ${mutation}`);
        expect(await reuse()).toEqual({ rows: [], calls: [] });
    });

    it('declines once this generation has its own provider run, or for another claim', async () => {
        await db.exec(`INSERT INTO public.analysis_preflight_provider_runs
            VALUES ('${PREFLIGHT}', 'target-profile-fresh-admission:g1')`);
        expect((await reuse()).calls).toHaveLength(1);
        await db.exec(`TRUNCATE public.completed_calls;
            INSERT INTO public.analysis_preflight_provider_runs
            VALUES ('${PREFLIGHT}', 'target-profile-fresh-admission:g2')`);
        expect(await reuse()).toEqual({ rows: [], calls: [] });
        await db.exec('TRUNCATE public.analysis_preflight_provider_runs');
        expect(await reuse(600, '00000000-0000-4000-8000-000000000009')).toEqual({ rows: [], calls: [] });
    });

    it('bounds the window and exposes the function to the service role only', async () => {
        for (const maxAge of [0, 901]) {
            await expect(reuse(maxAge)).rejects.toThrow('ANALYSIS_V2_FRESH_ADMISSION_INVALID_INPUT');
        }
        const grants = await db.query<{ role: string; allowed: boolean }>(`
            SELECT role, pg_catalog.has_function_privilege(role,
                'public.complete_analysis_v2_preflight_admission_from_recent_preflight_v1(uuid,integer,uuid,integer)',
                'EXECUTE') AS allowed
            FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS role
        `);
        expect(grants.rows).toEqual([
            { role: 'anon', allowed: false },
            { role: 'authenticated', allowed: false },
            { role: 'service_role', allowed: true },
        ]);
    });
});
