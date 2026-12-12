import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const foundation = readFileSync(new URL(
    '../../../supabase/migrations/20260727140000_add_kakao_signup_discord_outbox.sql',
    import.meta.url,
), 'utf8');
const hardening = readFileSync(new URL(
    '../../../supabase/migrations/20260727150000_harden_kakao_signup_discord_outbox.sql',
    import.meta.url,
), 'utf8');
const recovery = readFileSync(new URL(
    '../../../supabase/migrations/20260727160000_recover_unstaged_kakao_signup_discord_outbox.sql',
    import.meta.url,
), 'utf8');
const attribution = readFileSync(new URL(
    '../../../supabase/migrations/20260729100000_add_kakao_signup_discord_attribution.sql',
    import.meta.url,
), 'utf8');
const attributionOrigin = readFileSync(new URL(
    '../../../supabase/migrations/20260729110000_add_kakao_signup_discord_attribution_origin.sql',
    import.meta.url,
), 'utf8');
const hardenedAttributionOrigin = readFileSync(new URL(
    '../../../supabase/migrations/20260729120000_harden_kakao_signup_discord_attribution_origin.sql',
    import.meta.url,
), 'utf8');
const corpOrigin = readFileSync(new URL(
    '../../../supabase/migrations/20260729130000_reject_corp_kakao_signup_attribution_origin.sql',
    import.meta.url,
), 'utf8');
const cherryRouting = readFileSync(new URL(
    '../../../supabase/migrations/20261130110000_route_cherry_signup_discord.sql',
    import.meta.url,
), 'utf8');
const preflightConsole = readFileSync(new URL(
    '../../../supabase/migrations/20261202063100_distinguish_admin_preflight_restrictions.sql',
    import.meta.url,
), 'utf8');
const naverAttribution = readFileSync(new URL(
    '../../../supabase/migrations/20261205031500_add_naver_signup_and_preflight_attribution.sql',
    import.meta.url,
), 'utf8');
const lateSignupRecovery = readFileSync(new URL(
    '../../../supabase/migrations/20261213040000_recover_late_first_kakao_signup_notification.sql',
    import.meta.url,
), 'utf8');
const KAKAO_ID = '123e4567-e89b-42d3-a456-426614174000';
let db: PGlite;

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE ROLE anon NOLOGIN;
        CREATE ROLE authenticated NOLOGIN;
        CREATE ROLE service_role NOLOGIN;
        CREATE SCHEMA auth;
        CREATE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS $$
            SELECT pg_catalog.gen_random_uuid()
        $$;
        CREATE TABLE auth.users (
            id uuid PRIMARY KEY,
            raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
            last_sign_in_at timestamptz,
            deleted_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
        );
    `);
    await db.exec(foundation);
    await db.exec(hardening);
    await db.exec(recovery);
    await db.exec(attribution);
    await db.exec(attributionOrigin);
    await db.exec(hardenedAttributionOrigin);
    await db.exec(corpOrigin);
    await db.exec(cherryRouting);
    await db.exec(preflightConsole);
    await db.exec(`
        CREATE TABLE public.users (
            id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
            name text,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            signup_attribution_label TEXT CONSTRAINT users_signup_attribution_label_check CHECK (signup_attribution_label IS NULL)
        );
        CREATE TABLE public.analysis_preflights (
            id uuid PRIMARY KEY, status text, ready_at timestamptz, pii_scrubbed_at timestamptz
        );
        CREATE TABLE public.admin_preflight_screen_archive (preflight_id uuid PRIMARY KEY);
        CREATE TABLE public.landing_leads (
            id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
            journey_id uuid, instagram_id text, mapping_status text, auth_user_id uuid,
            input_context text, created_at timestamptz DEFAULT clock_timestamp(),
            source_preflight_id uuid, preflight_status text, preflight_stage text,
            preflight_error_code text, preflight_outcome_at timestamptz,
            preflight_followers_count integer, preflight_following_count integer,
            preflight_is_private boolean, preflight_required_plan_id text,
            attribution_label TEXT CONSTRAINT landing_leads_attribution_label_check CHECK (attribution_label IS NULL)
        );
    `);
    await db.exec(naverAttribution);
    await db.exec(lateSignupRecovery);
}, 30_000);

afterAll(async () => db.close());

describe('Kakao signup Discord durable outbox', () => {
    it('creates only the Kakao first-identity row and refuses un-staged delivery', async () => {
        await db.exec(`
            INSERT INTO auth.users (id, raw_app_meta_data) VALUES
                ('${KAKAO_ID}', '{"provider":"kakao"}'),
                ('223e4567-e89b-42d3-a456-426614174000', '{"provider":"google"}');
        `);
        const outbox = await db.query<{ user_id: string; status: string }>(
            'SELECT user_id, status FROM public.kakao_signup_discord_outbox ORDER BY user_id',
        );
        expect(outbox.rows).toEqual([{ user_id: KAKAO_ID, status: 'pending' }]);

        await db.exec('SET ROLE service_role');
        const beforeStage = await db.query('SELECT * FROM public.claim_kakao_signup_discord_outbox($1, 1)', [KAKAO_ID]);
        expect(beforeStage.rows).toHaveLength(0);
        await db.query(
            "SELECT public.set_kakao_signup_discord_outbox_profile($1, NULL, NULL, NULL, clock_timestamp(), $2)",
            [KAKAO_ID, 'UTM: 카카오'],
        );
        const afterStage = await db.query<{ cherry_signup: boolean }>(
            'SELECT cherry_signup FROM public.claim_kakao_signup_discord_outbox_v2($1, 1)', [KAKAO_ID],
        );
        await db.exec('RESET ROLE');
        expect(afterStage.rows).toEqual([{ cherry_signup: false }]);
    }, 30_000);

    it('accepts bounded Naver labels at the landing, signup and notification storage boundaries', async () => {
        const userId = 'c23e4567-e89b-42d3-a456-426614174000';
        await db.query(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ($1, '{"provider":"kakao"}')`, [userId]);
        await db.query('INSERT INTO public.users (signup_attribution_label) VALUES ($1)', ['UTM: 네이버']);
        await db.query('INSERT INTO public.landing_leads (attribution_label) VALUES ($1)', ['외부 참조: 네이버']);
        await expect(db.query('INSERT INTO public.landing_leads (attribution_label) VALUES ($1)', ['https://search.naver.com/'])).rejects.toMatchObject({ code: '23514' });
        await db.exec('SET ROLE service_role');
        try {
            await db.query(
                'SELECT public.set_kakao_signup_discord_outbox_profile($1,NULL,NULL,NULL,clock_timestamp(),$2,$3)',
                [userId, '외부 참조: 네이버', 'https://search.naver.com/'],
            );
            const { rows } = await db.query(
                'SELECT attribution_label FROM public.claim_kakao_signup_discord_outbox_v2($1,1)', [userId],
            );
            expect(rows).toEqual([{ attribution_label: '외부 참조: 네이버' }]);
        } finally {
            await db.exec('RESET ROLE');
        }
    });

    it('shows the Naver referral on a preflight and preserves signup attribution on direct return', async () => {
        const userId = 'd23e4567-e89b-42d3-a456-426614174000';
        await db.query(
            'INSERT INTO public.users (id, signup_attribution_label) VALUES ($1,$2)', [userId, 'UTM: 구글'],
        );
        await db.query(`
            INSERT INTO public.landing_leads (instagram_id, auth_user_id, input_context, attribution_label)
            VALUES ('naver.referral',$1,'target','외부 참조: 네이버'),
                   ('direct.return',$1,'target','직접 방문'),
                   ('unknown.visit',$1,'target',NULL),
                   ('direct.anonymous',NULL,'target','직접 방문')
        `, [userId]);
        const { rows } = await db.query<{ name: string; attribution: string }>(`
            SELECT entry->>'targetInstagramId' AS name, entry->>'attributionLabel' AS attribution
            FROM jsonb_array_elements(public.load_admin_lead_inputs()->'rows') AS entry
        `);
        expect(Object.fromEntries(rows.map(row => [row.name, row.attribution]))).toEqual({
            'naver.referral': '외부 참조: 네이버',
            'direct.return': 'UTM: 구글',
            'unknown.visit': 'UTM: 구글',
            'direct.anonymous': '직접 방문',
        });
    });

    it('keeps the original Cherry destination on a subsequent staging attempt', async () => {
        const userId = '923e4567-e89b-42d3-a456-426614174000';
        await db.query(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ($1, '{"provider":"kakao"}')`, [userId]);
        await db.exec('SET ROLE service_role');
        try {
            const stage = `SELECT public.set_kakao_signup_discord_outbox_profile_v2(
                $1, NULL, NULL, NULL, clock_timestamp(), NULL, NULL, $2
            ) AS staged`;
            expect((await db.query(stage, [userId, true])).rows).toEqual([{ staged: true }]);
            expect((await db.query(stage, [userId, false])).rows).toEqual([{ staged: false }]);
            const legacy = await db.query('SELECT id FROM public.claim_kakao_signup_discord_outbox($1, 1)', [userId]);
            expect(legacy.rows).toEqual([]);
            const claimed = await db.query(
                'SELECT cherry_signup FROM public.claim_kakao_signup_discord_outbox_v2($1, 1)', [userId],
            );
            expect(claimed.rows).toEqual([{ cherry_signup: true }]);
        } finally {
            await db.exec('RESET ROLE');
        }
    });

    it('concurrent claims produce one sender and stale senders terminalize without another claim', async () => {
        await db.exec(`
            INSERT INTO auth.users (id, raw_app_meta_data) VALUES
                ('323e4567-e89b-42d3-a456-426614174000', '{"provider":"kakao"}');
            SET ROLE service_role;
            SELECT public.set_kakao_signup_discord_outbox_profile(
                '323e4567-e89b-42d3-a456-426614174000', NULL, NULL, NULL, clock_timestamp(), '직접 방문'
            );
            RESET ROLE;
        `);
        await db.exec('SET ROLE service_role');
        const [first, second] = await Promise.all([
            db.query<{ id: string }>('SELECT id FROM public.claim_kakao_signup_discord_outbox($1, 1)', ['323e4567-e89b-42d3-a456-426614174000']),
            db.query<{ id: string }>('SELECT id FROM public.claim_kakao_signup_discord_outbox($1, 1)', ['323e4567-e89b-42d3-a456-426614174000']),
        ]);
        await db.exec('RESET ROLE');
        await db.exec(`
            UPDATE public.kakao_signup_discord_outbox
            SET claimed_at = clock_timestamp() - interval '20 minutes'
            WHERE user_id = '323e4567-e89b-42d3-a456-426614174000';
        `);
        await db.exec('SET ROLE service_role');
        const reconciled = await db.query<{ reconcile_stale_kakao_signup_discord_claims: number }>(
            'SELECT public.reconcile_stale_kakao_signup_discord_claims(60)',
        );
        await db.exec('RESET ROLE');
        const state = await db.query<{ status: string; failure_code: string }>(`
            SELECT status, failure_code FROM public.kakao_signup_discord_outbox
            WHERE user_id = '323e4567-e89b-42d3-a456-426614174000'
        `);
        expect(first.rows.length + second.rows.length).toBe(1);
        expect(reconciled.rows[0]?.reconcile_stale_kakao_signup_discord_claims).toBe(1);
        expect(state.rows[0]).toEqual({
            status: 'ambiguous_failed',
            failure_code: 'DISCORD_CLAIM_LEASE_EXPIRED_AMBIGUOUS',
        });
    }, 30_000);

    it('stages a late first sign-in after source recovery and claims the confirmed destination once', async () => {
        const userId = 'b23e4567-e89b-42d3-a456-426614174000';
        await db.query(`
            INSERT INTO auth.users (id, raw_app_meta_data, created_at)
            VALUES ($1, '{"provider":"kakao"}', clock_timestamp() - interval '8 minutes')
        `, [userId]);
        await db.query(`
            UPDATE public.kakao_signup_discord_outbox
            SET created_at = signed_up_at
            WHERE user_id = $1
        `, [userId]);
        await db.query('SELECT public.recover_unstaged_kakao_signup_discord_outbox()');
        const { rows: [{ sign_in_at: signInAt }] } = await db.query<{ sign_in_at: string }>(
            'UPDATE auth.users SET last_sign_in_at = clock_timestamp() WHERE id = $1 RETURNING last_sign_in_at::text AS sign_in_at',
            [userId],
        );
        await db.query('INSERT INTO public.users (id) VALUES ($1)', [userId]);

        await db.exec('SET ROLE service_role');
        try {
            const stage = `SELECT public.set_kakao_signup_discord_outbox_profile_v3(
                $1, NULL, NULL, NULL, clock_timestamp() - interval '8 minutes', $2, NULL, $3, $4
            ) AS staged`;
            const earlierSignIn = new Date(Date.parse(signInAt) - 1_000).toISOString();
            expect((await db.query(stage, [userId, '직접 방문', false, earlierSignIn])).rows)
                .toEqual([{ staged: false }]);
            expect((await db.query(stage, [userId, 'UTM: 네이버', true, signInAt])).rows)
                .toEqual([{ staged: true }]);
            expect((await db.query(stage, [userId, '직접 방문', false, signInAt])).rows).toEqual([{ staged: false }]);
            expect((await db.query('SELECT id FROM public.claim_kakao_signup_discord_outbox($1, 1)', [userId])).rows)
                .toEqual([]);
            const claim = 'SELECT cherry_signup, attribution_label, attempts FROM public.claim_kakao_signup_discord_outbox_v2($1, 1)';
            expect((await db.query(claim, [userId])).rows)
                .toEqual([{ cherry_signup: true, attribution_label: 'UTM: 네이버', attempts: 1 }]);
            expect((await db.query(claim, [userId])).rows).toEqual([]);
        } finally {
            await db.exec('RESET ROLE');
        }
    });

    it.each(['no profile', 'existing profile', 'attempted delivery', 'unknown destination'] as const)(
        'preserves an exhausted source recovery when there is %s',
        async scenario => {
            const userId = (await db.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
            const { rows: [{ sign_in_at: signInAt }] } = await db.query<{ sign_in_at: string }>(`
                INSERT INTO auth.users (id, raw_app_meta_data, created_at, last_sign_in_at)
                VALUES ($1, '{"provider":"kakao"}', clock_timestamp() - interval '8 minutes', clock_timestamp())
                RETURNING last_sign_in_at::text AS sign_in_at
            `, [userId]);
            if (scenario !== 'no profile') {
                await db.query(`
                    INSERT INTO public.users (id, created_at)
                    VALUES ($1, clock_timestamp() - CASE WHEN $2 THEN interval '1 minute' ELSE interval '0' END)
                `, [userId, scenario === 'existing profile']);
            }
            await db.query(`
                UPDATE public.kakao_signup_discord_outbox
                SET status = 'failed', failure_code = 'SIGNUP_SOURCE_UNAVAILABLE',
                    profile_staged_at = clock_timestamp(), attempts = $2
                WHERE user_id = $1
            `, [userId, scenario === 'attempted delivery' ? 1 : 0]);

            await db.exec('SET ROLE service_role');
            try {
                const result = await db.query(`SELECT public.set_kakao_signup_discord_outbox_profile_v3(
                    $1, NULL, NULL, NULL, clock_timestamp() - interval '8 minutes', NULL, NULL, $2, $3
                ) AS staged`, [userId, scenario === 'unknown destination' ? null : true, signInAt]);
                expect(result.rows).toEqual([{ staged: false }]);
                expect((await db.query('SELECT id FROM public.claim_kakao_signup_discord_outbox_v2($1, 1)', [userId])).rows)
                    .toEqual([]);
            } finally {
                await db.exec('RESET ROLE');
            }
        },
    );

    it('expires an unclassified signup without sending it to either thread', async () => {
        const userId = '423e4567-e89b-42d3-a456-426614174000';
        await db.exec(`
            INSERT INTO auth.users (id, raw_app_meta_data) VALUES
                ('${userId}', '{"provider":"kakao"}');
            UPDATE public.kakao_signup_discord_outbox
            SET created_at = clock_timestamp() - interval '10 minutes'
            WHERE user_id = '${userId}';
            SET ROLE service_role;
        `);
        const recovered = await db.query<{ recover_unstaged_kakao_signup_discord_outbox: number }>(
            'SELECT public.recover_unstaged_kakao_signup_discord_outbox(60)',
        );
        const claimed = await db.query<{ id: string }>(
            'SELECT id FROM public.claim_kakao_signup_discord_outbox($1, 1)', [userId],
        );
        await db.exec('RESET ROLE');

        expect(recovered.rows[0]?.recover_unstaged_kakao_signup_discord_outbox).toBe(1);
        expect(claimed.rows).toHaveLength(0);
        const state = await db.query(
            'SELECT status, failure_code FROM public.kakao_signup_discord_outbox WHERE user_id = $1', [userId],
        );
        expect(state.rows).toEqual([{ status: 'failed', failure_code: 'SIGNUP_SOURCE_UNAVAILABLE' }]);
    }, 30_000);
    });

    it('persists only allowlisted attribution through a staged row and its claim', async () => {
        const userId = '523e4567-e89b-42d3-a456-426614174000';
        await db.exec(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${userId}', '{"provider":"kakao"}'); SET ROLE service_role;`);
        await db.query(
            'SELECT public.set_kakao_signup_discord_outbox_profile($1, NULL, NULL, NULL, clock_timestamp(), $2, $3)',
            [userId, '외부 참조: 구글', 'https://everytime.kr/'],
        );
        const claimed = await db.query<{ attribution_label: string; attribution_origin: string }>(
            'SELECT attribution_label, attribution_origin FROM public.claim_kakao_signup_discord_outbox($1, 1)', [userId],
        );
        await db.exec('RESET ROLE');
        expect(claimed.rows).toEqual([{ attribution_label: '외부 참조: 구글', attribution_origin: 'https://everytime.kr/' }]);
    });

    it('keeps five-argument staging compatible and rejects invalid attribution at both boundaries', async () => {
        const legacyUserId = '623e4567-e89b-42d3-a456-426614174000';
        const invalidUserId = '723e4567-e89b-42d3-a456-426614174000';
        await db.exec(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${legacyUserId}', '{"provider":"kakao"}'), ('${invalidUserId}', '{"provider":"kakao"}'); SET ROLE service_role;`);
        await db.query(
            'SELECT public.set_kakao_signup_discord_outbox_profile($1, NULL, NULL, NULL, clock_timestamp())',
            [legacyUserId],
        );
        await db.query(
            'SELECT public.set_kakao_signup_discord_outbox_profile($1, NULL, NULL, NULL, clock_timestamp(), $2)',
            [invalidUserId, 'https://evil.test/?token=secret'],
        );
        await db.exec('RESET ROLE');
        const values = await db.query<{ user_id: string; attribution_label: string | null }>(
            'SELECT user_id, attribution_label FROM public.kakao_signup_discord_outbox WHERE user_id IN ($1, $2) ORDER BY user_id',
            [legacyUserId, invalidUserId],
        );
        expect(values.rows).toEqual([
            { user_id: legacyUserId, attribution_label: null },
            { user_id: invalidUserId, attribution_label: null },
        ]);
        await expect(db.query(
            "UPDATE public.kakao_signup_discord_outbox SET attribution_label = 'https://evil.test/?token=secret' WHERE user_id = $1",
            [legacyUserId],
        )).rejects.toThrow();
    });

    it('rejects internal-looking origins at the RPC and database constraint', async () => {
        const userId = '823e4567-e89b-42d3-a456-426614174000';
        await db.exec(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${userId}', '{"provider":"kakao"}'); SET ROLE service_role;`);
        await db.query('SELECT public.set_kakao_signup_discord_outbox_profile($1,NULL,NULL,NULL,clock_timestamp(),$2,$3)', [userId, 'UTM: 기타', 'https://corp.internal/']);
        await db.exec('RESET ROLE');
        expect((await db.query<{ attribution_origin: string | null }>('SELECT attribution_origin FROM public.kakao_signup_discord_outbox WHERE user_id=$1', [userId])).rows).toEqual([{ attribution_origin: null }]);
        await expect(db.query("UPDATE public.kakao_signup_discord_outbox SET attribution_origin='https://intranet/' WHERE user_id=$1", [userId])).rejects.toThrow();
        await expect(db.query("UPDATE public.kakao_signup_discord_outbox SET attribution_origin='https://portal.corp/' WHERE user_id=$1", [userId])).rejects.toThrow();
    });

    it('nulls historic legal internal/corp origins before each hardening CHECK', async () => {
        const transitionDb = await PGlite.create();
        try {
            await transitionDb.exec(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE SCHEMA auth; CREATE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS $$ SELECT pg_catalog.gen_random_uuid() $$; CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT clock_timestamp());`);
            await transitionDb.exec(foundation); await transitionDb.exec(hardening); await transitionDb.exec(recovery); await transitionDb.exec(attribution); await transitionDb.exec(attributionOrigin);
            await transitionDb.exec(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('923e4567-e89b-42d3-a456-426614174000', '{"provider":"kakao"}'), ('a23e4567-e89b-42d3-a456-426614174000', '{"provider":"kakao"}'); UPDATE public.kakao_signup_discord_outbox SET attribution_origin = CASE WHEN user_id='923e4567-e89b-42d3-a456-426614174000' THEN 'https://intranet/' ELSE 'https://portal.corp/' END;`);
            await transitionDb.exec(hardenedAttributionOrigin);
            const afterInternal = await transitionDb.query<{ attribution_origin: string | null }>("SELECT attribution_origin FROM public.kakao_signup_discord_outbox WHERE user_id='923e4567-e89b-42d3-a456-426614174000'");
            await transitionDb.exec(corpOrigin);
            const afterCorp = await transitionDb.query<{ attribution_origin: string | null }>("SELECT attribution_origin FROM public.kakao_signup_discord_outbox WHERE user_id='a23e4567-e89b-42d3-a456-426614174000'");
            expect(afterInternal.rows).toEqual([{ attribution_origin: null }]);
            expect(afterCorp.rows).toEqual([{ attribution_origin: null }]);
        } finally { await transitionDb.close(); }
    }, 30_000);
