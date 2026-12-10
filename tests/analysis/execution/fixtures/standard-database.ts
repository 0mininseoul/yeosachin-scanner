import { readFileSync, readdirSync } from 'node:fs';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const migrationVersions = [
    '20261120160000',
    '20261120161000',
    '20261121130000',
    '20261122020200',
    '20261122020300',
    '20261122090000',
    '20261122110000',
    '20261122120000',
    '20261122130000',
    '20261122140000',
    '20261122150000',
    '20261123160000',
    '20261123170000',
    '20261123171000',
    '20261123172000',
    '20261123210000',
    '20261123211000',
    '20261124035000',
    '20261124163000',
    '20261124163001',
    '20261124163002',
    '20261124191000',
];

// Production migrations newer than the Dev overlays below. They run after those overlays,
// as they would on a Dev database that received them later.
const laterMigrationVersions = [
    '20261129161000',
    '20261130110600',
    '20261201010000',
    '20261201020000',
    '20261201030000',
    '20261203131000',
    '20261207000000',
    '20261207050000',
    '20261210102403',
];

// Exact, checked edits for a fixture database. The Dev baseline is a reparsed dump, so
// PostgreSQL prints nested ANDs flattened in the same order
// (supabase/dev-ui/reparse-equivalence.safe.json): a guard on the production text gets the
// flattened text instead. A one-off backfill pinned to one production order matches no row
// here and reads paid-checkout schema this fixture does not load, so it is omitted.
// Every anchor must occur exactly once, so a changed migration fails loudly.
type FixtureAdaptation =
    | { reparsed: [production: string, flattened: string] }
    | { omit: [from: string, through: string] };
const fixtureAdaptations: Record<string, FixtureAdaptation[]> = {
    '20261201010000': [
        {
            omit: [
                '-- The one previously published QA report already purged its working set.',
                'FROM scoped s ON CONFLICT (request_id) DO NOTHING;',
            ],
        },
    ],
    '20261201020000': [
        {
            omit: [
                'WITH signed AS (',
                'FROM src WHERE d.request_id = src.request_id AND d.card_activity IS NULL;',
            ],
        },
    ],
    '20261207050000': [
        {
            reparsed: [
                "'(((possible_upper_bound >= pre_score) AND (possible_upper_bound <= (pre_score + (5)::numeric))) AND (possible_upper_bound <= (100)::numeric))'",
                "'((possible_upper_bound >= pre_score) AND (possible_upper_bound <= (pre_score + (5)::numeric)) AND (possible_upper_bound <= (100)::numeric))'",
            ],
        },
    ],
};

function adaptMigration(version: string, sql: string) {
    const once = (anchor: string) => {
        if (sql.split(anchor).length !== 2) throw new Error('Unexpected fixture anchor in ' + version);
        return sql.indexOf(anchor);
    };
    for (const adaptation of fixtureAdaptations[version] ?? []) {
        if ('reparsed' in adaptation) {
            const [production, flattened] = adaptation.reparsed;
            const at = once(production);
            sql = sql.slice(0, at) + flattened + sql.slice(at + production.length);
        } else {
            const [from, through] = adaptation.omit;
            const start = once(from);
            const end = once(through) + through.length;
            if (end <= start) throw new Error('Unexpected fixture anchor order in ' + version);
            sql = sql.slice(0, start) + sql.slice(end);
        }
    }
    return sql;
}

export async function createStandardDatabase() {
    const db = await PGlite.create({ extensions: { pgcrypto } });
    const devSql = (name: string) => readFileSync('supabase/dev-ui/' + name + '.sql', 'utf8');
    try {
        await db.exec(`
            CREATE ROLE anon;
            CREATE ROLE authenticated;
            CREATE ROLE service_role BYPASSRLS;
            CREATE SCHEMA auth;
            CREATE SCHEMA extensions;
            CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
            CREATE FUNCTION extensions.uuid_generate_v4() RETURNS uuid LANGUAGE SQL VOLATILE AS $$ SELECT gen_random_uuid() $$;
            CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE SQL STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
            CREATE FUNCTION auth.role() RETURNS text LANGUAGE SQL STABLE AS $$ SELECT current_setting('role') $$;
            CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, raw_app_meta_data jsonb, raw_user_meta_data jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
            CREATE TABLE auth.identities(user_id uuid, provider text, identity_data jsonb);
            GRANT USAGE ON SCHEMA auth, extensions TO anon, authenticated, service_role;
            CREATE PUBLICATION supabase_realtime;
        `);
        // GraphQL is a managed extension. The application under test uses PostgREST.
        await db.exec(
            devSql('production-baseline').replace(/^CREATE EXTENSION IF NOT EXISTS pg_graphql .*;$/m, ''),
        );
        await db.exec('SET search_path TO public, extensions; SET row_security TO on');
        for (const name of [
            'control-plane',
            'live-budget',
            'live-owner-start',
            'live-owner-start-standard',
            'live-fresh-admission-secondary',
            'live-standard-preflight-replay',
            'live-standard-fresh-admission',
            'live-standard-fresh-profile-checkpoint',
            'live-standard-dispatch-recovery',
            'live-standard-archive-replay',
            'live-standard-archive-blite',
            'live-standard-archive-evidence',
        ])
            await db.exec(devSql(name));
        await db.exec('INSERT INTO public.analysis_v2_gemini_leases(slot) SELECT generate_series(1,8)');
        const files = readdirSync('supabase/migrations');
        for (const [version, table] of [
            ['20260724220000', 'analysis_v2_apify_secret_ref_prune_guard'],
            ['20260802010000', 'analysis_apify_credit_snapshots'],
            ['20260831100000', 'analysis_provider_admission_budgets'],
            ['20260904120000', 'analysis_provider_admission_budgets'],
            ['20260904120000', 'analysis_apify_credit_snapshots'],
        ]) {
            const migration = readFileSync(
                'supabase/migrations/' + files.find((name) => name.startsWith(version)),
                'utf8',
            );
            const start = migration.indexOf('INSERT INTO public.' + table);
            if (start < 0) throw new Error('Missing baseline configuration for ' + table);
            await db.exec(migration.slice(start, migration.indexOf(';', start) + 1));
        }
        await db.exec(`UPDATE analysis_apify_credit_snapshots SET health_state='healthy', monthly_limit_usd=10,
            monthly_usage_usd=1, billing_cycle_start_at=now()-interval '1 day', billing_cycle_end_at=now()+interval '1 day',
            observed_at=now() WHERE credential_slot='primary'`);
        const applyMigrations = async (versions: string[]) => {
            for (const version of versions) {
                const matches = files.filter((name) => name.startsWith(version + '_'));
                if (matches.length !== 1) throw new Error('Expected one migration for ' + version);
                await db.exec(adaptMigration(version, readFileSync('supabase/migrations/' + matches[0], 'utf8')));
            }
        };
        await applyMigrations(migrationVersions);
        for (const name of ['live-standard-provider-recovery', 'live-standard-feature-concurrency']) {
            await db.exec(devSql(name));
        }
        await applyMigrations(laterMigrationVersions);
        return db;
    } catch (error) {
        await db.close();
        throw error;
    }
}

