import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';

const migrationDirectory = new URL('../../../supabase/migrations/', import.meta.url);
const migration = (file: string): string => readFileSync(new URL(file, migrationDirectory), 'utf8');
const createLandingLeads = migration('20260719160000_add_landing_leads.sql');
const addInputContext = migration('20260725021500_add_landing_lead_input_context.sql');
const addJourneyContract = migration('20260909095950_add_landing_lead_journey_contract.sql');
const revokeLegacyInsertAfterRpcReady = migration(
    '20260909183850_revoke_legacy_landing_lead_insert_after_rpc_ready.sql',
);
const databases: PGlite[] = [];

async function createDatabase(): Promise<PGlite> {
    const db = await PGlite.create();
    databases.push(db);
    await db.exec(`
        CREATE ROLE anon NOLOGIN;
        CREATE ROLE authenticated NOLOGIN;
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
        CREATE SCHEMA extensions;
        CREATE FUNCTION extensions.gen_random_uuid()
        RETURNS UUID LANGUAGE sql VOLATILE
        AS $$ SELECT pg_catalog.gen_random_uuid() $$;
        CREATE TABLE public.users(
            id UUID PRIMARY KEY,
            lifecycle TEXT NOT NULL DEFAULT 'active'
        );
    `);
    await db.exec(createLandingLeads);
    await db.exec(addInputContext);
    await db.exec(addJourneyContract);
    return db;
}

async function withRole<T>(
    db: PGlite,
    role: 'anon' | 'authenticated' | 'service_role',
    operation: () => Promise<T>,
): Promise<T> {
    await db.exec(`SET ROLE ${role}`);
    try {
        return await operation();
    } finally {
        await db.exec('RESET ROLE');
    }
}

afterEach(async () => {
    await Promise.all(databases.splice(0).map(database => database.close()));
});