function identifier(value: string) {
    if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error('Unsupported fixture SQL identifier');
    return '"' + value + '"';
}

// A local PostgREST transport. Use the catalog for named argument types and set-returning
// functions so callers execute the same SQL and receive the same JSON shape as in Dev.
export function localDatabaseClient(db: PGlite, subject?: string | null) {
    function scoped<T>(operation: (tx: Transaction) => Promise<T>) {
        return db.transaction(async (tx) => {
            const role = subject === undefined ? 'service_role' : subject ? 'authenticated' : 'anon';
            await tx.exec('SET LOCAL ROLE ' + role);
            if (subject) await tx.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [subject]);
            return operation(tx);
        });
    }
    async function rpc(name: string, args: Record<string, unknown> = {}) {
        const keys = Object.keys(args);
        const { rows } = await db.query<{ names: string[]; types: string[]; returns_set: boolean }>(
            `
            SELECT p.proargnames[1:p.pronargs] AS names, ARRAY(
                SELECT format_type(t, NULL) FROM unnest(p.proargtypes) t
            ) AS types, p.proretset AS returns_set
            FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1
              AND p.pronargs - p.pronargdefaults <= $2
              AND $3::text[] <@ coalesce(p.proargnames[1:p.pronargs], '{}'::text[])
            ORDER BY p.pronargs LIMIT 1
        `,
            [name, keys.length, keys],
        );
        const signature = rows[0];
        if (!signature) throw new Error('Missing fixture RPC ' + name);
        const types = keys.map((k) => signature.types[signature.names.indexOf(k)]);
        const bindings = keys.map((k, i) => identifier(k) + ' => $' + (i + 1) + '::' + types[i]);
        const call = 'public.' + identifier(name) + '(' + bindings.join(', ') + ')';
        const sql = signature.returns_set
            ? 'SELECT coalesce(jsonb_agg(to_jsonb(r)), ' +
              "'[]'::jsonb" +
              ') AS value FROM (SELECT * FROM ' +
              call +
              ') r'
            : 'SELECT to_jsonb(' + call + ') AS value';
        const values = keys.map((k, i) =>
            args[k] == null ? null : types[i]?.startsWith('json') ? JSON.stringify(args[k]) : args[k],
        );
        try {
            const value = await scoped(
                async (tx) => (await tx.query<{ value: unknown }>(sql, values)).rows[0]?.value,
            );
            return { data: value, error: null };
        } catch (cause) {
            const error = cause as { code: string; message: string };
            return { data: null, error: { code: error.code, message: error.message } };
        }
    }
    function from(table: string) {
        const filters: string[] = [];
        const args: unknown[] = [];
        let columns = '*';
        return {
            async insert(row: Record<string, unknown>) {
                const keys = Object.keys(row);
                await scoped(async (tx) => {
                    await tx.query(
                        'INSERT INTO public.' +
                            identifier(table) +
                            ' (' +
                            keys.map(identifier).join(',') +
                            ') VALUES (' +
                            keys.map((_, i) => '$' + (i + 1)).join(',') +
                            ')',
                        Object.values(row),
                    );
                });
                return { error: null };
            },
            select(fields: string) {
                columns = fields
                    .split(',')
                    .map((s) => identifier(s.trim()))
                    .join(',');
                return this;
            },
            eq(field: string, value: unknown) {
                filters.push(identifier(field) + ' = $' + args.push(value));
                return this;
            },
            async maybeSingle() {
                const { rows } = await scoped(async (tx) => {
                    return tx.query<{ value: unknown }>(
                        'SELECT to_jsonb(r) AS value FROM (SELECT ' +
                            columns +
                            ' FROM public.' +
                            identifier(table) +
                            ' WHERE ' +
                            filters.join(' AND ') +
                            ') r',
                        args,
                    );
                });
                if (rows.length > 1) throw new Error('Ambiguous fixture row in ' + table);
                return { data: rows[0]?.value ?? null, error: null };
            },
        };
    }
    return { rpc, from };
}