describe('landing lead journey database contract', () => {
    it('keeps original preflight failure details when retention clears the source row', async () => {
        const db = await createDatabase();
        await db.exec(`
            CREATE TABLE public.analysis_preflights (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                status TEXT NOT NULL DEFAULT 'pending',
                error_code TEXT,
                ready_at TIMESTAMPTZ,
                blocked_at TIMESTAMPTZ,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT '2026-12-01 00:00:00Z',
                target_followers_count INTEGER,
                target_following_count INTEGER,
                target_is_private BOOLEAN,
                required_plan_id TEXT
            );
        `);
        await db.exec(migration('20260805091000_add_preflight_failure_ledger.sql'));
        const consoleMigration = migration('20261120120000_admin_console_preflight_outcomes_and_filters.sql');
        await db.exec(consoleMigration.slice(
            consoleMigration.indexOf('ALTER TABLE public.landing_leads'),
            consoleMigration.indexOf('-- Backfill what can still be proven'),
        ));
        await db.exec(migration('20261201000100_preserve_admin_preflight_failure_reasons.sql'));
        await db.exec(`
            INSERT INTO public.landing_leads (instagram_id, input_context, source_preflight_id)
            SELECT handle, 'target', gen_random_uuid()
            FROM unnest(ARRAY[
                'private.account', 'missing.account', 'over.capacity', 'pending.account', 'ready.account',
                'retrying.account', 'late.failure'
            ]) AS handle;

            INSERT INTO public.analysis_preflights (id)
            SELECT source_preflight_id FROM public.landing_leads;

            UPDATE public.analysis_preflights AS preflight
            SET status = 'blocked', blocked_at = preflight.updated_at, error_code = block.code
            FROM public.landing_leads AS lead,
                 (VALUES ('private.account', 'TARGET_PRIVATE'), ('missing.account', 'TARGET_NOT_FOUND'),
                         ('over.capacity', 'OVER_PLUS_CAPACITY')) AS block(handle, code)
            WHERE lead.instagram_id = block.handle AND lead.source_preflight_id = preflight.id;

            INSERT INTO public.analysis_preflight_failures (preflight_id, stage, error_code, occurred_at)
            SELECT source_preflight_id, 'profile', 'PLAN_CAPACITY_EXCEEDED', '2026-12-01 00:00:01Z'
            FROM public.landing_leads WHERE instagram_id = 'over.capacity';

            INSERT INTO public.analysis_preflight_failures (preflight_id, stage, error_code, occurred_at)
            SELECT source_preflight_id, 'exclusion', 'EXCLUSION_RULE_VIOLATION', '2026-12-01 00:00:01Z'
            FROM public.landing_leads WHERE instagram_id = 'private.account';

            UPDATE public.analysis_preflights AS preflight
            SET status = 'processing'
            FROM public.landing_leads AS lead
            WHERE lead.instagram_id = 'retrying.account' AND lead.source_preflight_id = preflight.id;

            INSERT INTO public.analysis_preflight_failures (preflight_id, stage, error_code, occurred_at)
            SELECT source_preflight_id, 'profile', 'PROVIDER_TEMPORARY_FAILURE', '2026-12-01 00:00:01Z'
            FROM public.landing_leads WHERE instagram_id = 'retrying.account';

            UPDATE public.analysis_preflights AS preflight
            SET status = 'ready', ready_at = preflight.updated_at
            FROM public.landing_leads AS lead
            WHERE lead.instagram_id = 'ready.account' AND lead.source_preflight_id = preflight.id;

            UPDATE public.analysis_preflights
            SET status = 'expired', error_code = NULL, blocked_at = NULL, ready_at = NULL,
                updated_at = '2026-12-01 00:30:00Z';

            INSERT INTO public.analysis_preflight_failures (preflight_id, stage, error_code, occurred_at)
            SELECT source_preflight_id, 'request', 'INTERNAL_ERROR', '2026-12-01 00:30:01Z'
            FROM public.landing_leads WHERE instagram_id IN ('late.failure', 'private.account');

            UPDATE public.analysis_preflights SET status = 'expired', updated_at = '2026-12-01 00:45:00Z';
            DELETE FROM public.analysis_preflights;
        `);

        const { rows } = await db.query(`
            SELECT instagram_id, preflight_status, preflight_stage, preflight_error_code,
                   to_char(preflight_outcome_at AT TIME ZONE 'UTC', 'HH24:MI:SS') AS outcome_time
            FROM public.landing_leads ORDER BY instagram_id
        `);
        expect(rows).toEqual([
            { instagram_id: 'late.failure', preflight_status: 'failed', preflight_stage: 'preflight', preflight_error_code: 'PREFLIGHT_EXPIRED', outcome_time: '00:30:00' },
            { instagram_id: 'missing.account', preflight_status: 'failed', preflight_stage: 'preflight', preflight_error_code: 'TARGET_NOT_FOUND', outcome_time: '00:00:00' },
            { instagram_id: 'over.capacity', preflight_status: 'failed', preflight_stage: 'profile', preflight_error_code: 'PLAN_CAPACITY_EXCEEDED', outcome_time: '00:00:01' },
            { instagram_id: 'pending.account', preflight_status: 'failed', preflight_stage: 'preflight', preflight_error_code: 'PREFLIGHT_EXPIRED', outcome_time: '00:30:00' },
            { instagram_id: 'private.account', preflight_status: 'failed', preflight_stage: 'preflight', preflight_error_code: 'TARGET_PRIVATE', outcome_time: '00:00:00' },
            { instagram_id: 'ready.account', preflight_status: 'completed', preflight_stage: null, preflight_error_code: null, outcome_time: '00:00:00' },
            { instagram_id: 'retrying.account', preflight_status: 'failed', preflight_stage: 'preflight', preflight_error_code: 'PREFLIGHT_EXPIRED', outcome_time: '00:30:00' },
        ]);
    }, 30_000);

    it('keeps the legacy INSERT through Wave A and revokes it in Wave B while RPC writes remain available', async () => {
        const db = await createDatabase();
        const waveBJourneyId = '823e4567-e89b-42d3-a456-426614174000';

        await expect(withRole(db, 'service_role', () => db.query(
            `INSERT INTO public.landing_leads(instagram_id)
             VALUES ('legacy.wave-a')`,
        ))).resolves.toBeDefined();
        await expect(db.query<{
            select: boolean;
            insert: boolean;
            update: boolean;
            delete: boolean;
        }>(`
            SELECT has_table_privilege('service_role', 'public.landing_leads', 'SELECT') AS select,
                   has_table_privilege('service_role', 'public.landing_leads', 'INSERT') AS insert,
                   has_table_privilege('service_role', 'public.landing_leads', 'UPDATE') AS update,
                   has_table_privilege('service_role', 'public.landing_leads', 'DELETE') AS delete
        `)).resolves.toMatchObject({
            rows: [{ select: false, insert: true, update: false, delete: false }],
        });

        await db.exec(revokeLegacyInsertAfterRpcReady);
        await expect(db.query<{
            select: boolean;
            insert: boolean;
            update: boolean;
            delete: boolean;
        }>(`
            SELECT has_table_privilege('service_role', 'public.landing_leads', 'SELECT') AS select,
                   has_table_privilege('service_role', 'public.landing_leads', 'INSERT') AS insert,
                   has_table_privilege('service_role', 'public.landing_leads', 'UPDATE') AS update,
                   has_table_privilege('service_role', 'public.landing_leads', 'DELETE') AS delete
        `)).resolves.toMatchObject({
            rows: [{ select: false, insert: false, update: false, delete: false }],
        });
        await expect(withRole(db, 'service_role', () => db.query(
            `INSERT INTO public.landing_leads(instagram_id)
             VALUES ('legacy.wave-b')`,
        ))).rejects.toThrow(/permission denied/i);

        await expect(withRole(db, 'service_role', () => db.query<{
            journey_id: string;
            created: boolean;
        }>(
            `SELECT * FROM public.create_or_replay_landing_lead_capture(
                $1, 'rpc.target', 'target', $2, $3
            )`,
            [waveBJourneyId, 'a'.repeat(64), 'b'.repeat(64)],
        ))).resolves.toMatchObject({
            rows: [{ journey_id: waveBJourneyId, created: true }],
        });

        const rows = await db.query<{ instagram_id: string }>(
            `SELECT instagram_id
             FROM public.landing_leads
             WHERE journey_id = $1`,
            [waveBJourneyId],
        );
        expect(rows.rows).toEqual([{ instagram_id: 'rpc.target' }]);
    }, 30_000);

    it('maps target and excluded rows to one journey and replays idempotently', async () => {
        const db = await createDatabase();
        const journeyId = '123e4567-e89b-42d3-a456-426614174000';
        const replayJourneyId = '223e4567-e89b-42d3-a456-426614174000';
        const preflightId = '323e4567-e89b-42d3-a456-426614174000';
        const tokenHash = 'a'.repeat(64);
        const principalHash = 'b'.repeat(64);

        const first = await db.query<{ journey_id: string; created: boolean }>(
            `SELECT * FROM public.create_or_replay_landing_lead_capture($1, $2, 'target', $3, $4)`,
            [journeyId, 'target.user', principalHash, tokenHash],
        );
        expect(first.rows).toEqual([{ journey_id: journeyId, created: true }]);

        const replay = await db.query<{ journey_id: string; created: boolean }>(
            `SELECT * FROM public.create_or_replay_landing_lead_capture($1, $2, 'target', $3, $4)`,
            [journeyId, 'target.user', principalHash, tokenHash],
        );
        expect(replay.rows).toEqual([{ journey_id: journeyId, created: false }]);

        await expect(db.query(
            `SELECT * FROM public.create_or_replay_landing_lead_capture($1, $2, 'target', $3, $4)`,
            [replayJourneyId, 'target.user', 'c'.repeat(64), tokenHash],
        )).rejects.toThrow('LANDING_LEAD_CAPTURE_MISMATCH');
        await expect(db.query(
            `SELECT * FROM public.create_or_replay_landing_lead_capture($1, $2, 'excluded', $3, $4)`,
            [replayJourneyId, 'target.user', principalHash, 'd'.repeat(64)],
        )).rejects.toThrow('LANDING_LEAD_INPUT_INVALID');

        await db.query(`SELECT public.bind_landing_lead_journey_to_preflight($1, $2)`, [journeyId, preflightId]);
        await db.query(`SELECT public.create_or_replay_landing_lead_exclusion($1, $2)`, [preflightId, 'excluded.user']);
        const journeyRows = await db.query<{ journey_id: string; input_context: string; source_preflight_id: string }>(
            `SELECT journey_id, input_context, source_preflight_id
             FROM public.landing_leads
             ORDER BY input_context`,
        );
        expect(journeyRows.rows).toEqual([
            { journey_id: journeyId, input_context: 'excluded', source_preflight_id: preflightId },
            { journey_id: journeyId, input_context: 'target', source_preflight_id: preflightId },
        ]);

        const duplicate = await db.query(`SELECT public.create_or_replay_landing_lead_exclusion($1, $2)`, [preflightId, 'excluded.user']);
        expect(duplicate.rows[0]).toEqual({ create_or_replay_landing_lead_exclusion: true });
        const count = await db.query<{ count: number }>(`SELECT COUNT(*)::INTEGER AS count FROM public.landing_leads`);
        expect(count.rows[0]?.count).toBe(2);

        const targetProjection = await db.query<{ payload: { rows: Array<{ rowCountInJourney: number }> } }>(
            `SELECT public.load_landing_lead_admin_projection('target', NULL, NULL, NULL, NULL, NULL, NULL, 25) AS payload`,
        );
        expect(targetProjection.rows[0]?.payload.rows[0]?.rowCountInJourney).toBe(2);
    }, 30_000);

    it('claims monotonically, rejects a different owner, and fences deleted journeys permanently', async () => {
        const db = await createDatabase();
        const journeyId = '423e4567-e89b-42d3-a456-426614174000';
        const ownerId = '523e4567-e89b-42d3-a456-426614174000';
        const otherOwnerId = '623e4567-e89b-42d3-a456-426614174000';
        await db.query(`INSERT INTO public.users(id) VALUES ($1), ($2)`, [ownerId, otherOwnerId]);
        await db.query(`INSERT INTO public.landing_leads(instagram_id, journey_id, capture_token_hash)
                        VALUES ('target.user', $1, $2)`, [journeyId, 'c'.repeat(64)]);

        await expect(db.query(`SELECT public.claim_landing_lead_journey($1, $2)`, [journeyId, ownerId]))
            .resolves.toMatchObject({ rows: [{ claim_landing_lead_journey: true }] });
        await expect(db.query(`SELECT public.claim_landing_lead_journey($1, $2)`, [journeyId, ownerId]))
            .resolves.toMatchObject({ rows: [{ claim_landing_lead_journey: true }] });
        await expect(db.query(`SELECT public.claim_landing_lead_journey($1, $2)`, [journeyId, otherOwnerId]))
            .rejects.toThrow('LANDING_LEAD_JOURNEY_CLAIM_CONFLICT');

        await db.query(`SELECT public.unlink_landing_lead_journey_after_deletion($1)`, [ownerId]);
        const fenced = await db.query<{ mapping_status: string; auth_user_id: string | null }>(
            `SELECT mapping_status, auth_user_id FROM public.landing_leads WHERE journey_id = $1`,
            [journeyId],
        );
        expect(fenced.rows).toEqual([{ mapping_status: 'unlinked_after_deletion', auth_user_id: null }]);
        await expect(db.query(`SELECT public.claim_landing_lead_journey($1, $2)`, [journeyId, otherOwnerId]))
            .resolves.toMatchObject({ rows: [{ claim_landing_lead_journey: false }] });
    }, 30_000);
});
